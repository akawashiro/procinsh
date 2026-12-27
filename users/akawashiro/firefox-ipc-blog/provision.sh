#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
./guest 'set -e
sudo sed -i "s|http://|https://|g" /etc/apt/sources.list.d/ubuntu.sources
sudo apt-get update
sudo apt-get install -y xvfb libcap2-bin curl python3-venv'
tar -C work/vm/target/debug -cf - procinsh procinsh-privileged-helper | ./guest 'tar xf -'
./guest 'sudo setcap cap_sys_ptrace,cap_bpf,cap_perfmon,cap_dac_read_search,cap_sys_admin=ep ./procinsh-privileged-helper'
