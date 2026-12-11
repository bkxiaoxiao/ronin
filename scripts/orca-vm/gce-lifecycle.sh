#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$script_dir/gce-common.sh"

configure() {
  [[ $# == 6 ]] || gce_error 'Usage: gce-lifecycle.sh configure PROJECT ZONE MACHINE DISK_GB NETWORK SSH_KEY'
  local project=$1 zone=$2 machine=$3 disk_gb=$4 network=$5 ssh_key=$6 configuration current field
  [[ "$project" =~ ^[a-z][a-z0-9-]+$ && "$zone" =~ ^[a-z][a-z0-9-]+$ && "$machine" =~ ^[a-z][a-z0-9-]+$ &&
     "$disk_gb" =~ ^[1-9][0-9]*$ && "$network" =~ ^[a-z][a-z0-9-]*$ ]] || gce_error 'Invalid GCE configuration.'
  [[ "$ssh_key" == /* && -f "$ssh_key" && -f "$ssh_key.pub" ]] ||
    gce_error 'Supply the absolute path to an existing SSH key with a companion .pub file.'
  configuration=$(jq -n --arg project "$project" --arg zone "$zone" --arg machine "$machine" \
    --arg disk "$disk_gb" --arg network "$network" --arg key "$ssh_key" \
    '{project:$project,zone:$zone,machineType:$machine,diskGb:$disk,network:$network,sshKey:$key}')
  if [[ -n $(gce_state_get baseImage) ]]; then
    for field in project zone; do
      current=$(gce_state_get "$field")
      [[ "$current" == "$(jq -r --arg field "$field" '.[$field]' <<< "$configuration")" ]] ||
        gce_error "The existing images belong to a different $field. Use a checkout with its own Orca state."
    done
  fi
  gce_state_merge "$configuration"
  printf 'Saved GCE workspace configuration in %s\n' "$(gce_state_path)" >&2
}

workspace_vm_name() {
  local instance_id=$1 hash
  [[ -n "$instance_id" ]] || gce_error 'Orca did not provide a recipe instance ID.'
  hash=$(printf '%s:%s' "$gce_project" "$instance_id" | git hash-object --stdin)
  printf 'ronin-orca-vm-%.20s\n' "$hash"
}

stop_tunnel() {
  local name=$1 directory socket
  directory=$(gce_connection_dir)
  socket="$directory/$name.sock"
  if [[ -S "$socket" ]]; then
    ssh -F /dev/null -S "$socket" -O exit "orca@$name" >/dev/null 2>&1 || true
    if [[ -S "$socket" ]]; then
      unlink "$socket"
    fi
  fi
}

start_tunnel() {
  local name=$1 directory port attempt
  directory=$(gce_connection_dir)
  stop_tunnel "$name"
  for attempt in 1 2 3; do
    port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
    if gce_ssh_base "$name" -M -S "$directory/$name.sock" -fNT -o ExitOnForwardFailure=yes \
      -L "127.0.0.1:$port:127.0.0.1:$gce_port" "orca@$name" \
      < /dev/null > "$directory/$name.tunnel.log" 2>&1; then
      printf '%s\n' "$port"
      return 0
    fi
  done
  cat -- "$directory/$name.tunnel.log" >&2
  gce_error "Could not start the IAP SSH forward for $name."
}

start_server() {
  local name=$1 mode=$2 local_port github_token verify_ref remote_command
  github_token=${GH_TOKEN:-${GITHUB_TOKEN:-}}
  if [[ -z "$github_token" ]]; then
    github_token=$(gh auth token --hostname github.com) || gce_error 'GitHub CLI authentication is required.'
  fi
  [[ -n "$github_token" ]] || gce_error 'No GitHub authorization is available.'
  gce_wait_ssh "$name"
  gce_ssh "$name" 'mkdir -p "$HOME/.local/share/ronin-orca" && cat > "$HOME/.local/share/ronin-orca/serve.py"' \
    < "$script_dir/gce-remote.py"
  local_port=$(start_tunnel "$name")
  verify_ref=${RONIN_ORCA_VERIFY_REF:-}
  if [[ "$mode" == resume ]]; then
    verify_ref=''
  fi
  printf -v remote_command 'python3 "$HOME/.local/share/ronin-orca/serve.py" %q %q %q %q %q %q' \
    "$gce_project_root" "$gce_repo_ref" "$gce_port" "$local_port" "$verify_ref" "$mode"
  printf '%s\n' "$github_token" | gce_ssh "$name" "$remote_command" | jq -ec \
    --arg name "$name" --arg project "$gce_project" --arg zone "$gce_zone" '
    select(.schemaVersion == 1 and (.pairingCode | type == "string") and (.projectRoot | type == "string"))
    | .userData = {provider:"gce", resourceId:$name, project:$project, zone:$zone}
  '
}

cleanup_failed_create() {
  local result=$? name=$1 attempt=$2 info
  trap - EXIT
  if info=$(gce_vm_info "$name") && jq -e --arg attempt "$attempt" \
    '.labels["create-attempt"] == $attempt' <<< "$info" >/dev/null; then
    stop_tunnel "$name" || true
  fi
  if ! gce_delete_vm "$name" "$attempt"; then
    printf 'VM cleanup failed for %s. Run recipe destroy again.\n' "$name" >&2
  fi
  exit "$result"
}

cleanup_failed_resume() {
  local result=$? name=$1
  trap - EXIT
  stop_tunnel "$name" || true
  gce_cloud instances stop "$name" --zone="$gce_zone" >&2 ||
    printf 'VM stop after failed resume failed for %s.\n' "$name" >&2
  exit "$result"
}

create_workspace() {
  local name image existing attempt duration=''
  image=$(gce_state_get snapshotId)
  [[ -n "$image" && -n $(gce_state_get authSourceSnapshotId) ]] ||
    gce_error 'Build the base image and authenticate Codex first. See scripts/orca-vm/README.md.'
  name=$(workspace_vm_name "${ORCA_VM_INSTANCE_ID:-}")
  existing=$(gce_vm_info "$name")
  [[ -z "$existing" ]] || gce_error "Workspace VM already exists: $name. Use recipe destroy before retrying."
  if [[ -n ${RONIN_ORCA_VERIFY_REF:-} ]]; then
    duration=2h
  fi
  attempt=$(python3 -c 'import secrets; print(secrets.token_hex(8))')
  trap "cleanup_failed_create $name $attempt" EXIT
  gce_create_vm "$name" "$image" "$gce_project" "$duration" "$attempt"
  start_server "$name" create
  trap - EXIT
}

lifecycle() {
  local action=$1 payload instance_id name resource_id info
  payload=$(cat)
  instance_id=$(jq -er '.instanceId // empty' <<< "$payload")
  name=$(workspace_vm_name "$instance_id")
  resource_id=$(jq -r '.recipeResult.userData.resourceId // ""' <<< "$payload")
  [[ -z "$resource_id" || "$resource_id" == "$name" ]] || gce_error 'The lifecycle payload belongs to another VM.'
  jq -e --arg project "$gce_project" --arg zone "$gce_zone" '
    (.recipeResult.userData.project // $project) == $project and (.recipeResult.userData.zone // $zone) == $zone
  ' <<< "$payload" >/dev/null || gce_error 'The workspace project or zone differs from its original configuration.'
  if [[ "$action" == destroy ]]; then
    stop_tunnel "$name"
    gce_delete_vm "$name"
    return
  fi
  info=$(gce_vm_info "$name")
  [[ -n "$info" ]] && gce_vm_owned "$info" || gce_error "Workspace VM not found: $name"
  if [[ "$action" == suspend ]]; then
    gce_cloud instances stop "$name" --zone="$gce_zone" >&2
    stop_tunnel "$name"
  else
    gce_require_firewall
    jq -e '.status == "TERMINATED"' <<< "$info" >/dev/null ||
      gce_error "The workspace VM must be stopped before it can be resumed: $name"
    trap "cleanup_failed_resume $name" EXIT
    gce_cloud instances start "$name" --zone="$gce_zone" >&2
    start_server "$name" resume
    trap - EXIT
  fi
}

case "${1:-}" in
  configure) shift; configure "$@" ;;
  create) gce_load_config; create_workspace ;;
  suspend|resume|destroy) gce_load_config; lifecycle "$1" ;;
  *) gce_error 'Usage: gce-lifecycle.sh {configure|create|suspend|resume|destroy}' ;;
esac
