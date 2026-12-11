#!/usr/bin/env bash
set -euo pipefail
exec >&2

# Run as the workspace user on the Debian 12 base VM with noninteractive sudo.
if [[ $(uname -sm) != 'Linux x86_64' ]] || ! (
  . /etc/os-release
  [[ ${ID:-} == debian && ${VERSION_ID:-} == 12 ]]
); then
  printf 'The FitApp base image requires Debian 12 on Linux x86_64.\n'
  exit 1
fi

node_version=24.19.0
codex_version=0.174.0
orca_version=1.4.304
node_dir="/opt/fitapp-node-v${node_version}"
orca_dir="/opt/fitapp-orca-v${orca_version}"
export PATH="/usr/local/bin:$PATH"

download_dir=$(mktemp -d)
trap 'rm -rf -- "$download_dir"' EXIT

install_archive() {
  local url=$1 checksum=$2 destination=$3 archive
  archive="$download_dir/${url##*/}"
  curl --fail --silent --show-error --location --retry 3 --output "$archive" "$url"
  printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --strict
  sudo -n install -d -m 0755 "$destination"
  sudo -n tar --extract --file "$archive" --directory "$destination" \
    --strip-components=1 --no-same-owner
}

check_version() {
  local tool=$1 expected=$2 actual
  actual=$("$tool" --version)
  printf '%s %s\n' "$tool" "$actual"
  if [[ $actual != "$expected" ]]; then
    printf 'Expected %s version output to be %s.\n' "$tool" "$expected"
    exit 1
  fi
}

sudo -n apt-get -o Acquire::Retries=3 update </dev/null
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 install -y \
  --no-install-recommends bubblewrap ca-certificates curl gh git jq ripgrep xz-utils </dev/null

# Official Node.js SHASUMS256.txt for this release.
if [[ $("$node_dir/bin/node" --version 2>/dev/null || true) != "v$node_version" ]] ||
  ! "$node_dir/bin/node" "$node_dir/bin/npm" --version >/dev/null 2>&1; then
  install_archive "https://nodejs.org/dist/v${node_version}/node-v${node_version}-linux-x64.tar.xz" \
    14b342e71204f811bde6153be8e04b62aef63c236fef92b55f9c83154b409647 "$node_dir"
fi
sudo -n ln -sfn "$node_dir/bin/node" /usr/local/bin/node
sudo -n ln -sfn "$node_dir/bin/npm" /usr/local/bin/npm
sudo -n ln -sfn "$node_dir/bin/npx" /usr/local/bin/npx

if [[ $(/usr/local/bin/codex --version 2>/dev/null || true) != "codex-cli $codex_version" ]]; then
  sudo -n /usr/local/bin/npm install --global --prefix /usr/local --ignore-scripts --no-audit --no-fund \
    --registry https://registry.npmjs.org "@openai/codex@$codex_version" </dev/null
fi

# Official Orca orca-server-sha256sums.txt for this release.
if [[ $("$orca_dir/bin/orca-ide" --version 2>/dev/null || true) != "$orca_version" ]]; then
  install_archive "https://github.com/stablyai/orca/releases/download/v${orca_version}/orca-server-linux-x64.tar.gz" \
    575ae9ba9e9cd4e9099000146a9082e8e7e9bbe5f150f230b824f13571e7f68c "$orca_dir"
fi
sudo -n ln -sfn "$orca_dir/bin/orca-ide" /usr/local/bin/orca-ide

check_version node "v$node_version"
npm --version
check_version codex "codex-cli $codex_version"
check_version orca-ide "$orca_version"
git --version
gh --version
