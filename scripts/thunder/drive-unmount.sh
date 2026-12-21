#!/usr/bin/env bash
set -u

# Parse normal and status-only invocations consistently.
STATUS_ONLY=0
if [ "${1:-}" = "--status" ]; then
  STATUS_ONLY=1
  MOUNTPOINT="${2:-/content/drive/MyDrive}"
  TIMEOUT_SECONDS="${3:-900}"
  RC_PORT="${4:-5572}"
else
  MOUNTPOINT="${1:-/content/drive/MyDrive}"
  TIMEOUT_SECONDS="${2:-900}"
  RC_PORT="${3:-5572}"
fi
CONF="$HOME/.config/rclone/rclone.conf"
LOG="$HOME/.cache/agora-rclone-mount.log"
# Google refuses uploads past 750 GB a day; --drive-stop-on-upload-limit then stops them.
cap_note() {
  if grep -qi "upload limit\|uploadLimitExceeded" "$LOG" 2>/dev/null; then echo " upload_cap=reached"; fi
}
# Files written there that never reached Drive (an upload failed, or rclone was killed): they are
# only in its cache, and are sent when the same folder is mounted again.
all_sent() {
  local N
  N=$(grep -rlE '"Dirty": *true' "$HOME/.cache/rclone/vfsMeta" 2>/dev/null | wc -l)
  [ "$N" -eq 0 ] || { echo "DRIVE_DRAINED=NO unsent=$N"; return 1; }
}
read_upload_stats() {
  local stats
  stats="$(rclone rc vfs/stats --url "http://127.0.0.1:$RC_PORT" 2>/dev/null)" || return 1
  printf '%s' "$stats" | python3 -c '
import json
import sys

try:
    value = json.load(sys.stdin)
    cache = value["diskCache"]
    in_progress = cache["uploadsInProgress"]
    queued = cache["uploadsQueued"]
    if isinstance(in_progress, bool) or isinstance(queued, bool):
        raise ValueError("boolean counter")
    print(int(in_progress), int(queued))
except (ValueError, TypeError, KeyError, json.JSONDecodeError):
    sys.exit(1)
'
}

# Status never changes the mount.
if [ "$STATUS_ONLY" -eq 1 ]; then
  if command -v mountpoint >/dev/null 2>&1 && mountpoint -q "$MOUNTPOINT"; then
    UP=0
    QUEUED=0
    if command -v rclone >/dev/null 2>&1 && COUNTERS="$(read_upload_stats)"; then
      read -r UP QUEUED <<EOF
$COUNTERS
EOF
      echo "DRIVE_MOUNT=FUSE uploadsInProgress=$UP uploadsQueued=$QUEUED$(cap_note)"
    else
      echo "DRIVE_MOUNT=FUSE uploads=unknown$(cap_note)"
    fi
  else
    echo "DRIVE=NONE uploadsInProgress=0 uploadsQueued=0"
  fi
  exit 0
fi
if command -v mountpoint >/dev/null 2>&1 && mountpoint -q "$MOUNTPOINT"; then
  DEADLINE=$(( $(date +%s) + TIMEOUT_SECONDS ))
  while :; do
    UP=0
    QUEUED=0
    if command -v rclone >/dev/null 2>&1 && COUNTERS="$(read_upload_stats)"; then
      read -r UP QUEUED <<EOF
$COUNTERS
EOF
    else
      UP=-1
      QUEUED=-1
    fi
    if [ "$UP" -eq 0 ] && [ "$QUEUED" -eq 0 ]; then
      if command -v fusermount3 >/dev/null 2>&1; then
        fusermount3 -u "$MOUNTPOINT" || { echo "DRIVE_DRAINED=NO"; exit 3; }
      elif command -v fusermount >/dev/null 2>&1; then
        fusermount -u "$MOUNTPOINT" || { echo "DRIVE_DRAINED=NO"; exit 3; }
      else
        echo "DRIVE_DRAINED=NO"
        exit 3
      fi
      # The credential leaves with the mount: nothing of it stays on the instance.
      rm -f "$CONF"
      all_sent || exit 3
      echo "DRIVE_DRAINED=YES"
      exit 0
    fi
    if [ "$(date +%s)" -ge "$DEADLINE" ]; then
      echo "DRIVE_DRAINED=NO"
      exit 3
    fi
    sleep 5
  done
fi
rm -f "$CONF"
all_sent || exit 3
echo "DRIVE=NONE"
exit 0
