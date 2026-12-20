#!/usr/bin/env bash
# Mount Google Drive on a Thunder instance where Colab has it, /content/drive/MyDrive, so code
# written for Colab runs unchanged. rclone.conf arrives on stdin before this script (written to
# ~/.config/rclone/rclone.conf with umask 077); drive-unmount.sh removes it again.
# Exit 0 with DRIVE_MOUNT=FUSE once mounted; 42 when the instance has no /dev/fuse; 1 otherwise.
set -u
export DEBIAN_FRONTEND=noninteractive

REMOTE="${1:-}"
MOUNTPOINT="${2:-/content/drive/MyDrive}"
RC_PORT="${3:-5572}"
if [ -z "$REMOTE" ]; then
  echo "usage: drive-mount.sh REMOTE [MOUNTPOINT] [RC_PORT]" >&2
  exit 2
fi
CONF="$HOME/.config/rclone/rclone.conf"
# The credential stays only while a mount needs it: any way out without one removes it.
trap 'mountpoint -q "$MOUNTPOINT" 2>/dev/null || rm -f "$CONF"' EXIT
if command -v mountpoint >/dev/null 2>&1 && mountpoint -q "$MOUNTPOINT"; then
  SRC=$(findmnt -no SOURCE "$MOUNTPOINT" 2>/dev/null)
  if [ "$SRC" != "$REMOTE" ]; then
    echo "DRIVE_MOUNT=OTHER $SRC"
    exit 43
  fi
  echo "DRIVE_MOUNT=FUSE"
  exit 0
fi
if [ ! -e /dev/fuse ]; then
  echo "DRIVE_MOUNT=NO_FUSE"
  exit 42
fi
# rclone from its GitHub release (the instance reaches GitHub directly), else the install script.
if ! command -v rclone >/dev/null 2>&1; then
  VERSION="v1.76.1"
  DEB="/tmp/rclone-${VERSION}.deb"
  for _ in 1 2 3; do
    curl -fsSL -o "$DEB" "https://github.com/rclone/rclone/releases/download/${VERSION}/rclone-${VERSION}-linux-amd64.deb" && break
    sleep 3
  done
  if [ -s "$DEB" ]; then
    sudo dpkg -i "$DEB" >/dev/null || true
  fi
  command -v rclone >/dev/null 2>&1 || { curl -fsSL https://rclone.org/install.sh | sudo bash >/dev/null; } || exit 1
fi
if ! command -v fusermount3 >/dev/null 2>&1 && ! command -v fusermount >/dev/null 2>&1; then
  sudo apt-get update -qq && sudo apt-get install -y -qq fuse3 >/dev/null || exit 1
fi
if ! grep -q '^user_allow_other' /etc/fuse.conf 2>/dev/null; then
  echo user_allow_other | sudo tee -a /etc/fuse.conf >/dev/null
fi
# The working folders Colab code expects, owned by the login user.
sudo mkdir -p "$MOUNTPOINT" /content/work /content/envs
sudo chown "$(id -u):$(id -g)" /content /content/drive "$MOUNTPOINT" /content/work /content/envs 2>/dev/null || true
mkdir -p "$HOME/.cache/rclone"
# VFS cache: what the disk can spare, keeping 20 GB for the job itself (at least 5 GB).
AVAIL_GB=$(df -BG --output=avail "$HOME/.cache/rclone" | tail -1 | tr -dc '0-9')
CACHE_GB=$(( ${AVAIL_GB:-25} - 20 ))
if [ "$CACHE_GB" -lt 5 ]; then CACHE_GB=5; fi
# --daemon keeps the session's output open: detach it fully or the SSH call never returns.
setsid rclone mount "$REMOTE" "$MOUNTPOINT" --daemon \
  --vfs-cache-mode full --vfs-cache-max-size "${CACHE_GB}G" --vfs-write-back 5s \
  --dir-cache-time 1m --allow-other --tpslimit 8 --tpslimit-burst 16 \
  --drive-stop-on-upload-limit \
  --rc --rc-addr "127.0.0.1:$RC_PORT" --rc-no-auth \
  --log-file "$HOME/.cache/agora-rclone-mount.log" --log-level NOTICE \
  </dev/null >/dev/null 2>&1
for _ in $(seq 1 30); do
  if mountpoint -q "$MOUNTPOINT"; then
    echo "DRIVE_MOUNT=FUSE cache_gb=$CACHE_GB"
    exit 0
  fi
  sleep 1
done
echo "DRIVE_MOUNT=FAILED"
tail -5 "$HOME/.cache/agora-rclone-mount.log" 2>/dev/null
exit 1
