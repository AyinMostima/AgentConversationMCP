#!/usr/bin/env bash
# Google Drive on a machine of the supercomputer, as its ordinary user (no sudo there).
#   drive.sh install BIN_DIR                      rclone, where the cluster has none
#   drive.sh uploads CONF REMOTE  whether files that are not text can be uploaded
#   drive.sh mount   REMOTE MOUNTPOINT CONF WORK [ro]  mounts; CONF is removed again if that fails
#   drive.sh status  MOUNTPOINT
#   drive.sh unmount MOUNTPOINT CONF WORK         waits for uploads, unmounts, removes CONF
#   drive.sh copy    FROM TO CONF WORK            starts a copy that goes on by itself; removes CONF at its end
#   drive.sh copying WORK                         how that copy stands
#   drive.sh b2reach                              whether Backblaze B2 answers from here
#   drive.sh b2copy  FROM TO CONF WORK [keep|one] the same copy, between this machine and the bucket;
#                                                 keep: a file that is there with other content stays (an error)
#   drive.sh reach                                whether Google Drive answers from here
#   drive.sh probe                                the same, and what a mount needs besides
# Traffic goes from this machine to Google, through one of AGORA_PROXY (a list) where there is no
# direct way. A proxy that answers with a certificate of its own is not used (DRIVE_NET=INTERCEPTED),
# unless the operator switched that on (AGORA_OPENED=1, DRIVE_NET=OPENED): the platform then reads
# along. CONF holds no more than an access token of an hour in that case, renewed by AGORA.
# Exit: 0; 42 no FUSE for users here; 44 no rclone; 45 uploads not finished; 46 no way to Google;
# 47 the mount point holds files; 48 unmounted, but files not yet in Drive stay in the cache;
# 1 otherwise.
set -u
ACTION="${1:-}"; shift || true
mounted() { awk -v m="$1" '$2 == m { found = 1 } END { exit !found }' /proc/mounts; }
# The mount's control socket: a short path on the node itself (shared storage takes none).
sock() { echo "/tmp/agora-$(id -u)-$(printf '%s' "$1" | cksum | cut -d' ' -f1).sock"; }
FUSERMOUNT=$(command -v fusermount3 || command -v fusermount || true)

# Only the system's own certificates count. Login nodes name a store in the environment that also
# trusts a proxy of the platform which opens the encryption: rclone would hand it the token.
# That store is kept for the operator's switch, since other nodes do not have it.
CA="$HOME/agora/.rclone/platform-ca.crt"
if [ -n "${AGORA_OPENED:-}" ] && [ -r "${SSL_CERT_FILE:-}" ]; then
  mkdir -p "${CA%/*}" && cp -f "$SSL_CERT_FILE" "$CA.$$" 2>/dev/null && mv -f "$CA.$$" "$CA"
fi
unset SSL_CERT_FILE SSL_CERT_DIR CURL_CA_BUNDLE
OPENED=0
FILES=https://www.googleapis.com/generate_204
# Both hosts rclone needs: the files, and the renewal of its access. Some nodes trust the
# platform's own certificate system-wide, so that curl alone finds nothing wrong: what counts is
# that Google's own issuer answers. TRUST=any: whoever answers, once the operator allowed it.
TRUST=google
answers() {
  local U E SAID
  [ $# -gt 0 ] || set -- "$FILES" https://oauth2.googleapis.com/token
  for U in "$@"; do
    SAID=$(curl -sv -o /dev/null --max-time 8 "$U" 2>&1); E=$?
    [ "$E" != 60 ] || OPENED=1
    [ "$E" = 0 ] || return 1
    if [ "$TRUST" != any ] && ! grep -qi 'issuer:.*Google Trust Services' <<< "$SAID"; then OPENED=1; return 1; fi
  done
}
# Direct, or as the environment says, or through one of the cluster's proxies.
net() {
  if answers; then echo DRIVE_NET=DIRECT; return 0; fi
  local P
  for P in ${AGORA_PROXY:-}; do
    export http_proxy="$P" https_proxy="$P" HTTP_PROXY="$P" HTTPS_PROXY="$P" no_proxy=localhost,127.0.0.1
    if answers; then echo DRIVE_NET=PROXY; return 0; fi
  done
  if [ "$OPENED" = 1 ] && [ -n "${AGORA_OPENED:-}" ] && [ -r "$CA" ]; then
    export SSL_CERT_FILE="$CA"; TRUST=any
    for P in ${AGORA_PROXY:-}; do
      export http_proxy="$P" https_proxy="$P" HTTP_PROXY="$P" HTTPS_PROXY="$P"
      if answers "$FILES"; then echo DRIVE_NET=OPENED; return 0; fi
    done
    unset SSL_CERT_FILE; TRUST=google
  fi
  if [ "$OPENED" = 1 ]; then echo DRIVE_NET=INTERCEPTED; else echo DRIVE_NET=NONE; fi
  return 1
}

# Backblaze B2 from here: as the environment says (the data nodes name the platform's proxy), or
# through one of the cluster's proxies. Only with a certificate of a public issuer: a proxy that
# answers with one of its own would read the key along, and is not used.
B2_URL="${AGORA_B2_URL:-https://api.backblazeb2.com/b2api/v4/b2_authorize_account}"
b2answers() {
  local SAID
  SAID=$(curl -sv -o /dev/null --max-time 10 "$B2_URL" 2>&1) || return 1
  [ -n "${AGORA_B2_ANY_ISSUER:-}" ] || grep -qiE "issuer:.*(Let's Encrypt|ISRG|DigiCert|Sectigo|GlobalSign|Amazon|Google Trust|GoDaddy|Entrust)" <<< "$SAID"
}
# A proxy may let curl through and leave rclone waiting for ever: the one that copies is asked itself, three
# times, for such a proxy lets it through now and then.
rcloneanswers() {
  local SAID E I
  case "$B2_URL" in https://*) ;; *) return 0 ;; esac
  command -v rclone >/dev/null 2>&1 || return 0
  for I in 1 2 3; do
    SAID=$(RCLONE_CONFIG=/dev/null timeout 15 rclone lsf :http: --http-url "${B2_URL%/b2api/*}/" --retries 1 --low-level-retries 1 --contimeout 8s --timeout 8s 2>&1); E=$?
    if [ "$E" -eq 124 ] || grep -qiE "EOF|time-?out|refused|reset|no such host|deadline|unreachable" <<< "$SAID"; then return 1; fi
  done
}
b2net() {
  local P
  if b2answers && rcloneanswers; then if [ -n "${https_proxy:-}${HTTPS_PROXY:-}" ]; then echo B2_NET=PROXY; else echo B2_NET=DIRECT; fi; return 0; fi
  for P in ${AGORA_PROXY:-}; do
    export http_proxy="$P" https_proxy="$P" HTTP_PROXY="$P" HTTPS_PROXY="$P" no_proxy=localhost,127.0.0.1
    if b2answers && rcloneanswers; then echo B2_NET=PROXY; return 0; fi
  done
  echo B2_NET=NONE; return 1
}
# A copy that goes on by itself: its sign of life, its log, its end, and CONF gone with it.
goes_on() {
  setsid bash -c '
    # One file gets the very name of TO, and rclone takes no filter with it.
    if [ -n "$ONE" ]; then set -- copyto "$FROM" "$TO" --config "$CONF"; else set -- copy "$FROM" "$TO" --config "$CONF" --exclude "*.agora-secret"; fi
    rclone "$@" $FLAGS --retries 5 --low-level-retries 20 --stats 15s --stats-one-line \
      --stats-log-level NOTICE </dev/null >"$WORK/copy.log" 2>&1 & P=$!
    # One that neither read nor wrote 4 MB in 20 minutes is ended, not left waiting (a large file being hashed reads).
    # Where the system does not count that, what its log says it copied stands for it.
    N=0; LONG="${AGORA_SILENT:-1200}"; BEFORE=0; SAID=none
    while kill -0 "$P" 2>/dev/null; do
      touch "$WORK/beat"
      N=$((N + 2))
      if [ "$N" -ge "$LONG" ]; then
        N=0; NOW=; while read -r K V; do case "$K" in rchar:|wchar:) NOW=$((${NOW:-0} + V)) ;; esac; done 2>/dev/null < "/proc/$P/io"
        TOLD=$(grep -ao "NOTICE: *[0-9.]* [A-Za-z]*" "$WORK/copy.log" | tail -n 1); STILL=
        if [ -n "$NOW" ]; then [ $((NOW - BEFORE)) -ge 4000000 ] || STILL=1; elif [ "$TOLD" = "$SAID" ] || [ -z "${TOLD##*: *0 B}" ]; then STILL=1; fi
        if [ -n "$STILL" ]; then
          echo "$(date "+%Y/%m/%d %H:%M:%S") ERROR : no answer from the storage for $((LONG / 60)) minutes: the copy stood still" >> "$WORK/copy.log"
          kill "$P" 2>/dev/null
        fi
        BEFORE="${NOW:-0}"; SAID="$TOLD"
      fi
      [ -e "$WORK/stop" ] && kill "$P" 2>/dev/null
      sleep 2
    done
    wait "$P"; E=$?
    rm -f "$CONF"
    echo "$E" > "$WORK/exit"' </dev/null >/dev/null 2>&1 &
  echo COPY=STARTED
}

case "$ACTION" in
b2reach)
  b2net || exit 46
  ;;
b2copy)
  FROM="$1"; TO="$2"; CONF="$3"; WORK="$4"
  if [ -e "$WORK/beat" ]; then echo COPY=STARTED; exit 0; fi
  command -v rclone >/dev/null 2>&1 || { rm -f "$CONF"; echo COPY=NO_RCLONE; exit 44; }
  b2net || { rm -f "$CONF"; echo COPY=NO_NET; exit 46; }
  mkdir -p "$WORK" && touch "$WORK/beat" || exit 1
  # Nothing is ever deleted by a copy; large files go in parts of 64 MB, four at a time.
  FLAGS="--transfers 4 --checkers 8 --b2-chunk-size 64M --b2-upload-cutoff 200M --b2-upload-concurrency 4"
  # What is brought never replaces a file that differs: a folder (keep) or one file (one).
  ONE=; case "${5:-}" in keep) FLAGS="$FLAGS --immutable" ;; one) FLAGS="$FLAGS --immutable"; ONE=1 ;; esac
  export FROM TO CONF WORK FLAGS ONE
  goes_on
  ;;
reach)
  net || exit 46
  ;;
probe)
  net || true
  if [ -e /dev/fuse ] && [ -n "$FUSERMOUNT" ]; then echo FUSE=YES; else echo FUSE=NO; fi
  echo "NODE=$(hostname)"
  ;;
install)
  BIN="$1"
  if [ -x "$BIN/rclone" ]; then echo "RCLONE=$BIN/rclone"; exit 0; fi
  # Compute nodes lack the one this node has: a copy in the shared folder serves them all.
  if HERE=$(command -v rclone); then
    mkdir -p "$BIN" && install -m 755 "$HERE" "$BIN/rclone.$$" 2>/dev/null && mv -f "$BIN/rclone.$$" "$BIN/rclone"
    echo "RCLONE=$HERE"; exit 0
  fi
  AGORA_OPENED="" net >/dev/null || true
  V=v1.76.1; N="rclone-$V-linux-amd64"
  T=$(mktemp -d) || exit 1
  trap 'rm -rf "$T"' EXIT
  cd "$T" || exit 1
  curl -fsSL --max-time 300 -o "$N.zip" "https://downloads.rclone.org/$V/$N.zip" \
    && curl -fsSL --max-time 60 -o SHA256SUMS "https://downloads.rclone.org/$V/SHA256SUMS" \
    && grep " $N.zip\$" SHA256SUMS | sha256sum -c --quiet - \
    && unzip -q "$N.zip" && mkdir -p "$BIN" && install -m 755 "$N/rclone" "$BIN/rclone" || { echo RCLONE=NONE; exit 44; }
  echo "RCLONE=$BIN/rclone"
  ;;
mount)
  REMOTE="$1"; AT="$2"; CONF="$3"; WORK="$4"; RO=(); [ "${5:-}" != ro ] || RO=(--read-only)
  echo "NODE=$(hostname)"
  if mounted "$AT"; then echo DRIVE_MOUNT=FUSE; exit 0; fi
  # Over files nobody could see them, and what is written would seem lost.
  if [ -L "$AT" ] || { [ -e "$AT" ] && [ ! -d "$AT" ]; } || [ -n "$(ls -A "$AT" 2>/dev/null)" ]; then rm -f "$CONF"; echo DRIVE_MOUNT=NOT_EMPTY; exit 47; fi
  trap 'mounted "$AT" || rm -f "$CONF"' EXIT
  [ -e /dev/fuse ] && [ -n "$FUSERMOUNT" ] || { echo DRIVE_MOUNT=NO_FUSE; exit 42; }
  command -v rclone >/dev/null 2>&1 || { echo DRIVE_MOUNT=NO_RCLONE; exit 44; }
  net || { echo DRIVE_MOUNT=NO_NET; exit 46; }
  mkdir -p "$AT" "$WORK"
  S=$(sock "$AT"); rm -f "$S"
  # In the background only once it is mounted; until then it says why not.
  (umask 077; setsid -w rclone mount "$REMOTE" "$AT" --config "$CONF" --daemon \
    --vfs-cache-mode full --vfs-cache-max-size 20G --vfs-write-back 5s --cache-dir "$WORK/cache-$(hostname -s)" "${RO[@]}" \
    --dir-cache-time 1m --tpslimit 8 --tpslimit-burst 16 --drive-stop-on-upload-limit \
    --rc --rc-addr "unix://$S" --rc-no-auth \
    --log-file "$WORK/mount.log" --log-level NOTICE </dev/null >/dev/null 2>&1) || { mounted "$AT" || { echo DRIVE_MOUNT=FAILED; tail -3 "$WORK/mount.log" 2>/dev/null; exit 1; }; }
  for _ in $(seq 1 40); do mounted "$AT" && { echo DRIVE_MOUNT=FUSE; exit 0; }; sleep 1; done
  echo DRIVE_MOUNT=FAILED; tail -3 "$WORK/mount.log" 2>/dev/null
  exit 1
  ;;
uploads)
  # What of it gets through: the platform's proxy looks into what is uploaded and refuses most
  # files that are not text, with a page of its own where Google would answer in JSON. A small one
  # may pass by chance, so the sample is of 3 MB.
  CONF="$1"; TO="$2"
  trap 'rm -f "$CONF"; rm -rf "${T:-}"' EXIT
  net >/dev/null || { echo UPLOADS=UNKNOWN; exit 46; }
  T=$(mktemp -d) || exit 1
  # Smaller ones too, by hand (AGORA_SIZES): what passes, and the first words of the proxy's page.
  for SIZE in ${AGORA_SIZES:-}; do
    mkdir -p "$T/s$SIZE"; head -c "$SIZE" /dev/urandom > "$T/s$SIZE/agora-upload-test-$$-$SIZE.bin"
    if SAID=$(timeout 100 rclone copy "$T/s$SIZE" "$TO" --config "$CONF" --retries 1 --low-level-retries 1 2>&1); then
      rclone deletefile "${TO}agora-upload-test-$$-$SIZE.bin" --config "$CONF" >/dev/null 2>&1; echo "SIZE_$SIZE=PASSED"
    else echo "SIZE_$SIZE=REFUSED $(grep -o '403 with body: *<.\{0,160\}' <<< "$SAID" | head -1 | sed 's/<[^>]*>/ /g' | tr -s ' ')"; fi
  done
  # And 3 MB in pieces (AGORA_CHUNKS, such as 1M or 256k): a proxy may read only so much of one request.
  for C in ${AGORA_CHUNKS:-}; do
    mkdir -p "$T/c$C"; head -c 3000000 /dev/urandom > "$T/c$C/agora-upload-test-$$-c$C.bin"
    if SAID=$(timeout 100 rclone copy "$T/c$C" "$TO" --config "$CONF" --drive-upload-cutoff 256k --drive-chunk-size "$C" --retries 1 --low-level-retries 1 2>&1); then
      rclone deletefile "${TO}agora-upload-test-$$-c$C.bin" --config "$CONF" >/dev/null 2>&1; echo "CHUNK_$C=PASSED"
    else echo "CHUNK_$C=REFUSED $(grep -o '40[0-9][^:]*: *.\{0,120\}' <<< "$SAID" | head -1 | sed 's/<[^>]*>/ /g' | tr -s ' ')"; fi
  done
  N="agora-upload-test-$$.bin"; head -c 3000000 /dev/urandom > "$T/$N"
  if SAID=$(timeout 100 rclone copy "$T/$N" "$TO" --config "$CONF" --retries 1 --low-level-retries 1 2>&1); then
    rclone deletefile "$TO$N" --config "$CONF" >/dev/null 2>&1
    echo UPLOADS=ALL
  elif grep -qi '403 with body: *<' <<< "$SAID"; then echo UPLOADS=TEXT
  else echo UPLOADS=UNKNOWN; fi
  ;;
copy)
  FROM="$1"; TO="$2"; CONF="$3"; WORK="$4"
  # Handed in twice (a lost connection): the first one goes on.
  if [ -e "$WORK/beat" ]; then echo COPY=STARTED; exit 0; fi
  command -v rclone >/dev/null 2>&1 || { rm -f "$CONF"; echo COPY=NO_RCLONE; exit 44; }
  net || { rm -f "$CONF"; echo COPY=NO_NET; exit 46; }
  mkdir -p "$WORK" && touch "$WORK/beat" || exit 1
  FLAGS="--transfers 4 --checkers 4 --drive-chunk-size 32M --drive-stop-on-upload-limit"
  ONE=
  export FROM TO CONF WORK FLAGS ONE
  goes_on
  ;;
copying)
  WORK="$1"
  [ -e "$WORK/beat" ] || { echo COPY=UNKNOWN; exit 0; }
  if [ -s "$WORK/exit" ]; then echo "COPY=ENDED $(cat "$WORK/exit")"
  # The data host is several machines, so a process cannot be looked for: its sign of life can.
  elif [ $(( $(date +%s) - $(stat -c %Y "$WORK/beat") )) -gt 300 ]; then echo COPY=LOST
  else echo COPY=RUNNING; fi
  echo ---LOG---
  # Without the pages an error may carry.
  { tail -c 300000 "$WORK/copy.log" 2>/dev/null | grep -aE '^20[0-9]{2}/' || tail -c 3000 "$WORK/copy.log" 2>/dev/null; } | tail -c 3000
  ;;
status)
  if mounted "$1"; then echo DRIVE_MOUNT=FUSE; else echo DRIVE_MOUNT=NONE; fi
  echo "NODE=$(hostname)"
  for AT in "$@"; do if mounted "$AT"; then echo "AT=$AT"; fi; done
  ;;
unmount)
  AT="$1"; CONF="$2"; WORK="$3"
  S=$(sock "$AT"); CACHE="$WORK/cache-$(hostname -s)"
  echo "NODE=$(hostname)"
  if mounted "$AT"; then
    for _ in $(seq 1 360); do
      # An answer that cannot be read is not "nothing left": then it stays mounted.
      LEFT=$(rclone rc vfs/stats --unix-socket "$S" 2>/dev/null | tr -d ' \t' | sed -n 's/^"uploads\(InProgress\|Queued\)":\([0-9]*\).*/\2/p' | awk '{ n += $1; seen = 1 } END { print seen ? n : "unknown" }')
      [ "$LEFT" = 0 ] && break
      # Files that were refused three times and more will not get through by waiting: they are kept.
      STUCK=$(rclone rc vfs/queue --unix-socket "$S" 2>/dev/null | tr -d ' \t' | awk -F: '/^"tries"/ { n += 1; if ($2 + 0 < 3) young = 1 } /^"uploading":true/ { young = 1 } END { print (n > 0 && !young) ? n : 0 }')
      [ "$STUCK" = 0 ] || { LEFT=0; break; }
      sleep 5
    done
    [ "$LEFT" = 0 ] || { echo "DRIVE_MOUNT=BUSY uploads=$LEFT"; exit 45; }
    "$FUSERMOUNT" -u "$AT" || { echo DRIVE_MOUNT=BUSY; exit 45; }
  fi
  rm -f "$CONF" "$S"
  # Written there and not yet in Drive (an upload failed, or rclone was killed): kept, and sent
  # when the same folder is mounted at the same place again.
  UNSENT=$(grep -rlE '"Dirty": *true' "$CACHE/vfsMeta" 2>/dev/null | wc -l)
  [ "$UNSENT" = 0 ] || { echo "DRIVE_MOUNT=NONE unsent=$UNSENT"; exit 48; }
  rm -rf "$CACHE"
  echo DRIVE_MOUNT=NONE
  ;;
*)
  echo "usage: drive.sh install|mount|status|unmount ..." >&2; exit 2
  ;;
esac
