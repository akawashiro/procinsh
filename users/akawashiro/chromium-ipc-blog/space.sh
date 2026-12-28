#!/bin/bash
# space.sh
set -eu
cd "$(dirname "$0")"
./exec_on_guest.sh 'set -e
sudo systemd-run --unit=ipc-display --uid=ubuntu /usr/bin/Xvfb :42 -screen 0 1440x900x24 -nolisten tcp
sudo systemd-run --unit=ipc-space --uid=ubuntu --working-directory=/home/ubuntu "$HOME/.cargo/bin/procinsh" --listen 127.0.0.1:9426'
ssh -fNT -i work/chromium-vm/key -o IdentitiesOnly=yes \
  -o UserKnownHostsFile=work/chromium-vm/known_hosts -o StrictHostKeyChecking=accept-new \
  -o ExitOnForwardFailure=yes -L 127.0.0.1:9426:127.0.0.1:9426 \
  -p 22426 ubuntu@127.0.0.1
