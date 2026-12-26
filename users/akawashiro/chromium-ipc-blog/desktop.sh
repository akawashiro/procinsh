#!/bin/bash
set -eu
cd "$(dirname "$0")"
./guest 'set -e
sudo systemd-run --unit=ipc-display --uid=ubuntu /usr/bin/Xvfb :42 -screen 0 1440x900x24 -nolisten tcp
sudo systemd-run --unit=ipc-vnc --uid=ubuntu /usr/bin/x11vnc -display :42 -localhost -rfbport 5942 -forever -nopw'
./guest -fNT -o ExitOnForwardFailure=yes -L 127.0.0.1:5942:127.0.0.1:5942
