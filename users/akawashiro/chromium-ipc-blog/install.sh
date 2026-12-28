#!/bin/bash
# install.sh
set -eu
cd "$(dirname "$0")"
./exec_on_guest.sh 'set -e
cloud-init status --wait
sudo sed -i "s|http://|https://|g" /etc/apt/sources.list.d/ubuntu.sources
sudo apt-get update --error-on=any
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  xvfb libcap2-bin curl python3-venv build-essential clang llvm pkg-config \
  libelf-dev zlib1g-dev bpftool rustup git nodejs npm
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y chromium-browser xdg-utils
rustup set profile minimal
rustup default 1.98.1
src=$(mktemp -d)
trap "rm -rf -- $src" EXIT
git clone --depth 1 --branch main https://github.com/akawashiro/procinsh.git "$src"
cd "$src"
npm --prefix web ci
npm --prefix web run build
cargo install --path . --locked --force
cd "$HOME"
sudo setcap cap_sys_ptrace,cap_bpf,cap_perfmon,cap_dac_read_search,cap_sys_admin=ep \
  "$HOME/.cargo/bin/procinsh-privileged-helper"
python3 -m venv env
env/bin/pip install playwright
chromium-browser --version'
