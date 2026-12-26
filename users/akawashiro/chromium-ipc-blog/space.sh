#!/bin/bash
set -eu
cd "$(dirname "$0")"
./guest 'sudo setcap cap_sys_ptrace,cap_bpf,cap_perfmon,cap_dac_read_search,cap_sys_admin=ep ./procinsh-privileged-helper
sudo systemd-run --unit=ipc-space --uid=ubuntu --working-directory=/home/ubuntu /home/ubuntu/procinsh --listen 127.0.0.1:9425 --privacy'
./guest -fNT -o ExitOnForwardFailure=yes -L 127.0.0.1:9425:127.0.0.1:9425
