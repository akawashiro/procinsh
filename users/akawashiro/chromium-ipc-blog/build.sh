#!/bin/bash
set -eu
cd "$(dirname "$0")"
mkdir -p work
cd work
if [ ! -d depot_tools ]; then
    git clone https://chromium.googlesource.com/chromium/tools/depot_tools.git
fi
export PATH="$PWD/depot_tools:$PATH"
if [ ! -f .gclient ]; then
    gclient config https://chromium.googlesource.com/chromium/src.git
fi
gclient sync -j 2 --no-history --nohooks
python3 -m venv env
env/bin/pip install perfetto playwright
cd src
build/install-build-deps.sh --quick-check || build/install-build-deps.sh --no-prompt
gclient runhooks
git rev-parse HEAD > ../revision
gn gen out/IPC --args='is_debug=false
symbol_level=0
is_component_build=true
extended_tracing_enabled=true'
autoninja -C out/IPC -j 18 chrome
