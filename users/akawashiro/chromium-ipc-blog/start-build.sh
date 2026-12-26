#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
tar cf - build.sh capture.py | ./guest 'tar xf -'
./guest 'sudo systemd-run --uid=ubuntu --unit=ipc-build --working-directory=/home/ubuntu --setenv=HOME=/home/ubuntu /bin/bash -c "bash build.sh >build.log 2>&1"'
