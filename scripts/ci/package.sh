#!/usr/bin/env bash
set -euo pipefail

sha=${GITHUB_SHA:?GITHUB_SHA is required}
out=${1:?output directory is required}
if [[ ! $sha =~ ^[0-9a-f]{40}$ || $sha == 0000000000000000000000000000000000000000 ]]; then
  echo 'Invalid build commit' >&2
  exit 1
fi
if [[ $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
  echo 'Expected a Linux x64 build' >&2
  exit 1
fi
if [[ -L dist/q3studio || ! -f dist/q3studio || ! -s dist/q3studio || ! -x dist/q3studio ]]; then
  echo 'Tested standalone binary is missing or invalid' >&2
  exit 1
fi

archive=q3studio-linux-x64.tar.gz
bun_version=$(bun --version)
node_version=$(node --version)
mkdir -- "$out"
# Package exactly the tested executable and preserve its mode on extraction.
tar -czf "$out/$archive" -C dist -- q3studio
(
  cd -- "$out"
  sha256sum -- "$archive" > SHA256SUMS
)
{
  printf 'commit=%s\nplatform=linux-x64\nrunner=ubuntu-24.04\n' "$sha"
  printf 'bun=%s\nnode=%s\n' "$bun_version" "$node_version"
} > "$out/build-info.txt"
