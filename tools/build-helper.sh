#!/usr/bin/env bash
# Build the native TinyASR helper from vendor/tinyasr and copy it into opencode-tinyasr-voice/bin.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
( cd "$root/tinyasr-helper" && cargo build --release )
mkdir -p "$root/opencode-tinyasr-voice/bin"
cp "$root/tinyasr-helper/target/release/tinyasr-helper" "$root/opencode-tinyasr-voice/bin/tinyasr-helper"
echo "Installed tinyasr-helper into opencode-tinyasr-voice/bin"
