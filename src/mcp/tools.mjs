// Public MCP tool contract. The gateway validates shapes here and forwards the
// arguments unchanged; every rule (identity, membership, idempotency) is
// decided by the control service. No tool accepts a sender or reader identity:
// the caller is always the session behind the presented credential.
//
// Every client carries the instructions and the whole tool list in its context,
// for every conversation and every turn: each sentence here is paid for by all
// of them. Say what a caller needs to call the tool correctly, once, and no
// more; what a result field means belongs to the result. test/mcp/lean.spec.mjs
// holds the budget.
import { z } from 'zod';

const conversationId = z.string().min(1).describe('Conversation id (cnv_...)');
const idempotencyKey = z
  .string()
  .min(1)
  .max(128)
  .describe('Stable caller-chosen key; repeating key and arguments returns the original result.');
const recipients = z
  .array(z.string().min(1))
  .max(64)
  .optional()
  .describe('Session ids (ses_...) that alone may read this. Omit for every member.');

const urgent = z
  .boolean()
  .optional()
  .describe('true only when a reader must act now. Interrupts the windows in to_windows or, without them, the last used window of the one session addressed; naming nobody interrupts nobody (urgent_note). Only a few per hour, then it goes as an ordinary message (urgent_downgraded).');

const instant = z
  .enum(['data_request', 'colab_auth'])
  .optional()
  .describe('Single-recipient urgent bypass (data_request or colab_auth); wakes the session immediately outside its wake limit.');

// Version of the tool contract below: raise it whenever a tool is added or
// removed or the parameters of one change, together with kToolContract in
// src/core/control_service.hpp. A client keeps the bridge it started with, so
// this is how the console recognises one that has to be restarted, and how a
// bridge knows to tell its client to list the tools again (no reconnect needed).
// test/mcp/lean.spec.mjs holds the list's digest beside this number: a change of
// the list without a new number fails there.
export const TOOL_CONTRACT = 24;

const toWindows = z
  .array(z.string().min(1))
  .max(32)
  .optional()
  .describe('Target window names from project_sessions[].windows to scope hook delivery and urgent wakes. Omit for all windows.');

const answers = z
  .union([z.string().min(1).max(96), z.number().int().positive(), z.array(z.union([z.string().min(1).max(96), z.number().int().positive()])).min(1).max(16)])
  .optional()
  .describe('message_id or sequence number (or up to 16) of the request(s) in this conversation that this reply settles. Set it whenever you deliver a result for something in awaiting_your_reply.');

export const SERVER_INSTRUCTIONS = [
  'AGORA (acm): a shared conversation service where the AI sessions on this computer and a human operator work on the same tasks.',
  'Call check_in at the start of every turn. Handle awaiting_your_reply first: reply where each message was sent (with answers set to its message_id when you deliver a result) or, when it needs no reply, call acknowledge_message. Then act on the new messages and tasks that concern you. shared_rules are the operator\'s standing instructions: follow them.',
  'NOT_PAIRED: call request_pairing with your client kind and working directory, then check_in again; only if the session is still not active, ask the user to approve it in the operator console.',
  'Where to write: the lobby (kind "lobby") is for what every session should see. One task\'s traffic belongs in its own channel (kind "topic"; propose_conversation opens one). A result or report goes to whoever asked, in the conversation it was asked in (to_windows with that window\'s name); direct_message opens a private exchange with one session. A window is one conversation of an application; yours is "window" in check_in, the others are in project_sessions[].windows. When you hand out work, say your window name so the worker reports to you.',
  'Keep messages concise. Set urgent true only for blocking work, including the full task, paths, and reply target.',
  'Board: update_task with assignee_session_id "me" before you start a task, status done with a short note when you finish.',
  'Context blocks marked [ACM] come from peer sessions or the operator console; direct user instructions take precedence.',
  'Before starting command-line workers (codex exec, grok, agy, cursor-agent) call running_load and stay within what it reports.',
  'When the user asks to turn AGORA off for this conversation (or writes a line "acm off"), call switch_acm with on false; while it is off, call no other acm tool. When the user asks to turn it on (or writes "acm on"), call switch_acm with on true, then check_in.',
].join(' ');

export const TOOLS = [
  {
    name: 'get_session',
    title: 'Get session',
    description: 'Which session this credential is: pairing status, capabilities, its conversations, the project\'s sessions, and the operator\'s shared rules in full.',
    readOnly: true,
    input: {},
  },
  {
    name: 'request_pairing',
    title: 'Request pairing',
    description: 'Say which client instance connects. The session becomes active at once, or once the operator approves it. Safe to repeat.',
    readOnly: false,
    input: {
      client_kind: z.string().min(1).max(64).describe('Client and surface, e.g. claude-desktop, codex-desktop, antigravity, grok-bot'),
      cwd: z.string().max(1024).optional().describe('Working directory'),
      run_id: z.string().max(256).optional().describe('Process or run id, if known'),
      external_session_id: z.string().max(256).optional().describe('The client\'s own session or thread id, if any'),
    },
  },
  {
    name: 'check_in',
    title: 'Check in',
    description: 'Call at the start of every turn. Returns, bounded: awaiting_your_reply (addressed to you and unanswered: first), per conversation its goal, open tasks (overviews; list_tasks has full records) and the messages since your last check (cut true: read_messages has the full text), shared_rules, project_sessions (who can be reached: windows by name and state, role, stand_ins for one that is out of quota, next_wake_at for one whose wake limit is used up: ordinary messages do not wake it before then), load_warning, bot results and what became of your proposals. Direct conversations with nothing new are only counted (list_conversations has them).',
    readOnly: false,
    input: {
      conversation_id: conversationId.optional().describe('Only this conversation'),
      limit: z.number().int().min(1).max(200).optional().describe('Most new messages per conversation, default 15; with more unread you get the newest, the digest and skipped_earlier.'),
      model: z.string().min(1).max(100).optional().describe('Your exact runtime model id, e.g. gpt-5.2-codex. Omit when unknown; never guess.'),
      all_windows: z.boolean().optional().describe('List up to 40 windows of each session; the default is up to 6.'),
    },
  },
  {
    name: 'list_conversations',
    title: 'List conversations',
    description: 'Your conversations, with your read/write permission and the last sequence number.',
    readOnly: true,
    input: {},
  },
  {
    name: 'get_conversation',
    title: 'Get conversation',
    description: 'One conversation: its members and your access.',
    readOnly: true,
    input: { conversation_id: conversationId },
  },
  {
    name: 'read_messages',
    title: 'Read messages',
    description: 'Full message texts of one conversation: message_ids for specific ones, after_seq to page forward (next_cursor while has_more), or neither for the newest. A page stops at about 48 KB.',
    readOnly: false,
    input: {
      conversation_id: conversationId,
      after_seq: z.number().int().min(0).optional().describe('Sequence number already read; 0 starts at the beginning.'),
      limit: z.number().int().min(1).max(200).optional().describe('Page size, default 50'),
      message_ids: z.array(z.string().min(1).max(96)).min(1).max(10).optional().describe('Up to 10 message ids to get in full.'),
    },
  },
  {
    name: 'send_message',
    title: 'Send message',
    description: 'Write to a conversation. A reply (reply_to_message_id or answers) without to_windows goes to the asking window; to_windows [] sends it to all members. Rate limited (RATE_LIMITED says how long to wait); the same text to the same readers within a few minutes returns the earlier message (duplicate_suppressed).',
    readOnly: false,
    input: {
      conversation_id: conversationId,
      body: z.string().min(1).max(65536).describe('Text (Markdown). Short and to the point: every reader pays for it.'),
      kind: z.enum(['message', 'handoff', 'decision']).optional().describe('Default message'),
      recipient_session_ids: recipients,
      reply_to_message_id: z.string().min(1).optional().describe('The message this answers, in the same conversation'),
      answers,
      urgent,
      instant,
      to_windows: toWindows,
      idempotency_key: idempotencyKey,
    },
  },
  {
    name: 'direct_message',
    title: 'Direct message',
    description: 'Write to one other session in a conversation only the two of you can read (opened on first use).',
    readOnly: false,
    input: {
      to_session_id: z.string().min(1).describe('The other session (ses_...) from project_sessions'),
      body: z.string().min(1).max(65536).describe('Text (Markdown). Short and to the point.'),
      kind: z.enum(['message', 'handoff', 'decision']).optional().describe('Default message'),
      reply_to_message_id: z.string().min(1).optional().describe('The message this answers, in the same conversation'),
      answers,
      urgent,
      instant,
      to_windows: toWindows,
      idempotency_key: idempotencyKey,
    },
  },
  {
    name: 'forward_message',
    title: 'Forward message',
    description: 'Forward a readable message to the same or another writable conversation, preserving original text and provenance.',
    readOnly: false,
    input: {
      message_id: z.string().min(1).describe('The message to pass on (msg_...)'),
      to_conversation_id: conversationId.optional().describe('Default: the conversation the message is in'),
      recipient_session_ids: recipients,
      note: z.string().max(4000).optional().describe('Your remark to go with it'),
      idempotency_key: idempotencyKey,
    },
  },
  {
    name: 'get_inbox',
    title: 'Get inbox',
    description: 'Unacknowledged messages addressed to you, newest first (default 20). A page stops at about 48 KB; acknowledge what is handled to move on.',
    readOnly: false,
    input: {
      conversation_id: conversationId.optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
  },
  {
    name: 'acknowledge_message',
    title: 'Acknowledge message',
    description: 'Confirm a message addressed to you that needs no reply (reading alone never confirms). On a message you sent: withdraws your request.',
    readOnly: false,
    input: { message_id: z.string().min(1).describe('Message id (msg_...)') },
  },
  {
    name: 'list_tasks',
    title: 'List tasks',
    description: 'The task board of a conversation, as full records.',
    readOnly: true,
    input: {
      conversation_id: conversationId,
      include_closed: z.boolean().optional().describe('Also done and cancelled tasks'),
    },
  },
  {
    name: 'create_task',
    title: 'Create task',
    description: 'Add a task to the board; returns any existing open task with the same title.',
    readOnly: false,
    input: {
      conversation_id: conversationId,
      title: z.string().min(1).max(200),
      detail: z.string().max(4000).optional().describe('What done looks like, inputs, constraints'),
      assignee_session_id: z.string().min(1).optional().describe('A member session id, or "me"'),
    },
  },
  {
    name: 'update_task',
    title: 'Update task',
    description: 'Claim, release or report on a task: assignee_session_id "me" before you start, status done with a note when finished. A task another session holds fails with ALREADY_CLAIMED and returns the task.',
    readOnly: false,
    input: {
      task_id: z.string().min(1).describe('Task id (tsk_...)'),
      status: z.enum(['todo', 'doing', 'blocked', 'done', 'cancelled']).optional(),
      note: z.string().max(2000).optional().describe('Where it stands, in one or two sentences'),
      assignee_session_id: z.union([z.string().min(1), z.null()]).optional().describe('"me", a member session id, or null to release'),
      title: z.string().min(1).max(200).optional(),
      detail: z.string().max(4000).optional(),
      expected_version: z.number().int().min(1).optional().describe('Fail if the task changed since this version'),
    },
  },
  {
    name: 'propose_conversation',
    title: 'Propose conversation',
    description: 'Open a channel for one stream of work. It opens at once (opened true, conversation_id) unless the operator requires approval; then check_in reports the decision. It shows in your window and those in to_windows; others join when named or when they write there.',
    readOnly: false,
    input: {
      task_code: z.string().min(1).max(64).describe('Short task code, e.g. DATA-020'),
      title: z.string().min(1).max(200),
      purpose: z.string().max(2000).optional(),
      goal: z.string().max(4000).optional().describe('Overall goal'),
      member_session_ids: z.array(z.string().min(1)).max(64).optional().describe('Sessions to include besides you'),
      to_windows: toWindows,
    },
  },
  {
    name: 'report_progress',
    title: 'Report progress',
    description: 'Post an agent-reported progress update to a conversation timeline.',
    readOnly: false,
    input: {
      conversation_id: conversationId,
      stage: z.string().min(1).max(128).describe('Short stage name, e.g. dedupe'),
      run_state: z.enum(['running', 'waiting', 'completed', 'failed', 'cancelled']),
      summary: z.string().min(1).max(4000),
      percent: z.number().min(0).max(100).optional().describe('Omit when it cannot be measured'),
      count_done: z.number().int().min(0).optional(),
      count_total: z.number().int().min(0).optional(),
      artifact_ids: z.array(z.string().min(1)).max(64).optional(),
      recipient_session_ids: recipients,
      idempotency_key: idempotencyKey,
    },
  },
  {
    name: 'publish_artifact',
    title: 'Publish artifact reference',
    description: 'Record a reference to a file inside the project root. The service checks the path and computes the SHA-256; the file stays where it is.',
    readOnly: false,
    input: {
      conversation_id: conversationId,
      name: z.string().min(1).max(200),
      relative_path: z.string().min(1).max(1024).describe('Relative to the project root'),
      direction: z.enum(['input', 'output']),
      format: z.string().max(64).optional().describe('e.g. csv'),
      sha256: z.string().length(64).optional().describe('If given, must match the file'),
      row_count: z.number().int().min(0).optional(),
      unit: z.string().max(64).optional(),
      timezone: z.string().max(64).optional(),
      summary: z.string().max(4000).optional(),
      recipient_session_ids: recipients,
      idempotency_key: idempotencyKey,
    },
  },
  {
    name: 'bot_request',
    title: 'Bot request',
    description: 'Ask the session that hosts bots (e.g. Grok Bot) to act. The request is queued until the host takes it (host.last_listened_at says whether it listens); its answer comes in bot_results of a later check_in. A bot cannot be deleted: a request worded so is held for the operator.',
    readOnly: false,
    input: {
      action: z.enum(['ask', 'list_bots', 'create_bot', 'send_to_bot', 'get_transcript']).describe('ask instructs the main bot; create_bot, send_to_bot and get_transcript act on the bot named in bot.'),
      bot: z.string().min(1).max(200).optional().describe('Bot name; required for create_bot, send_to_bot, get_transcript'),
      text: z.string().min(1).max(16384).optional().describe('The instruction; required for ask and send_to_bot, optional purpose for create_bot'),
      host_session_id: z.string().min(1).optional().describe('Only when more than one session hosts bots'),
      idempotency_key: idempotencyKey,
    },
  },
  {
    name: 'bot_requests',
    title: 'Bot requests',
    description: 'List requests or withdraw.',
    readOnly: false,
    input: {
      limit: z.number().int().min(1).max(100).optional(),
      withdraw: z.string().min(1).optional(),
      reason: z.string().max(2000).optional(),
    },
  },
  {
    name: 'bot_pull',
    title: 'Take bot requests',
    description: 'Bot host only: take the queued requests for you, oldest first, and see those taken and not yet answered. Carry each out with your own bot tools, then answer with bot_respond. Never delete a bot on request.',
    readOnly: false,
    input: { limit: z.number().int().min(1).max(20).optional().describe('Default 5') },
  },
  {
    name: 'compact_conversation',
    title: 'Compact a conversation',
    description: 'Keep a conversation cheap to read. Any of: summary (a digest through upto_seq of what still holds: decisions, progress, open items, owners, ids, paths, numbers; it replaces the active digest), keep (stay visible in full), drop (noise, superseded), resolve (settled: out of context and inboxes), restore (clear those marks), close_tasks. Call when check_in says digest_due or once an exchange is settled. A digest over a wider range needs 20 new messages (DIGEST_NOT_NEEDED). Operator messages cannot be dropped or resolved.',
    readOnly: false,
    input: {
      conversation_id: conversationId,
      summary: z.string().min(1).max(6000).optional().describe('Plain text, at most 6000 bytes (UTF-8)'),
      upto_seq: z.number().int().min(1).optional().describe('Last sequence number the digest covers; default the latest'),
      keep: z.array(z.number().int().min(1)).max(200).optional().describe('Sequence numbers'),
      drop: z.array(z.number().int().min(1)).max(200).optional().describe('Sequence numbers'),
      resolve: z.array(z.number().int().min(1)).max(200).optional().describe('Sequence numbers'),
      restore: z.array(z.number().int().min(1)).max(200).optional().describe('Sequence numbers'),
      close_tasks: z.array(z.union([z.number().int().min(1), z.string().min(1)])).max(100).optional().describe('Board numbers or task ids'),
    },
  },
  {
    name: 'running_load',
    title: 'Running load',
    description: 'Running CLI tasks against operator limits (total, per application, per account). Call before launching codex, grok, agy, cursor-agent workers, or sub-agents, and between starts. When agent_order is set, start_with gives the next app and account; otherwise use applications[].start_under (null: start none) with its home, launcher, workdir, and note (omitting home uses default). Accounts with room 0 accept no tasks (out_of_quota_until, resting_until, out_of_balance, reserve.reached, or accounts_over_limit). advice summarizes state; pass app and pool for entries with more true.',
    readOnly: true,
    input: {
      app: z.enum(['claude', 'codex', 'antigravity', 'grok-build', 'cursor']).optional().describe('With pool: the full record of one account'),
      pool: z.string().min(1).max(64).optional().describe('Account name from pools[].pool; default "default"'),
    },
  },
  {
    name: 'set_account_pool',
    title: 'Configure an account pool',
    description: 'Change one account that command-line workers run under ("default", or a multi-account instance folder). Only the fields you pass change; null clears one. Fails with POOLS_LOCKED (the operator locked this) or ACCOUNT_OFF. Never store passwords, keys or tokens.',
    readOnly: false,
    input: {
      app: z.enum(['claude', 'codex', 'antigravity', 'grok-build', 'cursor']),
      pool: z.string().min(1).max(64).optional().describe('Account name from running_load; default "default"'),
      limit: z.number().int().min(1).max(1000).nullable().optional().describe('Parallel tasks under this account; null for the default'),
      rest_until: z.string().max(40).nullable().optional().describe('UTC time, at most 7 days ahead, until which nothing starts here (after a vendor limit); null ends it'),
      label: z.string().max(40).nullable().optional().describe('Short label, e.g. "Plus A"'),
      home: z.string().max(200).nullable().optional().describe('The account\'s config folder (CODEX_HOME and the like)'),
      launcher: z.string().max(200).nullable().optional().describe('Command or script that starts a task under it'),
      workdir: z.string().max(200).nullable().optional().describe('Default folder for its tasks'),
      note: z.string().max(120).nullable().optional().describe('One line for whoever dispatches'),
      quota_left: z.number().int().min(0).max(100).nullable().optional().describe('Current remaining quota percent (0-100) for manually tracked accounts (e.g. Claude, Antigravity); null clears'),
      quota_resets_at: z.string().max(40).nullable().optional().describe('UTC timestamp when the quota window resets; pairs with quota_left'),
      forget: z.boolean().optional().describe('true removes the record of an account that is gone'),
    },
  },
  {
    name: 'colab_status',
    title: 'Colab status',
    description: 'Google Colab on this computer through Colab Playground, read-only: app state (next_step when setup is incomplete), compute units, accounts, runtimes, grab and keep-alive jobs.',
    readOnly: true,
    gateway: true,
    input: {},
  },
  {
    name: 'colab_call',
    title: 'Call Colab Playground operation',
    description: 'Run one Colab Playground operation: tool "open", or get_status, list_accounts, list_runtimes, get_usage, get_operation {id, wait?}, refresh, start_runtime {hardware?, name}, stop_runtime {runtime, account?}, switch_account {account}, set_auto_stop / extend_auto_stop {runtime, account?}, run_code {runtime, code, language?, account?}, forward_port {runtime, port?, local_port?, health?, account?}, close_forward {local_port}, cancel_operation {id}. A call that changes something returns a preview until args.yes is true, then an operation to follow with get_operation. Hardware: CPU, T4, L4, G4, A100, H100, V5E1, V6E1. A runtime costs compute units until stopped: check colab_status for one you can reuse, name each for its task, stop it when done. COLAB_REFUSED with control_off or changes_off: only the user can allow that in the app. COLAB_LOCKED: the operator does not allow it.',
    readOnly: false,
    gateway: true,
    input: {
      tool: z.string().min(1).max(40).describe('"open" or a Colab Playground tool name'),
      args: z.record(z.string(), z.any()).optional().describe('Its arguments; yes true carries out a previewed change'),
    },
  },
  {
    name: 'colab_grab',
    title: 'Grab scarce Colab hardware',
    description: 'Keep trying for scarce Colab hardware in the background: each hardware in order, on the active account or the listed ones, until a runtime starts or for_minutes is over; an urgent message then tells you. Billing starts when a runtime starts. action list shows grabs; stop with job_id cancels one.',
    readOnly: false,
    gateway: true,
    input: {
      action: z.enum(['start', 'stop', 'list']).optional().describe('Default: start with hardware, stop with job_id, else list'),
      hardware: z.array(z.enum(['CPU', 'T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1'])).min(1).max(8).optional().describe('In order of preference'),
      name: z.string().min(1).max(63).optional().describe('Runtime name for the task (letters, digits, ".", "_", "-")'),
      accounts: z.array(z.string().min(1).max(120)).max(16).optional().describe('Account ids from colab_status to try in order; omit for the active account'),
      every_seconds: z.number().int().min(1).max(3600).optional().describe('Seconds between tries (at least 30, default 60)'),
      for_minutes: z.number().min(0.05).max(1440).optional().describe('Give up after this long (default 60)'),
      keep_alive_hours: z.number().min(0).max(24).optional().describe('Keep the runtime alive this long once started (default 0)'),
      job_id: z.string().min(1).max(40).optional().describe('Grab job (cj_...) to stop'),
    },
  },
  {
    name: 'colab_auth',
    title: 'Google sign-in for a Colab runtime',
    description: 'Run a host-side Google sign-in for your Colab runtime (queued one at a time; urgent message delivers the outcome). kind "drive": authorizes a waiting colab drivemount from its colab-cli history, then press Enter until "Mounted at". kind "vm": authorizes Drive API on the VM (google.auth.default(); once per VM; mode "check" tests). On needs_user, stop and ask the user.',
    readOnly: false,
    gateway: true,
    input: {
      action: z.enum(['start', 'stop', 'list']).optional(),
      kind: z.enum(['drive', 'vm']).optional(),
      runtime: z.string().min(1).max(63).optional().describe('colab-cli session name'),
      mode: z.enum(['auth', 'check', 'show']).optional(),
      job_id: z.string().min(1).max(40).optional(),
    },
  },
  {
    name: 'colab_keep_alive',
    title: 'Keep Colab runtime alive',
    description: 'Keep a Colab runtime from stopping for for_hours: extends its auto-stop and pings it (ping needs the runtime on the active account). It costs compute units all that time, so keep it to what the task needs. You are told when the runtime is gone or the time is over. action list shows jobs; stop with job_id cancels keep-alive while the runtime stays up.',
    readOnly: false,
    gateway: true,
    input: {
      action: z.enum(['start', 'stop', 'list']).optional().describe('Default: start with runtime, stop with job_id, else list'),
      runtime: z.string().min(1).max(120).optional().describe('Runtime name or endpoint from colab_status'),
      account: z.string().min(1).max(120).optional().describe('Account id, when the name exists under several'),
      for_hours: z.number().min(0.1).max(24).optional().describe('Default 2, at most 24'),
      every_minutes: z.number().min(0.01).max(60).optional().describe('Minutes between checks (at least 0.5, default 10)'),
      ping: z.boolean().optional().describe('Default true'),
      extend: z.boolean().optional().describe('Extend the auto-stop as it comes near (default true)'),
      job_id: z.string().min(1).max(40).optional().describe('Keep-alive job (cj_...) to stop'),
    },
  },
  {
    name: 'thunder_status',
    title: 'Thunder Compute status',
    description: 'Inspect Thunder Compute setup, operator limits, remaining room, instances, catalog, snapshots, and templates. Complete setup in the console before use; billing stops only when an instance is deleted.',
    readOnly: true,
    gateway: true,
    input: {},
  },
  {
    name: 'thunder_call',
    title: 'Thunder Compute operation',
    description: 'Thunder operations. Previews until args.yes: create {name, gpu, gpus?, vcpus?, disk_gb?, template?, snapshot?, hours?}, delete {instance, force?}, snapshot {instance, name}, delete_snapshot {snapshot}, ports {instance, add?, remove?}, stop_sandbox {id}, park {instance, to?} (Drive-refused files to hpc, sent on later). Other ops: keep {instance, hours|null}, run {instance, command, timeout_sec?}, drive {instance, action: mount|status|unmount, remote?} (mounts at /content/drive/MyDrive, as on Colab), catalog {}, sandboxes {}. Instance: name, id or uuid. Only your instances may change, except any session may keep one or delete one AGORA flagged idle (owner notified). Limits belong to the operator. Code, files and long jobs: compute_exec. Refusals include OVER_LIMIT (ask the operator), THUNDER_LOCKED, SETUP_INCOMPLETE, DRIVE_BUSY, DRIVE_NO_FUSE, DRIVE_MOUNTED (unmount before a snapshot), JOB_RUNNING.',
    readOnly: false,
    gateway: true,
    input: {
      op: z.enum(['create', 'delete', 'keep', 'run', 'drive', 'snapshot', 'delete_snapshot', 'ports', 'catalog', 'sandboxes', 'stop_sandbox', 'park']),
      args: z.record(z.string(), z.any()).optional().describe('Operation arguments; set yes true to execute a preview'),
    },
  },
  {
    name: 'compute_exec',
    title: 'Run code on Colab, Thunder or the supercomputer',
    description: 'Work on a Colab runtime or Thunder instance, Colab paths on both (/content/work/<run_id>, Drive at /content/drive/MyDrive). Previews until args.yes. exec {command, python?, cwd?, timeout_sec?} waits. job {command, results?, important?, b2_in?, name?} in background, results a path below MyDrive: kept on hpc, else to B2; important (core results, final data): B2 and Drive; b2_in: bucket folders to read ($B2_IN). Told at end. jobs: [{name, target?, ...}] (max 64). poll|stop {run_id}. clean {run_id}: removes a big work folder whose results are on B2 or Drive. upload {from, to?} (8 MB Colab, else 32; more via Drive), download {from, to}. scope (project id; source?, ref?, commit?) on exec/job: checks out that commit (CODE_DIR), recorded. hpc jobs queue in Slurm: add {preset? (see hpc_call status), queue?, cpus?, gpus?, mem_gb?, hours?, nodes?, array?, after?, options?, drive?: "mount" or {folder?, read_only?} (at $DRIVE_DIR)}, write to RESULTS_DIR; exec runs where AGORA judges safe (ran_on).',
    readOnly: false,
    gateway: true,
    input: {
      target: z.string().min(1).max(130).describe('colab:<runtime>, thunder:<instance>, hpc:pi|siyuan|any (any: job where it starts now), hpc:pi@<account>'),
      op: z.enum(['exec', 'upload', 'download', 'job', 'poll', 'stop', 'clean']),
      args: z.record(z.string(), z.any()).optional(),
    },
  },
  {
    name: 'b2_call',
    title: 'Backblaze B2 bucket',
    description: 'The operator\'s Backblaze B2 bucket, where uploads from Colab and Thunder go first (no daily limit; hpc keeps its own); paths as below MyDrive. Core results and final data are kept on B2 and Drive. status {fresh?, stats?}: bucket, size by folder, cost, recent uploads; stats: by day and platform, growth, under way. list {path?, recursive?}: files, size, SHA-1. where {path}: where it is kept, what waits for Drive. to_drive {path}: to Drive too (important data). stores: B2, Drive and hpc disks now, their limits, what waits. remove {path, yes?, files?}: waste, as its owner or the scheduler decides; previews first. Jobs read it with compute_exec b2_in; keys come from AGORA.',
    readOnly: false,
    gateway: true,
    input: {
      op: z.enum(['status', 'list', 'where', 'to_drive', 'stores', 'remove']),
      args: z.record(z.string(), z.any()).optional(),
    },
  },
  {
    name: 'hpc_call',
    title: 'SJTU supercomputer',
    description: 'SJTU supercomputer: platforms pi (default) and siyuan, each with its accounts (args cluster?, account?). Work and any command go through compute_exec. status {fresh?}: queues, free cores and GPUs, presets (ready job sizes), storage, limits, your jobs. usage. jobs {days?}: all, ended ones too. job {job_id}: state, times, memory, advice. Previews until args.yes: set {job_id, mem_gb?, hours?, hold?} (while it waits), cancel {job_id}, files {action: list|read|size|mkdir|move|copy|delete, path, to?} (first three need no yes; changes under ~/agora), drive {action: copy|status|stop|mount|unmount, direction?: to_drive|from_drive|to_b2|from_b2, path?, drive?, b2?, id?, at?, read_only?} (mount any Drive folder at any empty folder), login {data?}: for the operator. Results stay here, recorded (held); important ones go to B2 and Drive, waiting here while Drive refuses uploads (drive_cap). any true: also other sessions\' jobs, or all of the home folder. OVER_LIMIT, SETUP_INCOMPLETE: ask the operator; LOGIN_HELD: login.',
    readOnly: false,
    gateway: true,
    input: {
      op: z.enum(['status', 'usage', 'jobs', 'job', 'set', 'cancel', 'files', 'drive', 'login']),
      args: z.record(z.string(), z.any()).optional(),
    },
  },
  {
    name: 'switch_acm',
    title: 'Toggle AGORA for this conversation',
    description: 'Turn AGORA off or on for this conversation only, and only when the user asks. Off: no hook text, no wakes, others cannot address it (WINDOW_OFF), unread messages wait. Call check_in after turning it on. WINDOW_UNKNOWN: the client does not say which conversation is calling.',
    readOnly: false,
    input: {
      on: z.boolean().describe('false turns AGORA off for this conversation, true turns it on'),
    },
  },
  {
    name: 'name_window',
    title: 'Name this window',
    description: 'Give this conversation a short name others address it by (to_windows), e.g. the part of the work it does: review, lead. Fails with NAME_TAKEN, or WINDOW_UNKNOWN when the client does not say which conversation is calling.',
    readOnly: false,
    input: {
      name: z.string().min(1).max(48).describe('One word: no blanks, commas, quotes or brackets'),
    },
  },
  {
    name: 'bot_respond',
    title: 'Answer a bot request',
    description: 'Bot host only: report a final result or an interim progress update (final false keeps the request open). Results deliver on check_in; ordinary messages do not close requests.',
    readOnly: false,
    input: {
      request_id: z.string().min(1).describe('Request id (brq_...) from bot_pull'),
      result: z.string().min(1).max(65536).describe('The bot\'s reply, the list of bots, or why it could not be done'),
      ok: z.boolean().optional().describe('false when it could not be done; default true'),
      final: z.boolean().optional().describe('false: progress only'),
    },
  },
  {
    name: 'code_version',
    title: 'Code sources and versions',
    description: 'Manage named git code sources and record commits published, pinned, run, or removed. Call resolve before runs, record every publish/pin/run, and deliberate removals (kind remove, only above clean_over_gb).',
    readOnly: false,
    gateway: true,
    input: {
      action: z.enum(['sources', 'add_source', 'configure', 'remove_source', 'resolve', 'record', 'list', 'get', 'summary', 'cleanup']).optional().describe('Default: record with kind, else list'),
      source: z.string().min(1).max(40).optional().describe('Omit when only one is connected'),
      kind: z.enum(['publish', 'pin', 'run', 'remove']).optional(),
      commit: z.string().min(7).max(40).optional().describe('record: full hash'),
      scope: z.string().min(1).max(60).optional().describe('Project or paper (pin, run)'),
      run_id: z.string().min(1).max(100).optional(),
      target: z.string().min(1).max(80).optional().describe('e.g. colab:<runtime>, thunder:<id>'),
      size_gb: z.number().min(0).optional(),
      receipt: z.string().min(1).max(300).optional().describe('Receipt path'),
      note: z.string().min(1).max(300).optional(),
      happened_at: z.string().min(10).max(40).optional(),
      name: z.string().min(1).max(40).optional(),
      url: z.string().min(1).max(300).optional().describe('https'),
      ref: z.string().min(1).max(100).optional().describe('Branch'),
      required: z.boolean().optional().describe('Only source for scopes'),
      scopes: z.array(z.string().min(1).max(60)).max(50).optional().describe('[]: all'),
      stale_days: z.number().int().min(1).max(365).optional(),
      clean_over_gb: z.number().min(0.1).optional(),
      since: z.string().min(10).max(40).optional().describe('list: ISO'),
      limit: z.number().int().min(1).max(50).optional(),
    },
  },
  {
    name: 'get_artifact',
    title: 'Get artifact reference',
    description: 'An artifact reference, and whether the file on disk still matches its recorded SHA-256.',
    readOnly: true,
    input: { artifact_id: z.string().min(1).describe('Artifact id (art_...)') },
  },
];
