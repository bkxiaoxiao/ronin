#!/usr/bin/env bash

gce_error() {
  printf '%s\n' "$*" >&2
  exit 1
}

gce_state_path() {
  local git_dir
  git_dir=$(git rev-parse --path-format=absolute --git-common-dir) || return
  printf '%s/orca/ronin-gce.json\n' "$git_dir"
}

gce_state_get() {
  local state
  state=$(gce_state_path) || return
  if [[ -f "$state" ]]; then
    jq -er --arg key "$1" '.[$key] // ""' "$state"
  fi
}

gce_state_merge() (
  umask 077
  local state temporary
  state=$(gce_state_path)
  mkdir -p -- "$(dirname -- "$state")"
  temporary=$(mktemp "${state}.XXXXXXXX")
  trap 'unlink "$temporary" 2>/dev/null || true' EXIT
  if [[ -f "$state" ]]; then
    jq --argjson update "$1" '. * $update' "$state" > "$temporary"
  else
    jq -n --argjson update "$1" '$update' > "$temporary"
  fi
  mv -f -- "$temporary" "$state"
  trap - EXIT
)

gce_load_config() {
  local tool
  for tool in gcloud git jq python3 ssh; do
    command -v "$tool" >/dev/null || gce_error "Required command not found: $tool"
  done
  gce_project=$(gce_state_get project)
  gce_zone=$(gce_state_get zone)
  gce_machine=$(gce_state_get machineType)
  gce_disk_gb=$(gce_state_get diskGb)
  gce_network=$(gce_state_get network)
  gce_ssh_key=$(gce_state_get sshKey)
  [[ -n "$gce_project" && -n "$gce_zone" && -n "$gce_machine" && -n "$gce_disk_gb" && -n "$gce_network" ]] ||
    gce_error 'GCE is not configured. See scripts/orca-vm/README.md.'
  [[ -f "$gce_ssh_key" && -f "$gce_ssh_key.pub" ]] ||
    gce_error 'The configured existing SSH key pair is unavailable.'
  gce_port=7331
  gce_repo_url=https://github.com/bkxiaoxiao/ronin.git
  gce_repo_ref=main
  gce_project_root=/home/orca/ronin
}

gce_cloud() {
  gcloud --project="$gce_project" --quiet compute "$@"
}

gce_require_firewall() {
  local allow_rule deny_rule
  allow_rule=$(gce_cloud firewall-rules describe ronin-orca-allow-iap-ssh --format=json) ||
    gce_error 'Missing the workspace IAP allow rule. See scripts/orca-vm/README.md.'
  deny_rule=$(gce_cloud firewall-rules describe ronin-orca-deny-ingress --format=json) ||
    gce_error 'Missing the workspace ingress deny rule. See scripts/orca-vm/README.md.'
  jq -e --arg network "$gce_network" '
    (.network | endswith("/" + $network)) and .direction == "INGRESS" and (.disabled != true)
    and .priority == 900 and .targetTags == ["ronin-orca"] and .sourceRanges == ["35.235.240.0/20"]
    and .allowed == [{"IPProtocol":"tcp","ports":["22"]}]
  ' <<< "$allow_rule" >/dev/null || gce_error 'The workspace IAP allow rule does not match the expected scope.'
  jq -e --arg network "$gce_network" '
    (.network | endswith("/" + $network)) and .direction == "INGRESS" and (.disabled != true)
    and .priority == 901 and .targetTags == ["ronin-orca"] and .sourceRanges == ["0.0.0.0/0"]
    and .denied == [{"IPProtocol":"all"}]
  ' <<< "$deny_rule" >/dev/null || gce_error 'The workspace ingress deny rule does not match the expected scope.'
}

gce_vm_info() {
  local name=$1 result diagnostics
  diagnostics=$(mktemp)
  if result=$(gce_cloud instances describe "$name" --zone="$gce_zone" --format=json 2> "$diagnostics"); then
    cat -- "$diagnostics" >&2
    unlink "$diagnostics"
    printf '%s\n' "$result"
  else
    result=$(cat -- "$diagnostics")
    unlink "$diagnostics"
    if [[ "$result" == *"/instances/$name' was not found"* ]]; then
      return 0
    fi
    printf '%s\n' "$result" >&2
    return 1
  fi
}

gce_vm_owned() {
  jq -e '.labels["managed-by"] == "ronin-orca"' <<< "$1" >/dev/null
}

gce_create_vm() {
  local name=$1 image=$2 image_project=$3 duration=${4:-} attempt=${5:-} public_key existing
  local labels=managed-by=ronin-orca
  local source=() limit=()
  [[ "$name" =~ ^ronin-orca-(vm|base|auth)-[a-z0-9-]+$ ]] || gce_error "Unexpected VM name: $name"
  gce_require_firewall
  existing=$(gce_vm_info "$name") || return
  [[ -z "$existing" ]] || gce_error "VM already exists: $name"
  public_key=$(awk 'NR == 1 && $1 ~ /^(ssh-|ecdsa-)/ && $2 ~ /^[[:alnum:]\/+]+=*$/ {print $1, $2, "orca"}' "$gce_ssh_key.pub")
  [[ -n "$public_key" ]] || gce_error 'The configured SSH public key could not be read.'
  if [[ "$image_project" == debian-cloud ]]; then
    source=(--image-family="$image")
  else
    source=(--image="$image")
  fi
  if [[ -n "$duration" ]]; then
    limit=(--max-run-duration="$duration" --instance-termination-action=DELETE)
  fi
  if [[ -n "$attempt" ]]; then
    labels+=",create-attempt=$attempt"
  fi
  gce_cloud instances create "$name" --zone="$gce_zone" --machine-type="$gce_machine" \
    --network="$gce_network" --stack-type=IPV4_ONLY --tags=ronin-orca \
    --labels="$labels" --image-project="$image_project" "${source[@]}" \
    --boot-disk-size="${gce_disk_gb}GB" --boot-disk-type=pd-balanced --boot-disk-auto-delete \
    --no-service-account --no-scopes \
    --metadata="block-project-ssh-keys=TRUE,enable-oslogin=FALSE,enable-guest-attributes=TRUE,ssh-keys=orca:$public_key" \
    ${limit[@]+"${limit[@]}"} >&2
}

gce_delete_vm() {
  local name=$1 attempt=${2:-} info
  [[ "$name" =~ ^ronin-orca-(vm|base|auth)-[a-z0-9-]+$ ]] || gce_error "Unexpected VM name: $name"
  info=$(gce_vm_info "$name") || return
  [[ -n "$info" ]] || return 0
  gce_vm_owned "$info" || gce_error "Refusing to delete a VM without the workspace label: $name"
  if [[ -n "$attempt" ]] && ! jq -e --arg attempt "$attempt" '.labels["create-attempt"] == $attempt' <<< "$info" >/dev/null; then
    return 0
  fi
  gce_cloud instances delete "$name" --zone="$gce_zone" >&2
}

gce_connection_dir() {
  local directory="/tmp/ronin-orca-$UID"
  (umask 077; mkdir -- "$directory" 2>/dev/null) || true
  [[ -d "$directory" && ! -L "$directory" && -O "$directory" ]] ||
    gce_error "Cannot use SSH control directory: $directory"
  chmod 700 -- "$directory"
  printf '%s\n' "$directory"
}

gce_ssh_base() {
  local name=$1 directory proxy
  shift
  directory=$(gce_connection_dir)
  printf -v proxy '%q compute start-iap-tunnel %%h 22 --listen-on-stdin --project=%q --zone=%q --quiet' \
    "$(command -v gcloud)" "$gce_project" "$gce_zone"
  ssh -F /dev/null -i "$gce_ssh_key" -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=12 \
    -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o GlobalKnownHostsFile=/dev/null \
    -o "UserKnownHostsFile=$directory/$name.host" -o "ProxyCommand=$proxy" \
    -o ServerAliveInterval=15 -o ServerAliveCountMax=3 "$@"
}

gce_ssh() {
  local name=$1 tty=()
  shift
  if [[ ${1:-} == -t ]]; then
    tty=(-t)
    shift
  fi
  gce_ssh_base "$name" ${tty[@]+"${tty[@]}"} "orca@$name" "$@"
}

gce_wait_ssh() {
  local name=$1 directory host_key report attempt
  directory=$(gce_connection_dir)
  for ((attempt=0; attempt<30; attempt++)); do
    if report=$(gce_cloud instances get-guest-attributes "$name" --zone="$gce_zone" \
      --query-path=hostkeys/ssh-ed25519 --format='value(value)' 2>&1); then
      host_key=$(awk '{for (i=1; i<=NF; i++) if ($i ~ /^AAAAC3NzaC1lZDI1NTE5AAAAI[[:alnum:]\/+]+={0,2}$/) print $i}' <<< "$report")
      if [[ -n "$host_key" && "$host_key" != *$'\n'* ]]; then
        printf '%s ssh-ed25519 %s\n' "$name" "$host_key" > "$directory/$name.host"
        if gce_ssh "$name" true; then
          return 0
        fi
      fi
    fi
    sleep 3
  done
  printf '%s\n' "$report" >&2
  gce_error "SSH via IAP did not become ready for $name. Check IAP permissions and VM guest attributes."
}
