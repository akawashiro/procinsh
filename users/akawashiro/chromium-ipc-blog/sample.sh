#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
ffmpeg -v error -f lavfi -i testsrc2=size=640x360:rate=24 \
    -f lavfi -i anullsrc=r=48000:cl=stereo -t 20 -c:v libvpx \
    -deadline realtime -cpu-used 8 -b:v 1M -c:a libopus -f webm - |
    ./guest 'mkdir -p sample && cat >sample/test.webm'
echo '<video autoplay controls src="test.webm"></video>' | ./guest 'set -e
cat >sample/index.html
pulseaudio --start
sudo systemd-run --unit=sample425 --uid=ubuntu --working-directory=/home/ubuntu/sample /usr/bin/python3 -m http.server 8425 --bind 127.0.0.1'
