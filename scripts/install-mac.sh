#!/bin/sh
# Builds this checkout's Mac app incrementally and installs it to /Applications/blimp.app,
# skipping DMG packaging, updater artifacts, CI, and GitHub Releases (~20-30s after first build).
# The previous app stays at ~/Library/Caches/blimp.app.prev.
# Flags: --no-open (install without launching blimp).
set -eu

if [ "$(uname -s)" != Darwin ]; then
  echo "install-mac.sh must be run on macOS." >&2
  exit 1
fi

open_app=1
for arg in "$@"; do
  case "$arg" in
    --no-open) open_app=0 ;;
    -h|--help)
      echo "Usage: scripts/install-mac.sh [--no-open]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

start_ts=$(date +%s)
root="$(cd "$(dirname "$0")/.." && pwd)"
bun=$(command -v bun || echo "$HOME/.bun/bin/bun")
if [ ! -x "$bun" ]; then
  echo "bun not found on PATH or at $HOME/.bun/bin/bun" >&2
  exit 1
fi

cd "$root/app"

if [ ! -d node_modules ] || [ bun.lock -nt node_modules ]; then
  echo "Installing app dependencies..."
  "$bun" install --frozen-lockfile
fi

echo "Building Mac app (incremental)..."
# Default to ad-hoc signing locally unless the caller already exported an Apple signing identity.
APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:--}" \
  "$bun" run tauri build --bundles app -c '{"bundle":{"createUpdaterArtifacts":false}}' -- --locked

built="$root/app/src-tauri/target/release/bundle/macos/blimp.app"
if [ ! -d "$built" ]; then
  echo "Expected app bundle not found at $built" >&2
  exit 1
fi

dest="/Applications/blimp.app"
staging="/Applications/.blimp.app.new.$$"
backup="$HOME/Library/Caches/blimp.app.prev"

if pgrep -x blimp >/dev/null 2>&1; then
  echo "Quitting running blimp..."
  osascript -e 'tell application "blimp" to quit' >/dev/null 2>&1 || true
  i=0
  while [ "$i" -lt 20 ] && pgrep -x blimp >/dev/null 2>&1; do
    sleep 0.2
    i=$((i + 1))
  done
  if pgrep -x blimp >/dev/null 2>&1; then
    pkill -x blimp || true
    sleep 0.3
  fi
fi

rm -rf "$staging"
ditto "$built" "$staging"
xattr -dr com.apple.quarantine "$staging" 2>/dev/null || true

if [ -d "$dest" ]; then
  mkdir -p "$(dirname "$backup")"
  rm -rf "$backup"
  mv "$dest" "$backup"
fi
mv "$staging" "$dest"

if [ "$open_app" = 1 ]; then
  open -a "$dest"
fi

elapsed=$(( $(date +%s) - start_ts ))
echo "Installed $dest in ${elapsed}s (previous app saved at $backup)."
