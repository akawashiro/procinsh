#!/bin/bash
# record.sh
set -eu
cd "$(dirname "$0")"
python3 -m venv work/env
work/env/bin/pip install playwright
work/env/bin/python record.py
