#!/bin/bash
# The operator's own server between the supercomputer and Google Drive, for uploads only.
# Run there by AGORA over ssh; nothing of it stays but rclone itself.
#
#   relay.sh check  [PING_URL]                         memory disk, rclone, the way to Google, the tunnel
#   relay.sh probe  SAMPLE                             reads one file of the supercomputer, says how fast
#   relay.sh upload FROM TO TRANSFERS CHUNK_MB COPY    FROM on the supercomputer, TO in Drive
#   relay.sh store  FROM TO TRANSFERS COPY CHUNK_MB    FROM on the supercomputer, TO "bucket/path" in Backblaze B2 (remote B2STORE)
#   relay.sh promote FROM TO TRANSFERS CHUNK_MB COPY   FROM "bucket/path" in Backblaze B2, TO in Drive
#   relay.sh bring  FROM TO TRANSFERS COPY             FROM "bucket/path" in Backblaze B2 (a key that may only read), TO on the supercomputer
#   relay.sh code   URL COMMIT TO                      the commit's files as an archive, to TO on the supercomputer
#   relay.sh park   FROM TO                            the files listed (files_list) under FROM on another machine
#                                                      (a Thunder instance, THUNDER in rclone.conf), to TO on the supercomputer
#
# SAMPLE, FROM, TO and COPY (which copy it is: it runs once at a time) are in base64, so that no shell on the way has to understand them. Keys,
# passwords and access come on standard input after this script, as lines "FILE <name> <base64>"
# and a last "END", into a folder in memory (/dev/shm) that is removed however it ends. None of
# them is ever an argument of a program, where other users of the server could read it.
# An account with a password is logged in once, by ssh; all of the run goes through that login.
# Files pass as a stream: there is no cache and no copy on the disk.
# Exit: 41 no memory disk, 44 no rclone, 45 no login at the supercomputer, 46 no way to Google, 47 not the lines expected,
# 48 the same copy still runs here, 49 no git.
main() {
set -u
umask 077
echo RELAY=1
BIN="$HOME/.agora-relay/bin"
PATH="$BIN:$PATH"
ACTION="${1:-}"; [ $# -gt 0 ] && shift
D=""; P=""; W=""
leave() {
  trap '' INT TERM HUP PIPE  # another one must not cut this short
  [ -z "$W" ] || kill "$W" 2>/dev/null
  if [ -n "$P" ]; then kill "$P" 2>/dev/null; for _ in $(seq 50); do kill -0 "$P" 2>/dev/null || break; sleep 0.2; done; kill -9 "$P" 2>/dev/null; wait "$P" 2>/dev/null; fi
  [ -z "$D" ] || { logout "$D"; rm -rf "$D"; }
}
logout() { [ ! -S "$1/ctl" ] || ssh -F "$1/ssh.conf" -O exit hpc >/dev/null 2>&1 </dev/null; }
trap leave EXIT
trap 'exit 143' INT TERM HUP PIPE

plain() { printf '%s' "$1" | base64 -d; }
shm() { [ -w /dev/shm ] && [ "$(stat -f -c %T /dev/shm 2>/dev/null)" = tmpfs ]; }
# Takes away what a run that is gone left: its copy, its login, its folder.
sweep() { pkill -f -- "--config $1/rclone.conf" 2>/dev/null; logout "$1"; rm -rf "$1"; }
# The same copy, begun over a connection that broke: it ends before this one begins, or Drive
# would get its files twice.
alone() {
  local OLD OTHER
  for OLD in /dev/shm/agora-relay.*; do
    [ "$OLD" != "$D" ] && [ -O "$OLD" ] && [ "$(cat "$OLD/copy" 2>/dev/null)" = "$1" ] || continue
    OTHER=$(cat "$OLD/pid" 2>/dev/null)
    [ -z "$OTHER" ] || ! grep -qzE '^(upload|store|promote|bring)$' "/proc/$OTHER/cmdline" 2>/dev/null || kill "$OTHER" 2>/dev/null
    for _ in $(seq 200); do [ -d "$OLD" ] || break; kill -0 "$OTHER" 2>/dev/null || sweep "$OLD"; sleep 0.2; done
    [ ! -d "$OLD" ] || { echo "COPY=BUSY"; echo "ERROR : the same copy still runs on the upload server" >&2; exit 48; }
  done
  printf '%s' "$1" > "$D/copy"
}
# A folder in memory, filled from standard input. What a killed run left goes first.
begin() {
  shm || { echo SHM=NO; exit 41; }
  local OLD
  for OLD in /dev/shm/agora-relay.*; do
    [ -O "$OLD" ] && [ -r "$OLD/pid" ] && ! kill -0 "$(cat "$OLD/pid")" 2>/dev/null && sweep "$OLD"
  done
  D=$(mktemp -d /dev/shm/agora-relay.XXXXXX) || { D=""; exit 41; }
  echo $$ > "$D/pid"
  local TAG NAME VALUE DONE=""
  while IFS=' ' read -r TAG NAME VALUE; do
    case "$TAG" in
      END) DONE=1; break ;;
      '') ;;
      FILE)
        case "$NAME" in
          hpc_key|hpc_cert.pub|hpc_pass|known_hosts|ssh.conf|rclone.conf|gh_token|thunder_key|thunder_hosts|files_list) plain "$VALUE" > "$D/$NAME" || exit 47 ;;
          *) echo RELAY=BAD_NAME; exit 47 ;;
        esac ;;
      *) echo RELAY=BAD_LINE; exit 47 ;;
    esac
  done
  [ -n "$DONE" ] && [ -s "$D/rclone.conf" ] || { echo RELAY=CUT_OFF; exit 47; }
  command -v rclone >/dev/null 2>&1 || { echo RCLONE=NONE; exit 44; }
  # Filled in by the shell itself, not by a program that would show the text as an argument.
  local CONF
  for NAME in rclone.conf ssh.conf; do
    [ -e "$D/$NAME" ] || continue
    CONF=$(< "$D/$NAME")
    printf '%s\n' "${CONF//@DIR@/$D}" > "$D/$NAME"
  done
}
# The login with a password. rclone would answer whatever is asked with the password and tell
# nobody what it was; ssh asks this program, and what the supercomputer says goes back to AGORA.
login() {
  [ -e "$D/hpc_pass" ] || return 0
  local T E SAID SECRET
  command -v ssh >/dev/null 2>&1 || { echo "HPC_LOGIN=FAIL 0 the upload server has no ssh client"; exit 45; }
  mkdir -p "$BIN" && cat > "$BIN/agora-ask" <<'ASK' && chmod 700 "$BIN/agora-ask" || exit 45
#!/bin/bash
# Answers ssh for AGORA: the password, once, and only where a password is asked for.
# The question is the last line; what stands before it may explain anything.
Q="${1%"${1##*[![:space:]]}"}"; Q="${Q##*$'\n'}"; Q="${Q#(*@*) }"; Q="${Q,,}"
[[ $Q != *"'s password:" ]] || Q="password:"
# From off campus: "Enter your jAccount password, then authorize this login from your JiaoWoBan APP:"
ASKS='(password|密码)[[:space:]]*[:：]?$|^(please )?enter (your )?([a-z]+ )?password[,. ]|^请?输入[^,，]*密码'
if [ ! -e "$AGORA_ASKED/given" ] && [[ $Q =~ $ASKS ]] && [[ ! $Q =~ new|again|retype|one-time|otp|passcode|dynamic|新|一次性|动态(口令|密码) ]]; then
  : > "$AGORA_ASKED/given"
  cat "$AGORA_ASKED/hpc_pass"; echo
  exit 0
fi
printf '%s\n' "$1" > "$AGORA_ASKED/question"
kill "$PPID"
exit 1
ASK
  T=$SECONDS
  SSH_ASKPASS="$BIN/agora-ask" SSH_ASKPASS_REQUIRE=force DISPLAY="${DISPLAY:-none}" AGORA_ASKED="$D" \
    timeout 300 ssh -F "$D/ssh.conf" -o LogLevel=DEBUG1 -M -N -f hpc </dev/null >/dev/null 2>"$D/said" 3<&- &
  P=$!
  wait "$P"; E=$?
  P=""
  SECRET=$(< "$D/hpc_pass")
  rm -f "$D/hpc_pass"
  [ "$E" != 0 ] || { echo HPC_LOGIN=OK; return 0; }
  # What the supercomputer says beside its question stands only among what ssh logs.
  SAID=$(sed -n -e "s/.*kbd int \(name\|inst\): *//p" -e "/^debug[0-9]: /!p" "$D/said" | tail -n 8)
  [ ! -e "$D/question" ] || SAID="it asks: $(< "$D/question") $SAID"
  [ "$E" != 124 ] || SAID="$SAID timed out"
  [ -z "$SECRET" ] || SAID="${SAID//"$SECRET"/***}"
  echo "HPC_LOGIN=FAIL $((SECONDS - T)) $(printf '%s' "$SAID" | tr -s '[:space:]' ' ' | cut -c 1-600)"
  exit 45
}
# AGORA writes a line now and then. When it is gone or lets go, the run ends and its keys go; also
# when the run itself was killed and could not see to that.
watch() {
  exec 3<&0
  (
    trap - EXIT INT TERM HUP PIPE
    while IFS= read -r -t 120 _ <&3 && kill -0 "$$" 2>/dev/null; do :; done
    kill "$$" 2>/dev/null
    for _ in $(seq 150); do kill -0 "$$" 2>/dev/null || break; sleep 0.2; done
    [ ! -d "$D" ] || sweep "$D"
  ) >/dev/null 2>&1 &
  W=$!
}
pings() { printf 'url = "%s"\n' "$1" | curl -fsS --noproxy '*' --max-time 8 -o /dev/null -K - 2>/dev/null; }
# The way back to AGORA, for new access after an hour. Without it the hour is all there is, and
# rclone must not send the placeholder to Google.
tunnel() {
  local URL
  URL=$(sed -n 's/^token_url = //p' "$D/rclone.conf")
  [ -n "$URL" ] || { echo TUNNEL=UNUSED; return; }
  if pings "${URL/\/token\///ping/}"; then echo TUNNEL=OK; return; fi
  echo TUNNEL=NO
  sed -i -e '/^token_url = /d' -e 's/"refresh_token":"[^"]*",\{0,1\}//' "$D/rclone.conf"
}
new_enough() {
  local V
  V=$(rclone version 2>/dev/null | sed -n '1s/^rclone v\([0-9.]*\).*/\1/p')
  [ -n "$V" ] && [ "$(printf '%s\n' 1.65 "$V" | sort -V | head -n 1)" = 1.65 ]
}
unpack() { unzip -q "$1" 2>/dev/null || python3 -m zipfile -e "$1" . 2>/dev/null || busybox unzip -q "$1" 2>/dev/null; }
get_rclone() {
  local V=v1.76.1 N T E
  case "$(uname -m)" in x86_64) N="rclone-$V-linux-amd64" ;; aarch64) N="rclone-$V-linux-arm64" ;; *) return 1 ;; esac
  T=$(mktemp -d) || return 1
  ( cd "$T" && curl -fsSL --max-time 200 -o "$N.zip" "https://downloads.rclone.org/$V/$N.zip" \
    && curl -fsSL --max-time 30 -o SHA256SUMS "https://downloads.rclone.org/$V/SHA256SUMS" \
    && grep " $N.zip\$" SHA256SUMS | sha256sum -c --quiet - \
    && unpack "$N.zip" && mkdir -p "$BIN" && install -m 755 "$N/rclone" "$BIN/rclone" ) >/dev/null 2>&1 </dev/null
  E=$?
  rm -rf "$T"
  return $E
}

# git from the system's packages, as root or with sudo that asks nothing; nothing else is changed.
get_git() {
  command -v git >/dev/null 2>&1 && return 0
  local S=""
  if [ "$(id -u)" != 0 ]; then sudo -n true 2>/dev/null || return 1; S="sudo -n"; fi
  if command -v apt-get >/dev/null 2>&1; then
    $S env DEBIAN_FRONTEND=noninteractive apt-get -qq update && $S env DEBIAN_FRONTEND=noninteractive apt-get -qq install -y --no-install-recommends git
  elif command -v dnf >/dev/null 2>&1; then $S dnf -q -y install git
  elif command -v yum >/dev/null 2>&1; then $S yum -q -y install git
  elif command -v apk >/dev/null 2>&1; then $S apk add -q git
  else return 1; fi
} >/dev/null 2>&1 </dev/null
case "$ACTION" in
check)
  shm || { echo SHM=NO; exit 41; }
  echo "SHM=OK $(df -Pm /dev/shm | awk 'NR == 2 { print $4 }')"
  command -v curl >/dev/null 2>&1 || { echo CURL=NONE; exit 44; }
  new_enough || get_rclone || { echo RCLONE=NONE; exit 44; }
  hash -r
  echo "RCLONE_VER=$(rclone version 2>/dev/null | sed -n '1s/^rclone //p')"
  get_git; hash -r
  echo "GIT=$(git --version 2>/dev/null | sed -n '1s/^git version //p')"
  if [ -n "${1:-}" ]; then if pings "$1"; then echo TUNNEL=OK; else echo TUNNEL=NO; fi; fi
  # Google itself, not somebody who opens the encryption on the way.
  if curl -sv -o /dev/null --max-time 10 https://www.googleapis.com/generate_204 2>&1 | grep -qi 'issuer:.*Google Trust Services'; then echo GOOGLE=OK
  else echo GOOGLE=FAIL; exit 46; fi
  ;;
probe)
  begin
  watch
  login
  # One login; the clock starts with the first byte, for somebody may have to approve it.
  if SAID=$(set -o pipefail; timeout 260 rclone cat "HPCSFTP:$(plain "$1")" --config "$D/rclone.conf" --contimeout 240s --timeout 240s --retries 1 --low-level-retries 1 2>"$D/said" </dev/null \
    | { head -c 1 >/dev/null; T=$(date +%s%N); N=$(wc -c); echo "$N $(( ($(date +%s%N) - T) / 1000000 ))"; }) && [ "${SAID%% *}" -gt 0 ]; then echo "HPC_PROBE=OK $SAID"
  else echo "HPC_PROBE=FAIL $(grep -aE 'ERROR|CRITICAL|Failed|NOTICE' "$D/said" | tail -n 1 | cut -c 1-400)"; exit 1; fi
  ;;
upload)
  begin
  [ -z "${5:-}" ] || alone "$5"
  tunnel
  watch
  login
  rclone copy "HPCSFTP:$(plain "$1")" "gdrive:$(plain "$2")" --config "$D/rclone.conf" --exclude '*.agora-secret' \
    --transfers "$3" --checkers "$3" --retries 5 --low-level-retries 20 --drive-chunk-size "${4}M" --drive-stop-on-upload-limit \
    --stats 15s --stats-one-line --stats-log-level NOTICE </dev/null 3<&- &
  P=$!
  wait "$P"; E=$?
  P=""
  # Another login may have to be allowed by somebody: only when this one is gone.
  [ "$E" = 0 ] || [ ! -e "$D/ssh.conf" ] || ssh -F "$D/ssh.conf" -O check hpc >/dev/null 2>&1 </dev/null || echo HPC_LOGIN=LOST
  exit $E
  ;;
promote)
  # What is on Backblaze B2 and important, to Drive as well: both ends are far from here, and
  # the bytes pass in memory. Checked by rclone with the SHA-1 both keep.
  begin
  [ -z "${5:-}" ] || alone "$5"
  tunnel
  watch
  # One file gets the very name of TO; of a folder copyto does what copy does.
  rclone copyto "B2STORE:$(plain "$1")" "gdrive:$(plain "$2")" --config "$D/rclone.conf" \
    --transfers "$3" --checkers "$3" --retries 5 --low-level-retries 20 --drive-chunk-size "${4}M" --drive-stop-on-upload-limit --fast-list \
    --stats 15s --stats-one-line --stats-log-level NOTICE </dev/null 3<&- &
  P=$!
  wait "$P"; E=$?
  P=""
  exit $E
  ;;
store)
  # To Backblaze B2 (remote B2STORE in rclone.conf, a key lent for this copy): no daily limit.
  begin
  [ -z "${4:-}" ] || alone "$4"
  watch
  login
  # One part of a large file in memory for each transfer, as for Drive; up to 1 GB a file goes
  # in one piece, and B2 then keeps its SHA-1.
  rclone copy "HPCSFTP:$(plain "$1")" "B2STORE:$(plain "$2")" --config "$D/rclone.conf" --exclude '*.agora-secret' \
    --transfers "$3" --checkers "$3" --retries 5 --low-level-retries 20 --fast-list \
    --b2-chunk-size "${5:-64}M" --b2-upload-concurrency 1 --b2-upload-cutoff 1G \
    --stats 15s --stats-one-line --stats-log-level NOTICE </dev/null 3<&- &
  P=$!
  wait "$P"; E=$?
  P=""
  [ "$E" = 0 ] || [ ! -e "$D/ssh.conf" ] || ssh -F "$D/ssh.conf" -O check hpc >/dev/null 2>&1 </dev/null || echo HPC_LOGIN=LOST
  exit $E
  ;;
bring)
  # From Backblaze B2 to the supercomputer: data a job there works on. The key lent for it may
  # only read that folder. Checked by rclone: the size, and the hash where both ends give one.
  # --immutable: a file that is there already with other content is never changed (rclone says
  # so and ends with an error); the same file is skipped, so a copy that broke is made again.
  begin
  [ -z "${4:-}" ] || alone "$4"
  watch
  login
  rclone copyto "B2STORE:$(plain "$1")" "HPCSFTP:$(plain "$2")" --config "$D/rclone.conf" --immutable \
    --transfers "$3" --checkers "$3" --retries 5 --low-level-retries 20 --fast-list \
    --stats 15s --stats-one-line --stats-log-level NOTICE </dev/null 3<&- &
  P=$!
  wait "$P"; E=$?
  P=""
  [ "$E" = 0 ] || [ ! -e "$D/ssh.conf" ] || ssh -F "$D/ssh.conf" -O check hpc >/dev/null 2>&1 </dev/null || echo HPC_LOGIN=LOST
  exit $E
  ;;
code)
  # The commit is fetched here, in memory, with the access to GitHub for this one call; its files
  # go to the supercomputer as an archive, which is checked there against the hash said here.
  begin
  watch
  get_git; hash -r
  command -v git >/dev/null 2>&1 || { echo GIT=NONE; echo "ERROR : the upload server has no git" >&2; exit 49; }
  login
  U=$(plain "$1"); C=$(plain "$2"); R="$D/repo"
  git init -q --bare "$R" && mkdir -p "$R/info" && echo '* -text -eol -filter -ident -export-subst -export-ignore -working-tree-encoding' > "$R/info/attributes" || exit 1
  if [ -s "$D/gh_token" ]; then
    export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader
    GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$(< "$D/gh_token")" | base64 -w0)"; export GIT_CONFIG_VALUE_0
  fi
  rm -f "$D/gh_token"
  OK=""
  for N in 1 2 3; do GIT_TERMINAL_PROMPT=0 git -C "$R" fetch -q --depth 1 "$U" "$C" 2>"$D/said" </dev/null && { OK=1; break; }; sleep $((N * 3)); done
  unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0
  [ -n "$OK" ] || { echo "CODE=FETCH_FAILED $(tail -n 2 "$D/said" | tr -s '[:space:]' ' ' | cut -c 1-300)"; exit 1; }
  O=$(git -C "$R" cat-file commit "$C" | base64 -w0) || exit 1
  git -C "$R" -c core.autocrlf=false -c core.eol=lf archive --format=tar.gz -o "$D/code.tgz" "$C" || { echo CODE=ARCHIVE_FAILED; exit 1; }
  rm -rf "$R"
  S=$(sha256sum "$D/code.tgz" | cut -c 1-64)
  rclone copyto "$D/code.tgz" "HPCSFTP:$(plain "$3")" --config "$D/rclone.conf" --retries 5 --low-level-retries 20 </dev/null 3<&- &
  P=$!
  wait "$P"; E=$?
  P=""
  [ "$E" = 0 ] || exit $E
  echo "CODE_SHA=$S"; echo "CODE_OBJ=$O"; echo "CODE_BYTES=$(stat -c %s "$D/code.tgz")"
  ;;
park)
  # Files another machine of the operator could not send to Drive, kept on the supercomputer until
  # Drive takes them again. A stream from one to the other: nothing is written here.
  begin
  [ -s "$D/files_list" ] || { echo RELAY=CUT_OFF; exit 47; }
  watch
  login
  rclone copy "THUNDER:$(plain "$1")" "HPCSFTP:$(plain "$2")" --config "$D/rclone.conf" --files-from "$D/files_list" --no-traverse \
    --transfers 4 --checkers 4 --retries 5 --low-level-retries 20 --stats 15s --stats-one-line --stats-log-level NOTICE </dev/null 3<&- &
  P=$!
  wait "$P"; E=$?
  P=""
  [ "$E" = 0 ] || [ ! -e "$D/ssh.conf" ] || ssh -F "$D/ssh.conf" -O check hpc >/dev/null 2>&1 </dev/null || echo HPC_LOGIN=LOST
  exit $E
  ;;
*) echo RELAY=BAD_ACTION; exit 2 ;;
esac
}
main "$@"; exit $?
