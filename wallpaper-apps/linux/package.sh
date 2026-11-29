#!/bin/sh
set -eu

base=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
output=${1:-"$base/dist/procinsh-wallpaper-plasma6.zip"}
mkdir -p -- "$(dirname -- "$output")"
staging=$(mktemp -d)
trap 'rm -rf -- "$staging"' EXIT

cp -R -- "$base/package" "$staging/package"
cp -- "$base/../wallpaper-style.js" "$staging/package/contents/ui/"
cp -- "$base/../../LICENSE" "$staging/package/"
(cd -- "$staging/package" && zip -q -r "$staging/package.zip" .)
mv -f -- "$staging/package.zip" "$output"
