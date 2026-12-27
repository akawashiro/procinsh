#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
./guest 'mkdir -p ff425/video && cp sample/index.html ff425/video/'
./guest 'cat sample/test.webm' |
    ffmpeg -v error -i pipe:0 -an -c:v copy -f webm pipe:1 |
    ./guest 'cat >ff425/video/test.webm'
for file in sample/test.webm ff425/video/test.webm; do
    ./guest "cat $file" | ffmpeg -v error -i pipe:0 -map 0:v -c:v copy -f hash -hash sha256 -
done
./guest 'sudo systemd-run --unit=video425 --uid=ubuntu --working-directory=/home/ubuntu/ff425/video /usr/bin/python3 -m http.server 8426 --bind 127.0.0.1'
