#!/bin/bash
# destroy_vm.sh
set -eu
cd "$(dirname "$0")"
vm=work/chromium-vm
if [ -f "$vm/vm.pid" ]; then
    ./exec_on_guest.sh 'sudo systemctl poweroff --no-block' || true
    for i in {1..60}; do
        [ -f "$vm/vm.pid" ] || break
        sleep 1
    done
    [ ! -f "$vm/vm.pid" ] || { echo "QEMU is still running" >&2; exit 1; }
fi
if [ -d "$vm" ]; then
    find "$vm" -mindepth 1 -maxdepth 1 ! -name base.img -exec rm -rf -- {} +
fi
