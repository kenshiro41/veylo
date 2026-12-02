#!/usr/bin/env bash
set -euo pipefail

version=1.7.12
case "$RUNNER_OS/$RUNNER_ARCH" in
  Linux/X64)
    arch=amd64
    checksum=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
    ;;
  Linux/ARM64)
    arch=arm64
    checksum=325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6
    ;;
  *)
    echo "::error::Unsupported actionlint runner: $RUNNER_OS/$RUNNER_ARCH"
    exit 1
    ;;
esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
archive="actionlint_${version}_linux_${arch}.tar.gz"
curl --fail --silent --show-error --location --retry 3 \
  "https://github.com/rhysd/actionlint/releases/download/v${version}/$archive" \
  --output "$tmp/$archive"
printf '%s  %s\n' "$checksum" "$tmp/$archive" | sha256sum --check
tar -xzf "$tmp/$archive" -C "$tmp" actionlint
"$tmp/actionlint"
