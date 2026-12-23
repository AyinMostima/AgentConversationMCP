import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The script of the data node with stand-ins for curl and rclone: a proxy that lets curl through and leaves rclone waiting.
const bash = (script) => {
  const [program, args] = process.platform === 'win32' ? ['wsl', ['-d', 'Ubuntu', '-e', 'bash', '-s']] : ['bash', ['-s']];
  return spawnSync(program, args, { input: script, encoding: 'utf8', timeout: 60_000, windowsHide: true });
};
const skip = bash('echo ok').stdout?.trim() === 'ok' ? false : 'no Linux here';
const drive = readFileSync(new URL('../../scripts/hpc/drive.sh', import.meta.url), 'utf8').replaceAll('\r', '');
const within = (body) => bash(`
D=$(mktemp -d /tmp/acm-way-XXXXXX); trap 'rm -rf "$D"' EXIT; mkdir "$D/bin"
cat > "$D/drive.sh" <<'AGORA_DRIVE'
${drive}
AGORA_DRIVE
cat > "$D/bin/curl" <<'STUB'
#!/bin/bash
echo "* issuer: C=US; O=Let's Encrypt; CN=R11" >&2
STUB
cat > "$D/bin/rclone" <<'STUB'
#!/bin/bash
echo "$1 $https_proxy" >> "$D/asked"
case "$1:$https_proxy" in
  lsf:http://bad:1) echo 'ERROR : error listing: Get "https://api.backblazeb2.com/": net/http: TLS handshake timeout'; exit 5 ;;
  lsf:http://flaky:1) [ "$(grep -c 'lsf http://flaky' "$D/asked")" -lt 3 ] || { echo 'EOF'; exit 5; } ;;
  copy:http://silent:1) exec sleep 60 ;;
  copy:http://zero:1) for i in $(seq 1 30); do echo "2026/01/01 00:00:00 NOTICE:           0 B / 47.691 MiB, 0%, 0 B/s, ETA - (xfr#0/12)"; sleep 1; done ;;
  copy:http://slow:1) echo "2026/01/01 00:00:00 NOTICE:           0 B / 2 MiB, 0%, 0 B/s, ETA -"; echo "2026/01/01 00:00:01 NOTICE:     0 B / 2 MiB, 0%, 0 B/s, ETA 1s"; for i in 1 2 3 4 5; do head -c 6000000 /dev/zero > /dev/null; echo "2026/01/01 00:00:01 NOTICE:     $i MiB / 5 MiB, 50%, 1 B/s, ETA 1s"; sleep 2; done ;;
  copy:http://halfway:1) echo "2026/01/01 00:00:00 NOTICE:     1 MiB / 2 MiB, 50%, 1 B/s, ETA 1s"; head -c 6000000 /dev/zero > /dev/null; exec sleep 60 ;;
  copy:*) echo "2026/01/01 00:00:00 NOTICE: 1 B / 1 B, 100%, 1 B/s, ETA 0s" >&2 ;;
esac
STUB
chmod +x "$D/bin/"*; export D PATH="$D/bin:$PATH" https_proxy=http://bad:1 HTTPS_PROXY=http://bad:1
${body}`);

test('the data node takes the proxy rclone gets through, not the one only curl does', { skip }, () => {
  const { stdout, stderr } = within(`
AGORA_PROXY="http://bad:1 http://flaky:1 http://good:1" bash "$D/drive.sh" b2copy a B2STORE:b/a "$D/key" "$D/work"
for i in $(seq 1 20); do [ -s "$D/work/exit" ] && break; sleep 0.5; done
grep copy "$D/asked"; echo "exit $(cat "$D/work/exit")"
AGORA_PROXY="http://bad:1" bash "$D/drive.sh" b2reach`);
  assert.deepEqual(stdout.trim().split('\n'), ['B2_NET=PROXY', 'COPY=STARTED', 'copy http://good:1', 'exit 0', 'B2_NET=NONE'], stderr);
});

for (const [way, end] of [['silent', 'ENDED 143\n---LOG---\n.*ERROR : no answer from the storage'], ['zero', 'ENDED 143\n---LOG---\n[^]*ERROR : no answer from the storage'], ['halfway', 'ENDED 143\n---LOG---\n[^]*ERROR : no answer from the storage'], ['slow', 'ENDED 0\n---LOG---\n']]) test(`a copy that stands still is ended and says so, one that reads goes on: ${way}`, { skip }, () => {
  const { stdout, stderr } = within(`
export https_proxy=http://${way}:1 AGORA_SILENT=4
bash "$D/drive.sh" b2copy a B2STORE:b/a "$D/key" "$D/work"
for i in $(seq 1 30); do [ -s "$D/work/exit" ] && break; sleep 0.5; done
bash "$D/drive.sh" copying "$D/work"`);
  assert.match(stdout, new RegExp(`COPY=STARTED\nCOPY=${end}`), stderr);
});
