#!/bin/bash
set -eu
cd "$(dirname "$0")"
./exec_on_guest.sh 'set -e
mkdir -p ff425
cd ff425
sudo apt-get install -y libgtk-3-0t64 libdbus-glib-1-2 libasound2t64 libx11-xcb1 libxt6t64 xz-utils python3-venv
curl -fSL https://archive.mozilla.org/pub/firefox/releases/162.0.2/linux-x86_64/en-US/firefox-162.0.2.tar.xz -o firefox.tar.xz
echo "3d49013a713e8b3d17782bfc691fc1990f8a29b95c6548b6916b9c7a15106a31  firefox.tar.xz" | sha256sum -c
tar xf firefox.tar.xz
python3 -m venv env
env/bin/pip install marionette_driver==3.8.0
firefox/firefox --version'
