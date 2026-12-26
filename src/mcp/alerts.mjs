// Tells the person at this machine when something stopped working, so that the
// routes between the AI sessions need no attention as long as nothing is said.
//
// What counts as a problem (see findProblems):
//   - the signal that triggers a session from outside (its wake hook) was
//     refused, or never arrived at the other side;
//   - the signal was accepted, yet the session did not come for the work that
//     waits for it;
//   - work waits for a session that hosts bots, it is not listening, and
//     nothing is set up to trigger it;
//   - handing an urgent message to a client's own command failed.
//
// Code sources (see findCodeProblems) are announced in the lobby as well, since the sessions
// act on them: the shared GitHub token rejected or about to expire, a source that could not be
// fetched for SOURCE_DOWN_MS, an attempt to take a project's code from another source than
// its required one.
//
// A signal that the network swallowed is not a problem yet: it is retried by
// itself (see src/core/wake.hpp), so it is announced only when nothing has got
// through for LOST_FOR_MS. A refusal by the other side is announced at once.
//
// Each problem is announced once when it appears and again after
// REMIND_AFTER_MS while it lasts. A problem that went away and comes back is
// announced again. The announcement is a notification of the operating system
// plus one line in <data>/logs/alerts.log. The operator can switch the
// notifications off in the console (settings.alerts_enabled); the log is kept.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const REMIND_AFTER_MS = 3 * 60 * 60 * 1000;
const LOST_FOR_MS = 5 * 60 * 1000;
const SILENT_AFTER_MS = 3 * 60 * 1000;
const UNATTENDED_AFTER_MS = 5 * 60 * 1000;
const LISTENING_MS = 2 * 60 * 1000;
const SOURCE_DOWN_MS = 10 * 60 * 1000;

/**
 * Problems with code sources, from the GitHub token's state and the sources' health
 * (code-versions health()). Each carries lobby: true.
 */
export function findCodeProblems({ token, health } = {}, now = Date.now()) {
  const problems = [];
  if (token?.state === 'invalid') {
    problems.push({ key: 'github-token-invalid', lobby: true, title: 'AGORA: GitHub token rejected', text: 'GitHub no longer accepts the shared token; fetching falls back to this machine\'s login and VMs get none. Replace it in Settings > Code sources.' });
  }
  if (token?.state === 'ok' && token.expiring && token.expires_at) {
    problems.push({ key: `github-token-expiring:${token.expires_at}`, lobby: true, title: 'AGORA: GitHub token expires soon', text: `The shared token expires ${token.expires_at.slice(0, 10)}. Replace it in Settings > Code sources before then.` });
  }
  for (const down of health?.failing ?? []) {
    if (now - Date.parse(down.since) > SOURCE_DOWN_MS) {
      problems.push({ key: `code-source-down:${down.source}`, lobby: true, title: `AGORA: code source ${down.source} cannot be fetched`, text: `Since ${down.since}: ${String(down.detail).slice(0, 160)}. Runs that need it cannot resolve a commit.` });
    }
  }
  for (const refusal of health?.refused ?? []) {
    problems.push({ key: `code-source-refused:${refusal.at}:${refusal.scope}`, lobby: true, title: `AGORA: ${refusal.scope} must use ${refusal.required}`, text: `A session tried to take compute code for ${refusal.scope} from ${refusal.used} at ${refusal.at}; it was refused. Use code_version resolve with the project's scope.` });
  }
  return problems;
}

/** The status code of a refusal, or undefined when the signal never got an answer. */
const statusOf = (detail) => /^HTTP (\d+)/.exec(detail ?? '')?.[1];

/** Maps a webhook HTTP status or network error to a concise diagnostic message. */
function refusal(detail) {
  const code = statusOf(detail);
  if (code === '401' || code === '403') return 'Invalid or rotated webhook key. Re-register the auto-trigger key.';
  if (code === '404' || code === '410') return 'Webhook URL is invalid or expired. Recreate or re-copy the routine URL.';
  if (code === '429') return 'Webhook endpoint is rate-limited. Retrying automatically.';
  if (code !== undefined) return `Webhook endpoint returned HTTP ${code}.`;
  return `Unreachable for ${LOST_FOR_MS / 60000} minutes; retrying automatically (${(detail ?? 'unknown error').slice(0, 80)}). Check network or proxy settings.`;
}

// A result that is owed is worth the operator's attention after this long.
const OWED_AFTER_MS = 60 * 60 * 1000;

/**
 * Finds active route problems from a bootstrap snapshot.
 * Each problem carries a stable key for deduplication across polling rounds.
 */
export function findProblems(state, now = Date.now()) {
  const problems = [];
  const age = (iso) => (iso === null || iso === undefined ? Number.POSITIVE_INFINITY : now - new Date(iso).getTime());
  const name = (session) => {
    const agent = state.agents.find((entry) => entry.agent_id === session.agent_id);
    return `${agent?.display_name ?? session.agent_id} (${session.label})`;
  };
  for (const session of state.sessions.filter((entry) => entry.status === 'active')) {
    const waiting = state.bot_requests.filter((entry) => entry.host.session_id === session.session_id && entry.status === 'queued');
    const hook = state.wake_hooks.find((entry) => entry.session_id === session.session_id && entry.enabled);
    if (hook !== undefined && hook.last_status === 'failed') {
      // Key by failure class so varying network error strings stay deduplicated.
      const code = statusOf(hook.last_detail);
      if (code !== undefined) {
        problems.push({ key: `wake-failed:${session.session_id}:${code}`, title: `AGORA: Wake trigger refused for ${name(session)}`, text: refusal(hook.last_detail) });
      } else if (age(hook.last_ok_at) > LOST_FOR_MS && age(hook.last_attempt_at) < 2 * LOST_FOR_MS) {
        problems.push({ key: `wake-lost:${session.session_id}`, title: `AGORA: Wake trigger unreachable for ${name(session)}`, text: refusal(hook.last_detail) });
      }
    } else if (hook !== undefined && hook.last_status === 'ok' && age(hook.last_ok_at) > SILENT_AFTER_MS && waiting.some((entry) => entry.created_at <= (hook.last_attempt_at ?? hook.last_ok_at)) && (session.host_seen_at === null || session.host_seen_at < hook.last_ok_at)) {
      problems.push({ key: `wake-silent:${session.session_id}`, title: `AGORA: ${name(session)} did not pull queued work`, text: `The wake signal succeeded, while ${waiting.length} request(s) remain queued. Check that the client app is running and connected to this machine.` });
    } else if (hook === undefined && waiting.length > 0 && age(session.host_seen_at) > LISTENING_MS && Math.max(...waiting.map((entry) => age(entry.created_at))) > UNATTENDED_AFTER_MS) {
      problems.push({ key: `no-trigger:${session.session_id}`, title: `AGORA: ${waiting.length} queued bot request(s) waiting`, text: `${name(session)} is offline with no wake hook configured. Run the auto-trigger setup prompt once.` });
    }
    const delivery = (state.client_hooks ?? []).find((entry) => entry.session_id === session.session_id)?.last_urgent;
    if (session.urgent_dispatch && delivery?.route === 'command' && delivery.status === 'failed') {
      problems.push({ key: `dispatch-failed:${session.session_id}:${delivery.at}`, title: `AGORA: Urgent delivery failed for ${name(session)}`, text: `${delivery.detail ?? 'Unknown error'}. The message stays unread for the next turn.` });
    }
  }
  // Results a session owes (see owed_results in the control service): said once the oldest
  // request has been open for OWED_AFTER_MS. Keyed by that request, so that the same one is
  // not announced again before the reminder period, and a newer one is.
  for (const owed of state.owed_results ?? []) {
    const session = state.sessions.find((entry) => entry.session_id === owed.session_id);
    const oldest = owed.requests?.[0];
    if (session !== undefined && oldest !== undefined && age(owed.oldest_at) > OWED_AFTER_MS) {
      const hours = Math.floor(age(owed.oldest_at) / 3600000);
      problems.push({
        key: `owed:${owed.session_id}:${oldest.message_id}`,
        title: `AGORA: ${name(session)} owes ${owed.count}${owed.more ? '+' : ''} result(s)`,
        text: `The oldest request (from ${oldest.from}) has been open for ${hours >= 1 ? `${hours} h` : 'over an hour'}${oldest.state === 'holding' ? '; it was only acknowledged as received' : '; nothing came back'}. See Sessions in the console.`,
      });
    }
  }
  for (const [client, mark] of Object.entries(state.client_limits ?? {})) {
    if (mark && typeof mark.until === 'string' && Date.parse(mark.until) > now) {
      const detail = mark.detail ? ` Vendor message: ${String(mark.detail).slice(0, 140)}` : '';
      problems.push({
        key: `client-quota:${client}:${mark.until}`,
        title: `AGORA: Usage quota exhausted for ${client}`,
        text: `Idle dispatch paused until ${mark.until}. Messages remain unread.${detail}`,
      });
    }
  }
  return problems;
}

// How long before an outdated sign-in runs out the operator hears of it.
const SIGN_IN_AHEAD_MS = 24 * 60 * 60 * 1000;

/** Codex folders whose sign-in has run out or does so within a day, as Cockpit's link tells them. */
export function findSignInProblems(signIns, now = Date.now()) {
  return (signIns ?? [])
    .filter((entry) => entry.signed_out || Date.parse(entry.sign_in_until) - now < SIGN_IN_AHEAD_MS)
    .map((entry) => ({
      key: `sign-in:${entry.pool}:${entry.signed_out ? 'out' : 'soon'}`,
      title: `AGORA: Codex sign-in ${entry.signed_out ? 'expired' : 'expires soon'} in ${entry.pool}`,
      text: `${entry.account ?? 'This account'} is signed in at Cockpit, but this instance's folder holds an older copy${entry.signed_out ? '; no task is started there' : ` that serves until ${entry.sign_in_until}`}. Start the instance once in Cockpit Tools to write the current sign-in.`,
    }));
}

/** A notification of the operating system. On Windows: a balloon from the notification area. */
export function systemNotification({ title, text }) {
  if (process.platform !== 'win32') {
    return;
  }
  const quoted = (value) => `'${String(value).replaceAll("'", "''")}'`;
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$icon = New-Object System.Windows.Forms.NotifyIcon',
    '$icon.Icon = [System.Drawing.SystemIcons]::Warning',
    '$icon.Visible = $true',
    `$icon.ShowBalloonTip(20000, ${quoted(title)}, ${quoted(text)}, 'Warning')`,
    'Start-Sleep -Seconds 21',
    '$icon.Dispose()',
  ].join('; ');
  // The script travels as UTF-16 so that no code page touches the text.
  const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => undefined);
  child.unref();
}

/**
 * Starts the periodic check. `adminToken()` returns the operator credential of
 * the local service; `say(line)` receives one-line diagnostics. ACM_ALERT_COMMAND
 * (JSON array, e.g. ["node","stand-in.mjs"]) replaces the system notification;
 * title and text are appended as two arguments. Returns a function that stops it.
 */
export function startAlerts({ coreUrl, adminToken, dataDir, intervalMs = 30000, say, env = process.env, codeState = () => undefined, signIns = () => [] }) {
  const announced = new Map();
  let busy = false;
  const standIn = env.ACM_ALERT_COMMAND ? JSON.parse(env.ACM_ALERT_COMMAND) : undefined;
  const notify = (problem) => {
    if (standIn === undefined) {
      systemNotification(problem);
      return;
    }
    const child = spawn(standIn[0], [...standIn.slice(1), problem.title, problem.text], { stdio: 'ignore', windowsHide: true });
    child.on('error', () => undefined);
  };

  async function round() {
    if (busy) {
      return;
    }
    busy = true;
    try {
      const response = await fetch(`${coreUrl}/api/v1/bootstrap`, { headers: { 'x-acm-admin-token': adminToken() } });
      const envelope = await response.json();
      if (!envelope.ok) {
        return;
      }
      let code;
      try {
        code = codeState();
      } catch {
        code = undefined;
      }
      const problems = [...findProblems(envelope.result), ...findCodeProblems(code), ...findSignInProblems(signIns())];
      const lobby = (envelope.result.conversations ?? []).find((entry) => entry.kind === 'lobby')?.conversation_id;
      const present = new Set(problems.map((problem) => problem.key));
      for (const key of [...announced.keys()]) {
        if (!present.has(key)) {
          announced.delete(key);
        }
      }
      for (const problem of problems) {
        let notice = announced.get(problem.key);
        if (notice === undefined || Date.now() - notice.at >= REMIND_AFTER_MS) {
          notice = { at: Date.now() };
          announced.set(problem.key, notice);
          try {
            mkdirSync(join(dataDir, 'logs'), { recursive: true });
            appendFileSync(join(dataDir, 'logs', 'alerts.log'), `${new Date().toISOString()} ${problem.title}: ${problem.text}\n`);
          } catch {
            // The log is a convenience.
          }
          say(`alert: ${problem.key}`);
          if (envelope.result.settings.alerts_enabled !== false) {
            notify(problem);
          }
          if (problem.lobby) {
            // A lost reply must retry the same message with the same key.
            notice.pending = JSON.stringify({ body: `[AGORA] ${problem.title.replace(/^AGORA: /, '')}. ${problem.text}`.slice(0, 1000), idempotency_key: `alert-${problem.key}-${notice.at}`.slice(0, 128) });
          }
        }
        if (notice.pending && lobby !== undefined) {
          try {
            const posted = await fetch(`${coreUrl}/api/v1/conversations/${encodeURIComponent(lobby)}/messages`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-acm-admin-token': adminToken() },
              body: notice.pending,
              signal: AbortSignal.timeout(10_000),
            });
            const answer = await posted.json();
            if (posted.ok && answer.ok) delete notice.pending;
            else say(`lobby alert failed: ${problem.key} (HTTP ${posted.status})`);
          } catch (error) {
            say(`lobby alert failed: ${problem.key}: ${error.message}`);
          }
        }
      }
    } catch {
      // The service is restarting or stopping; the next round sees it.
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(() => void round(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
