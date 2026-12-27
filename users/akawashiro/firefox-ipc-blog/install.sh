#!/bin/bash
set -eu
cd "$(dirname "$0")"
./exec_on_guest.sh 'set -e
mkdir -p ff425
cd ff425
sudo apt-get install -y firefox python3-venv
python3 -m venv env
env/bin/pip install marionette_driver==3.8.0
firefox --version'
