#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
export CARGO_TARGET_DIR="$PWD/work/vm/target"
(
    cd ../../..
    npm --prefix web ci
    npm --prefix web run build
    cargo build --locked
)
tar -C "$CARGO_TARGET_DIR/debug" -cf - procinsh procinsh-privileged-helper | ./guest 'tar xf -'
./space.sh
./guest 'set -e
sudo sed -i "s|http://|https://|g" /etc/apt/sources.list.d/ubuntu.sources
sudo apt-get update
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y git xvfb xauth pulseaudio x11vnc python3-venv curl build-essential libcap2-bin'
