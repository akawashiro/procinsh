#!/bin/bash
set -eu
cd "$(dirname "$0")"
vm=work/firefox-vm
if [ -f "$vm/vm.pid" ]; then
    ./exec_on_guest.sh 'sudo systemctl poweroff --no-block' || true
    for i in {1..60}; do
        [ -f "$vm/vm.pid" ] || break
        sleep 1
    done
    [ ! -f "$vm/vm.pid" ] || { echo "QEMU is still running" >&2; exit 1; }
fi
rm -rf -- "$vm"
