#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/orca-vm/gce-common.sh
source "$script_dir/gce-common.sh"

pending_vm=
pending_image=
clear_auth_on_failure=false

resource_name() {
  local suffix
  suffix=$(openssl rand -hex 6) || return
  printf 'ronin-orca-%s-%s\n' "$1" "$suffix"
}

clear_auth_vm() {
  gce_state_merge '{"authVmName":null,"authVmSourceImage":null}'
}

cleanup_failed_phase() {
  local status=$?
  trap - EXIT
  if (( status != 0 )); then
    if [[ -n $pending_image ]]; then
      gce_cloud images delete "$pending_image" --quiet >&2 ||
        printf 'Check whether the failed image %s still exists.\n' "$pending_image" >&2
    fi
    if [[ -n $pending_vm ]]; then
      if gce_delete_vm "$pending_vm" >&2; then
        if [[ $clear_auth_on_failure == true ]]; then
          clear_auth_vm || printf 'Run auth-cancel to clear the recorded VM.\n' >&2
        fi
      else
        printf 'Cleanup failed for VM %s.\n' "$pending_vm" >&2
      fi
    fi
  fi
  exit "$status"
}

image_from_vm() {
  local vm=$1 image=$2
  gce_cloud instances stop "$vm" --zone "$gce_zone" --quiet >&2
  pending_image=$image
  gce_cloud images create "$image" --source-disk "$vm" --source-disk-zone "$gce_zone" \
    --storage-location "${gce_zone%-*}" --labels purpose=ronin-orca --quiet >&2
}

create_base() {
  local vm image output
  vm=$(resource_name base)
  image=$(resource_name base-image)
  pending_vm=$vm
  trap cleanup_failed_phase EXIT

  gce_create_vm "$vm" debian-12 debian-cloud 2h >&2
  gce_wait_ssh "$vm" >&2
  gce_ssh "$vm" bash -s < "$script_dir/gce-install-tools.sh" >&2

  local clone_command
  printf -v clone_command 'bash -s -- %q %q %q' "$gce_repo_url" "$gce_repo_ref" "$gce_project_root"
  gce_ssh "$vm" "$clone_command" >&2 <<'REMOTE'
set -euo pipefail
export GIT_TERMINAL_PROMPT=0
git clone --branch "$2" -- "$1" "$3"
git -C "$3" config --local credential.https://github.com.helper '!gh auth git-credential'
REMOTE

  image_from_vm "$vm" "$image"
  output=$(jq -cn --arg image "$image" '{baseImage: $image}')
  gce_state_merge "$output"
  pending_image=
  gce_delete_vm "$vm" >&2
  pending_vm=
  printf '%s\n' "$output"
}

start_auth() {
  local base vm output
  if [[ -n $(gce_state_get authVmName) ]]; then
    gce_error 'An authentication VM is already recorded. Run login or auth-cancel.'
  fi
  base=$(gce_state_get baseImage)
  [[ -n $base ]] || gce_error 'Build the base image first with gce-image.sh base.'

  vm=$(resource_name auth)
  pending_vm=$vm
  trap cleanup_failed_phase EXIT
  gce_create_vm "$vm" "$base" "$gce_project" 2h >&2
  gce_wait_ssh "$vm" >&2
  output=$(jq -cn --arg vm "$vm" --arg source "$base" \
    '{authVmName: $vm, authVmSourceImage: $source}')
  gce_state_merge "$output"
  pending_vm=
  printf '%s\n' "$output"
}

auth_vm() {
  local name
  name=$(gce_state_get authVmName)
  if [[ ! $name =~ ^ronin-orca-auth-[a-f0-9]{12}$ ]]; then
    gce_error 'No valid authentication VM is recorded. Run gce-image.sh auth-start.'
    return 1
  fi
  printf '%s\n' "$name"
}

finish_auth() {
  local vm base image output
  vm=$(auth_vm)
  base=$(gce_state_get authVmSourceImage)
  [[ -n $base ]] || gce_error 'The recorded authentication VM has no base image. Run auth-cancel and auth-start.'

  gce_wait_ssh "$vm" >&2
  if ! gce_ssh "$vm" 'codex login status' >&2; then
    gce_error 'Codex sign-in could not be verified. The authentication VM is available for a retry until it expires.'
  fi
  gce_ssh "$vm" bash -s >&2 <<'REMOTE'
set -euo pipefail
orca_data_path=${ORCA_USER_DATA_PATH:-${XDG_CONFIG_HOME:-$HOME/.config}/orca}
if [[ -e $orca_data_path || -L $orca_data_path ]]; then
  printf 'Orca runtime data exists on the authentication VM. Cancel it and authenticate on a fresh VM.\n' >&2
  exit 1
fi
REMOTE

  image=$(resource_name auth-image)
  pending_vm=$vm
  clear_auth_on_failure=true
  trap cleanup_failed_phase EXIT
  image_from_vm "$vm" "$image"
  output=$(jq -cn --arg image "$image" --arg source "$base" \
    '{snapshotId: $image, authSourceSnapshotId: $source}')
  gce_state_merge "$output"
  pending_image=
  gce_delete_vm "$vm" >&2
  pending_vm=
  clear_auth_vm
  printf '%s\n' "$output"
}

if [[ $# != 1 ]]; then
  gce_error 'Usage: gce-image.sh base|auth-start|login|auth-finish|auth-cancel'
fi
gce_load_config

case "$1" in
  base) create_base ;;
  auth-start) start_auth ;;
  login)
    vm=$(auth_vm)
    gce_wait_ssh "$vm" >&2
    gce_ssh "$vm" -t 'codex login --device-auth'
    ;;
  auth-finish) finish_auth ;;
  auth-cancel)
    if [[ -n $(gce_state_get authVmName) ]]; then
      vm=$(auth_vm)
      gce_delete_vm "$vm" >&2
      clear_auth_vm
    fi
    printf '%s\n' '{"authVmName":null}'
    ;;
  *) gce_error 'Usage: gce-image.sh base|auth-start|login|auth-finish|auth-cancel' ;;
esac
