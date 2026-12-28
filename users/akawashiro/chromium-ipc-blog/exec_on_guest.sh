#!/bin/bash
# exec_on_guest.sh
set -eu
cd "$(dirname "$0")/work/chromium-vm"
exec ssh -i ./key -o IdentitiesOnly=yes -o UserKnownHostsFile=./known_hosts \
  -o StrictHostKeyChecking=accept-new -p 22426 ubuntu@127.0.0.1 "$@"
