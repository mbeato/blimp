#!/bin/sh
# Builds this checkout's iPhone app incrementally on your Mac and installs it directly onto
# a plugged-in (or Wi-Fi paired) iPhone via devicectl — skipping CI and TestFlight (~15-30s).
#
# Usage:
#   scripts/install-iphone.sh [--device <name-or-id>] [--team <TEAM_ID>] [--release] [--no-launch]
#
# Team ID lookup order: --team, $APPLE_TEAM_ID, ~/.blimp-dev-team, or your Keychain's
# "Apple Development" signing certificate (auto-detected if Xcode is signed into your Apple Account).
set -eu

if [ "$(uname -s)" != Darwin ]; then
  echo "install-iphone.sh must be run on macOS." >&2
  exit 1
fi

device_filter="${IPHONE_UDID:-}"
team_id="${APPLE_TEAM_ID:-}"
config="Debug"
launch_app=1

while [ "$#" -gt 0 ]; do
  case "$1" in
    --device)
      [ "$#" -ge 2 ] || { echo "--device requires a value" >&2; exit 1; }
      device_filter="$2"
      shift 2
      ;;
    --team)
      [ "$#" -ge 2 ] || { echo "--team requires a value" >&2; exit 1; }
      team_id="$2"
      shift 2
      ;;
    --release)
      config="Release"
      shift
      ;;
    --no-launch)
      launch_app=0
      shift
      ;;
    -h|--help)
      sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

start_ts=$(date +%s)
root="$(cd "$(dirname "$0")/.." && pwd)"

# If xcode-select still points to CommandLineTools, use Xcode.app directly (no sudo needed).
if [ -z "${DEVELOPER_DIR:-}" ]; then
  if ! xcodebuild -version >/dev/null 2>&1; then
    for candidate in /Applications/Xcode.app /Applications/Xcode_*.app; do
      if [ -d "$candidate/Contents/Developer" ]; then
        export DEVELOPER_DIR="$candidate/Contents/Developer"
        break
      fi
    done
  fi
fi

if ! xcodebuild -version >/dev/null 2>&1; then
  echo "Full Xcode not found. Install Xcode from the App Store first." >&2
  exit 1
fi

# Resolve Apple Developer Team ID.
if [ -z "$team_id" ] && [ -f "$HOME/.blimp-dev-team" ]; then
  team_id=$(tr -d '[:space:]' < "$HOME/.blimp-dev-team")
fi
if [ -z "$team_id" ]; then
  team_id=$(security find-certificate -a -c "Apple Development" -p 2>/dev/null | python3 -c '
import re, subprocess, sys
pem = sys.stdin.read()
for cert in re.findall(r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", pem, re.S):
    p = subprocess.run(["openssl", "x509", "-noout", "-subject"], input=cert, text=True, capture_output=True)
    m = re.search(r"OU\s*=\s*([A-Z0-9]{10})\b", p.stdout)
    if m:
        print(m.group(1))
        break
' || true)
fi
if [ -z "$team_id" ]; then
  echo "Could not find your Apple Developer Team ID." >&2
  echo "Sign into Xcode (Settings > Accounts) once, or pass it explicitly:" >&2
  echo "  APPLE_TEAM_ID=XXXXXXXXXX scripts/install-iphone.sh" >&2
  echo "(Save it to ~/.blimp-dev-team to skip passing it next time.)" >&2
  exit 1
fi

# Discover connected iPhone via CoreDevice (works over USB cable or Xcode Wi-Fi pairing).
devices_json=$(mktemp "${TMPDIR:-/tmp}/blimp-devices.XXXXXX")
trap 'rm -f "$devices_json"' EXIT
xcrun devicectl list devices --json-output "$devices_json" >/dev/null

device_info=$(python3 -c '
import json, sys
path, filt = sys.argv[1], sys.argv[2].lower()
data = json.load(open(path))
devs = data.get("result", {}).get("devices", [])
ios_devs = []
for d in devs:
    hw = d.get("hardwareProperties", {})
    dp = d.get("deviceProperties", {})
    cp = d.get("connectionProperties", {})
    if hw.get("platform") != "iOS":
        continue
    name = dp.get("name") or "iPhone"
    cid = d.get("identifier") or ""
    udid = hw.get("udid") or ""
    tunnel = cp.get("tunnelState") or ""
    pairing = cp.get("pairingState") or ""
    transport = cp.get("transportType") or "unknown"
    if filt and filt not in name.lower() and filt != cid.lower() and filt != udid.lower():
        continue
    score = 0
    if tunnel == "connected":
        score += 4
    if transport == "wired":
        score += 2
    if pairing == "paired":
        score += 1
    ios_devs.append((score, name, cid, udid, transport, tunnel))

if not ios_devs:
    sys.stderr.write("No paired iPhone found. Plug your iPhone into this Mac, unlock it, and tap Trust.\n")
    sys.exit(2)

# Prefer connected wired devices; if tied among connected devices, require --device.
ios_devs.sort(key=lambda x: x[0], reverse=True)
connected = [d for d in ios_devs if d[5] == "connected"]
pool = connected if connected else ios_devs
if len(pool) > 1 and not filt and pool[0][0] == pool[1][0]:
    sys.stderr.write("Multiple iPhones connected; pick one with --device <name>:\n")
    for d in pool:
        sys.stderr.write(f"  {d[1]} ({d[4]}, udid={d[3]})\n")
    sys.exit(3)

_, name, cid, udid, transport, tunnel = pool[0]
print(f"{cid}\t{udid}\t{transport}\t{name}")
' "$devices_json" "$device_filter")

IFS="$(printf '\t')" read -r dev_id dev_udid dev_transport dev_name <<EOF
$device_info
EOF

echo "Target: $dev_name ($dev_transport) [team $team_id, $config]"

# Persistent .noindex cache so Spotlight skips it and rebuilds stay incremental.
cache_root="$HOME/Library/Caches/blimp-iphone-dev.noindex"
dd="$cache_root/dd"
mkdir -p "$dd"

xcodegen_bin=$(command -v xcodegen || true)
if [ -z "$xcodegen_bin" ]; then
  xcodegen_bin="$cache_root/xcodegen/bin/xcodegen"
  if [ ! -x "$xcodegen_bin" ]; then
    echo "Downloading xcodegen..."
    RUNNER_TEMP="$cache_root" GITHUB_PATH=/dev/null "$root/ios/install-xcodegen.sh" >/dev/null
  fi
fi

cd "$root/ios"
"$xcodegen_bin" generate >/dev/null

echo "Building iPhone app (incremental)..."
build_log=$(mktemp "${TMPDIR:-/tmp}/blimp-ios-build.XXXXXX")
trap 'rm -f "$devices_json" "$build_log"' EXIT

if ! xcodebuild -project Blimp.xcodeproj -scheme Blimp -configuration "$config" \
  -destination "id=$dev_udid" \
  -derivedDataPath "$dd" \
  DEVELOPMENT_TEAM="$team_id" \
  CODE_SIGN_STYLE=Automatic \
  -allowProvisioningUpdates \
  build >"$build_log" 2>&1; then
  tail -60 "$build_log" >&2
  exit 1
fi

app_path="$dd/Build/Products/${config}-iphoneos/blimp.app"
if [ ! -d "$app_path" ]; then
  echo "Built app not found at $app_path" >&2
  exit 1
fi

echo "Installing onto $dev_name..."
xcrun devicectl device install app --device "$dev_id" "$app_path"

if [ "$launch_app" = 1 ]; then
  echo "Launching blimp..."
  xcrun devicectl device process launch --device "$dev_id" dev.blimp.phone >/dev/null 2>&1 || true
fi

elapsed=$(( $(date +%s) - start_ts ))
echo "Installed blimp on $dev_name in ${elapsed}s."
