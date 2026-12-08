#!/usr/bin/env bash
# package-linux.sh — assemble one portable Linux app directory/archive.
#
#   ./scripts/package-linux.sh --runtime-dir ~/.local/share/ton-app --desktop ~/.local/share/ton-app/ton-desktop
#
# RuntimeDir must contain the ton launcher and its app assets. Desktop is optional;
# when present it is placed next to the runtime so install.sh can link both binaries.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUNTIME=""
DESKTOP=""
OUT_DIR="${ROOT}/dist"
NO_TAR=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --runtime-dir) RUNTIME="$2"; shift 2 ;;
    --desktop) DESKTOP="$2"; shift 2 ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    --no-tar) NO_TAR=1; shift ;;
    -h|--help) sed -n '1,20p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

[[ -n "$RUNTIME" ]] || { echo "缺少 --runtime-dir" >&2; exit 2; }
[[ -d "$RUNTIME" ]] || { echo "runtime 目录不存在: $RUNTIME" >&2; exit 2; }
[[ -x "$RUNTIME/ton" ]] || { echo "runtime 缺少 ton: $RUNTIME/ton" >&2; exit 2; }

STAGE="$OUT_DIR/ton-linux-x64"
rm -rf "$STAGE"
mkdir -p "$STAGE"
cp -a "$RUNTIME/." "$STAGE/"

if [[ -n "$DESKTOP" ]]; then
  [[ -x "$DESKTOP" ]] || { echo "桌面二进制不存在或不可执行: $DESKTOP" >&2; exit 2; }
  cp -a "$DESKTOP" "$STAGE/ton-desktop"
fi

# Keep the archive minimal and relocatable.
cat > "$STAGE/ton-desktop-launch" <<'SH'
#!/bin/sh
# Launch the desktop with the portable runtime next to this file.
dirname="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
export TON_BIN="$dirname/ton"
exec "$dirname/ton-desktop" "$@"
SH
chmod +x "$STAGE/ton-desktop-launch"

if [[ "$NO_TAR" == "0" ]]; then
  tar -C "$OUT_DIR" -czf "$OUT_DIR/ton-linux-x64.tar.gz" ton-linux-x64
  echo "wrote $OUT_DIR/ton-linux-x64.tar.gz"
fi

echo "staged $STAGE"
