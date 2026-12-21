#!/usr/bin/env bash
# Launch the signed starter with a separate, reusable local node profile.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/.." && pwd)
server=${EPIX_SERVER:-"$root/../EpixNet/target/debug/epix-server"}
profile=${LINUX_EPIX_PROFILE:-"${XDG_DATA_HOME:-$HOME/.local/share}/linux-epix"}
if (( $# == 0 )); then
  shopt -s nullglob
  built=()
  for file in "$root"/dist/epix1*.zip; do
    if [[ -f "$file" && ! -L "$file" ]]; then
      built+=("$file")
    fi
  done
  case ${#built[@]} in
    0) echo "No signed starter found. Run npm ci and npm run build -- --server $server first." >&2; exit 1 ;;
    1) bundle=${built[0]} ;;
    *) echo "Multiple starters found. Run $0 dist/ADDRESS.zip to choose one." >&2; exit 1 ;;
  esac
elif (( $# == 1 )); then
  bundle=$1
else
  echo "Usage: $0 [dist/ADDRESS.zip]" >&2
  exit 1
fi
address=$(basename "$bundle" .zip)
port=${LINUX_EPIX_PORT:-42232}
if [[ ! -x "$server" || ! -x "$(dirname "$server")/evx-worker" ]]; then
  echo "Build epix-server and evx-worker together first. See README.md." >&2
  exit 1
fi
# Check the filename shape here. siteVerify checks the signed Xite below.
if [[ "$bundle" != *.zip || ! "$address" =~ ^epix1[023456789acdefghjklmnpqrstuvwxyz]+$ || ! -f "$bundle" ]] ||
    (( ${#address} != 43 && ${#address} != 63 )); then
  echo "Supply the signed starter ZIP named after its Xite address." >&2
  exit 1
fi
if [[ ! "$port" =~ ^[1-9][0-9]{0,4}$ ]] || ((port > 65535)); then
  echo "Invalid local UI port." >&2
  exit 1
fi
node=("$server" --data-dir "$profile")
if [[ ! -e "$profile/data/$address" ]]; then
  "${node[@]}" importBundle "$bundle"
fi
"${node[@]}" siteVerify "$address"
export EPIX_HEADLESS=1 EPIX_UI_ADDR="127.0.0.1:$port"
# The browser and node communicate over the local loopback interface.
printf 'Profile %s\nOpen http://127.0.0.1:%s/%s/\n' "$profile" "$port" "$address"
exec "${node[@]}" "$address"
