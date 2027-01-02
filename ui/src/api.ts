// Typed client for the operator API (/api/v1) and its committed-event stream.

export interface Project {
  project_id: string;
  name: string;
  root_path: string | null;
  created_at: string;
}

export interface Agent {
  agent_id: string;
  provider: string;
  client_kind: string;
  display_name: string;
  created_at: string;
}

export type SessionStatus = 'pending' | 'requested' | 'active' | 'revoked' | 'expired';

export interface Session {
  session_id: string;
  agent_id: string;
  project_id: string;
  label: string;
  status: SessionStatus;
  binding_version: number;
  pairing_expires_at: string;
  claimed_client_kind: string | null;
  claimed_cwd: string | null;
  claimed_run_id: string | null;
  external_session_id: string | null;
  created_at: string;
  requested_at: string | null;
  approved_at: string | null;
  revoked_at: string | null;
  last_seen_at: string | null;
  /** Takes part in the default interconnection (lobby and direct conversations). */
  linked: boolean;
  /** Not subject to the flood limits. */
  rate_exempt: boolean;
  /** What it is asked stays open until it sends the result; "received" does not settle it. */
  result_required?: boolean;
  /** When it last asked for bot requests; null when it never listened. */
  host_seen_at: string | null;
  /** How many tools its bridge offered when it last started; null when it has not said. */
  bridge_tools: number | null;
  /** It registered itself, which only a bridge does. */
  self_enrolled: boolean;
  /** Version of the tool contract its bridge offered when it last started; null when it has not said. */
  bridge_contract: number | null;
  /** Whether its bridge takes the tool list from the service: such a bridge follows updates without a restart. */
  bridge_relay: boolean;
  /** An urgent message may interrupt this session: continue its turn, or wake it while idle. */
  urgent_dispatch: boolean;
  /** Present only in the response that creates the pairing. */
  token?: string;
}

export interface Member {
  session_id: string;
  role: string;
  can_read: boolean;
  can_write: boolean;
  agent_id: string;
  label: string;
  session_status: SessionStatus;
  provider: string;
  display_name: string;
}

export interface Conversation {
  conversation_id: string;
  project_id: string;
  task_code: string;
  title: string;
  purpose: string | null;
  /** archived: put away by the operator; sessions do not see it and nobody can write to it. */
  status: 'open' | 'archived';
  config_version: number;
  last_seq: number;
  created_at: string;
  /** How many messages it holds, when the last one was written, and how many tasks are not finished. */
  message_count: number;
  last_message_at: string | null;
  open_tasks: number;
  goal: string | null;
  goal_updated_at: string | null;
  /** topic: opened by the operator. lobby: every linked session. direct: two sessions. */
  kind: 'topic' | 'lobby' | 'direct';
  /** What a reader that is behind gets in place of the history. */
  digest: { text: string; upto_seq: number; written_at: string; by: string } | null;
  /** Set when a digest is due: how many messages it is behind, and which windows were asked for it. */
  digest_owed?: { behind: number; asked: string[] } | null;
  /** How many messages compacting kept in front of readers, or took out of what is read into a context. */
  context_counts: { kept: number; dropped: number; resolved: number };
  members: Member[];
  /** Direct conversations only: sessions of the pair that are currently out, and why. */
  former_members?: { session_id: string; label: string; display_name: string; removed_reason: 'operator' | 'unlinked' }[];
}

/** One act of compacting, from the event log. */
export interface Compaction {
  at: string;
  by: string;
  upto_seq: number;
  digest_bytes: number;
  kept: number;
  dropped: number;
  resolved: number;
  restored: number;
}

/** Counts for the overview; never any text of a conversation. */
export interface Stats {
  days: number;
  from: string;
  to: string;
  bucket: 'hour' | 'day';
  messages: number;
  urgent: number;
  active_windows: number;
  series: { at: string; messages: number; urgent: number }[];
  senders: { name: string; label: string | null; provider: string | null; messages: number }[];
  windows: { name: string; app: string; messages: number }[];
  /** `members`: who talks there (display names), which tells direct conversations apart. */
  conversations: { conversation_id: string; kind: Conversation['kind']; title: string; task_code: string; messages: number; members: string }[];
  deliveries: Record<'ok' | 'failed' | 'skipped' | 'running', number>;
  delivery_routes: Record<string, Record<'ok' | 'failed' | 'skipped' | 'running', number>>;
  tasks: Record<TaskStatus, number>;
}

/** One digest a conversation was given; `current` is the one readers get. */
export interface DigestEntry {
  digest_id: number;
  text: string;
  upto_seq: number;
  written_at: string;
  by: string;
  current: boolean;
}

export interface CompactBody {
  summary?: string;
  upto_seq?: number;
  keep?: number[];
  drop?: number[];
  resolve?: number[];
  restore?: number[];
}

export type ReceiptStatus = 'available' | 'read' | 'acknowledged';

/** Old messages to the archive file, quiet conversations put away (see src/core/tidy.hpp). */
export interface TidyState {
  /** After how many days; 0 is never. */
  days: number;
  every_hours: number;
  archive_dir: string;
  last: { at: string; archived_messages: number; put_away: number; pruned_records: number } | null;
}

export interface Receipt {
  session_id: string;
  status: ReceiptStatus;
  read_at: string | null;
  acknowledged_at: string | null;
  /** Not read yet, but a hook put it in front of the session's model at this time. */
  shown_at?: string;
}

export type MessageKind = 'message' | 'handoff' | 'decision' | 'progress' | 'artifact' | 'system';

export interface Message {
  message_id: string;
  conversation_id: string;
  sequence: number;
  kind: MessageKind;
  body: string;
  payload: Record<string, unknown> | null;
  reply_to_message_id: string | null;
  directed: boolean;
  /** Marked urgent by its sender: it interrupts its readers instead of waiting for their next turn. */
  urgent: boolean;
  /** A kind that has to be acted on at once: a reader that is woken from outside is woken for it outside its wake limit. */
  instant?: 'data_request' | 'colab_auth' | null;
  /** Compacting kept it in front of readers, or took it out of what is read into a context. */
  context: 'kept' | 'dropped' | 'resolved' | null;
  /** The window that wrote it, when known, and the windows it is meant for (empty: all of them). */
  from_window: { window_id: string; name: string } | null;
  to_windows: { window_id: string; name: string }[];
  forwarded_from: string | null;
  created_at: string;
  sender: {
    /** service: a notice this service wrote by itself (a job ended, a runtime was got). */
    kind: 'agent' | 'operator' | 'service' | 'system';
    session_id: string | null;
    agent_id: string | null;
    label: string | null;
    provider: string | null;
    display_name: string | null;
    /** The model that wrote it, as far as it was known when it was written. */
    model: string | null;
  };
  recipients: Receipt[];
}

/** What one sender wrote, newest first, across conversations. */
export interface SenderHistory {
  messages: (Message & { conversation: { kind: Conversation['kind']; title: string; task_code: string; status: Conversation['status'] } })[];
  has_more: boolean;
  next_before: number | null;
  total: number;
}

export interface MessagePage {
  messages: Message[];
  next_cursor: number;
  has_more: boolean;
  last_seq: number;
}

export type TaskStatus = 'todo' | 'doing' | 'blocked' | 'done' | 'cancelled';

export interface Task {
  task_id: string;
  conversation_id: string;
  number: number;
  title: string;
  detail: string | null;
  status: TaskStatus;
  assignee: { session_id: string; label: string; display_name: string } | null;
  created_by: string | null;
  updated_by: string | null;
  note: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface Proposal {
  proposal_id: string;
  project_id: string;
  proposer_session_id: string;
  task_code: string;
  title: string;
  purpose: string | null;
  goal: string | null;
  member_session_ids: string[];
  status: 'pending' | 'approved' | 'rejected';
  conversation_id: string | null;
  created_at: string;
  decided_at: string | null;
  proposer: { label: string; display_name: string; provider: string };
}

export type BotRequestStatus = 'held' | 'queued' | 'taken' | 'done' | 'failed' | 'rejected' | 'withdrawn';

/** Something one session asked of the session that hosts bots. */
export interface BotRequest {
  request_id: string;
  action: 'ask' | 'list_bots' | 'create_bot' | 'send_to_bot' | 'get_transcript';
  bot: string | null;
  text: string | null;
  /** What is over comes with the beginning of its texts only; botRequest has them whole. */
  cut?: boolean;
  status: BotRequestStatus;
  hold_reason: string | null;
  result: string | null;
  created_at: string;
  taken_at: string | null;
  finished_at: string | null;
  requester: { session_id: string; label: string; display_name: string };
  host: { session_id: string; label: string; display_name: string; last_listened_at: string | null };
}

/** Where a session is signalled that work waits for it. The key is write-only. */
export interface WakeHook {
  session_id: string;
  url: string;
  enabled: boolean;
  has_key: boolean;
  last_attempt_at: string | null;
  last_status: 'sending' | 'ok' | 'failed' | null;
  last_detail: string | null;
  last_ok_at: string | null;
  test_requested: boolean;
  attempts: number;
  /** The signal also carries the waiting instructions themselves. */
  include_text: boolean;
  /** The budget: work signals in any hour and in any day; 0 is no limit. */
  max_per_hour: number;
  max_per_day: number;
  sent_last_hour: number;
  sent_last_day: number;
  /** Signals for urgent messages, which are outside the budget. */
  urgent_last_day: number;
  /** With the budget used up: when the next signal fits. */
  held_until: string | null;
}

/** What a desktop client's own hooks reported: that they run, and what they put into its conversation. */
export interface DeliveryRecord {
  at: string;
  route: 'start' | 'prompt' | 'stop' | 'watch' | 'command';
  status: 'running' | 'ok' | 'failed';
  messages: number;
  urgent: number;
  detail: string | null;
}

/** One conversation of an application: what others address and wake. */
export interface WindowInfo {
  window_id: string;
  name: string;
  state: 'idle' | 'busy' | 'watching';
  last_active_at: string;
  cwd: string | null;
  is_you: boolean;
  /** Which model is at work there, when it is known. */
  model?: string | null;
  /** What its client shows as the title of the conversation, when known. */
  title: string | null;
  /** Known from its client's own record only; woken when a message names it. */
  imported: boolean;
  /** The account it runs under, when that is not its application's usual one. */
  account?: string;
  /** Set when the conversation switched the service off for itself: it takes no messages and is not woken. */
  acm?: 'off';
  off_since?: string;
}

export interface ClientHook {
  session_id: string;
  /** The conversations of this application that were used in the last day. */
  windows: WindowInfo[];
  /** Whether any of them ran a hook; tool calls alone also make a window known. */
  hooked: boolean;
  client: string;
  /** The last point of the conversation the client reported. */
  event: 'start' | 'prompt' | 'stop';
  seen_at: string;
  knows_conversation: boolean;
  cwd: string | null;
  runs: number;
  /** When a background watcher of this session last asked; null when none ever ran. */
  watch_seen_at: string | null;
  last_delivery: DeliveryRecord | null;
  last_urgent: DeliveryRecord | null;
}

/** Remote access to this console through an ngrok tunnel. The authtoken is write-only. */
export interface RemoteAccess {
  enabled: boolean;
  has_authtoken: boolean;
  /** The name the tunnel asks for when no domain is given: this installation's own. */
  default_domain: string;
  /** Online at the address ngrok assigned, because the account may not use the name asked for. */
  domain_fallback: boolean;
  domain: string | null;
  state: 'stopped' | 'starting' | 'online' | 'error';
  public_url: string | null;
  detail: string | null;
  /** The optional ngrok component: installed on request, into the data directory. */
  component: 'missing' | 'installing' | 'installed' | 'failed';
  component_detail: string | null;
}

export interface ServiceInfo {
  mcp_url?: string;
  stdio_entry?: string;
  /** The bridge entry followed by this instance's data directory and ports. */
  stdio_args?: string[];
  node_path?: string;
  version?: string;
}

/** What one agent is usually used for, and which agents take that work when it is out of quota. */
export interface RoleEntry {
  agent_id: string;
  display_name: string;
  provider: string;
  role: string;
  /** Agent ids, in the order they are asked. */
  substitutes: string[];
  default_role: string;
  default_substitutes: string[];
  customized: boolean;
}

/** A window as the running view names it: the conversation a process is, or the one that started it. */
export interface RunningWindow {
  window_id: string;
  name: string;
  state: 'idle' | 'busy' | 'watching';
  display_name: string;
  provider: string;
}

/** A command line at work on the machine the service runs on. */
export interface RunningProcess {
  pid: number;
  /** claude, codex, antigravity or grok-build. */
  app: string;
  /** job: one task without a window; terminal: somebody types into it; session: a conversation of a desktop app. */
  role: 'job' | 'terminal' | 'session';
  program: string;
  model: string | null;
  cwd: string | null;
  started_at: string | null;
  readable: boolean;
  /** The account it runs under: null for the application's default one, else an instance of a multi-account tool. */
  pool: string | null;
  window: RunningWindow | null;
  /** Judged from the outside, by whether it and what it started moved between two looks. */
  activity: { state: 'working' | 'new' | 'waiting' | 'quiet' | 'stalled'; quiet_seconds: number; watched_seconds: number; cpu_seconds: number; processes: number };
  opener: { type: 'window' | 'process' | 'agora' | 'app' | 'terminal' | 'desktop' | 'unknown'; app?: string; name?: string; pid?: number; window?: RunningWindow | null };
}

/** How one connected application stands. */
export interface RunningSession {
  session_id: string;
  label: string;
  agent_id: string;
  display_name: string;
  provider: string;
  last_seen_at: string | null;
  linked: boolean;
  /** Set when every account its conversations run under is out of quota; `account` names the first ("default" is the usual one). */
  out_of_quota: { until: string; detail?: string; account?: string } | null;
  /** The accounts that are out, also when others of the same application go on. */
  accounts_out_of_quota?: { account: string; until: string }[];
  recent_failure: { route: string; detail: string; at: string; count: number } | null;
  windows: { total: number; busy: number; watching: number; idle: number };
}

/** Command-line tasks against what the operator allows; what a dispatching session is given as well. */
export interface RunningLoad {
  tasks: { running: number; limit: number | null; room: number | null };
  /** The operator's order of applications to hand work to, and where the next task goes by it; absent when no order is set. */
  agent_order?: string[];
  start_with?: { app: string; pool: string } | null;
  per_account_limit: number | null;
  over_limit: boolean;
  /** Single accounts that run more than they may. */
  accounts_over_limit?: { app: string; pool: string; tasks: number; limit: number }[];
  /** What is kept of every account's quota (percent of a quota window, amount of a prepaid balance); null when nothing is. */
  quota_reserve?: { percent: number | null; amount: number | null } | null;
  /** Whether sessions may tune and describe single accounts, and whether any has a limit of its own or rests. */
  accounts_adjustable: boolean;
  accounts_adjusted: boolean;
  applications: { app: string; tasks: number; conversations: number; terminals: number; possibly_stalled: number; out_of_quota_until: string | null; accounts_out_of_quota?: number; pools: RunningPool[]; start_under?: string | null; start_order?: string[]; tool_accounts?: ToolAccount[]; main_account?: string | null }[];
  started_by: { window: string; tasks: number }[];
  advice: string;
  /** Where the names and quotas of single accounts come from (a multi-account tool on this computer); null when none is linked. */
  link?: { source: string; read_at: string; accounts: number; fresh: boolean; problem: string | null } | null;
  /** Google Colab on this computer, as the Colab Playground app says; absent where the app is not installed or nothing recent is known. */
  colab?: ColabState;
}

/** A Colab runtime as the service tells it. */
export interface ColabRuntime {
  name: string;
  endpoint: string;
  account: string;
  on_active_account: boolean;
  hardware: string;
  high_mem?: boolean;
  region: string | null;
  started_at: string | null;
  auto_stop_at: string | null;
  /** Started by the app (which watches its limits) rather than elsewhere. */
  managed: boolean;
  per_hour: number | null;
  /** Units it has used so far, where the app can tell. */
  spent?: number | null;
  gpu?: string;
  forwards: number;
  stopping?: boolean;
}

/** Standing work of the service on Colab: asking for hardware until it is got, or keeping a runtime alive. */
/** How each account came out of a fresh reading of the multi-account tool. */
export type ColabWay = 'both' | 'official' | 'playground';
export interface ColabOfficial {
  via: ColabWay;
  /** The Google Cloud project whose Colab API is asked. */
  project: string | null;
  /** Whether the Colab CLI it signs in with is on this computer. */
  possible: boolean;
  ready: boolean;
  checked?: { ok: boolean; at: string; hardware?: string[]; code?: string };
}
export interface OldInstance { pool: string; account: string | null; home: string; signed_out: boolean; into: string; in_use: boolean; bytes: number; session_bytes: number; sessions: number }
export interface OldInstanceCleared { pool: string; ok: boolean; sessions?: number; into?: string; code?: string; error?: string }

export interface AccountsChecked {
  checked: { app: string; account: string; ok: boolean; problem?: 'failed' | 'stale' | 'old'; refreshed?: boolean; untested?: boolean }[];
  folders: number;
  problem?: string;
}

export interface ColabJob {
  id: string;
  kind: 'grab' | 'keep_alive' | 'auth';
  state: 'waiting' | 'trying' | 'got' | 'gave_up' | 'failed' | 'stopped' | 'done' | 'ended' | 'needs_user';
  // Sign-ins (kind auth): which one, and for "vm" whether it only checks or previews.
  what?: 'drive' | 'vm';
  mode?: 'check' | 'show';
  hardware?: string[];
  name?: string;
  runtime?: string;
  by: string | null;
  started_at: string;
  until: string;
  every_seconds: number;
  attempts: number;
  last?: { at: string; code: string; note?: string };
  got?: { hardware: string; account: string; name: string; auto_stop_at: string | null };
  ended_at?: string;
}

export interface ColabAccount {
  id: string;
  /** The account's name, shortened. */
  account: string;
  active: boolean;
  balance: number | null;
  per_hour: number | null;
  hours_left?: number | null;
  runtimes: number | null;
  /** What went over the time the app has readings of. */
  spent?: { units: number | null; hours: number | null };
  /** A few of the app's readings of the balance, oldest first: [unix seconds, units]. */
  trend?: [number, number][];
  stale?: boolean;
}

/** One project or paper in a code source: the commit it is pinned to, and its runs. */
export interface CodeScopeRow {
  scope: string;
  pinned?: string;
  pinned_at?: string;
  behind_head?: number;
  runs: number;
  last_run?: { commit: string; run_id?: string; at: string };
  last_run_not_on_pin?: boolean;
}

/** A connected repository and what the ledger holds for it. */
/** The shared GitHub token as the console sees it: its state, never the token. */
export interface GithubTokenState {
  state: 'missing' | 'unchecked' | 'ok' | 'invalid' | 'unreachable';
  saved_at?: string | null;
  checked_at?: string;
  /** The account, shortened (abc...). */
  account?: string;
  kind?: 'fine-grained' | 'classic' | 'other';
  /** A classic token's scopes, as GitHub reports them. */
  scopes?: string[];
  expires_at?: string;
  expiring?: boolean;
  /** Which connected github.com sources it can read. */
  repos?: { source: string; readable: boolean; private?: boolean; writable?: boolean }[];
  detail?: string;
}

export interface CodeSourceSummary {
  source: string;
  url: string;
  ref: string;
  head?: { commit: string; committed_at?: string; subject?: string };
  unreachable?: string;
  last_publish?: { commit: string; at: string; by: string };
  records: number;
  scopes: CodeScopeRow[];
  /** Projects the rule below covers (empty: all). */
  required_scopes?: string[];
  /** Compute code for these projects (all when empty) comes from this source only. */
  required?: boolean;
  stale_days: number;
  /** Machines delete only what is at least this large (GB). */
  clean_over_gb: number;
  note?: string;
  /** The latest changes to the source itself, newest first. */
  changes: { at: string; by: string; note: string }[];
}

/** What has gathered in a source, for the record: branches (all kept), idle ones, unused pins, recorded removals. */
export interface CodeCleanup {
  source: string;
  ref: string;
  stale_days: number;
  branches: number;
  merged_total: number;
  idle_total: number;
  idle: { name: string; last_commit_at: string }[];
  unused_pins: { scope: string; pinned: string; pinned_at: string; last_run_at?: string }[];
  clean_over_gb: number;
  /** Recorded commits kept readable in the mirror even if their branch goes. */
  commits_kept: number;
  removals: number;
  removed_gb: number;
}

/** The SJTU supercomputer as the gateway shows it (GET /connectors/hpc). A place is one account on one cluster, "pi@name". */
export interface HpcLimits { max_jobs: number | null; max_cpus: number | null; max_gpus: number | null; max_hours: number | null; month_core_hours: number | null; month_gpu_hours: number | null; month_yuan: number | null }
export interface HpcUsed { jobs: number; running: number; pending: number; cpus: number; gpus: number; yuan_per_hour: number; unpriced: boolean }
export interface HpcUsage { core_hours: number; gpu_hours: number; yuan: number; unpriced: string[] }
export interface HpcQuota { used_gb: number; limit_gb: number | null; files: number; max_files: number | null; at: string | null }
export interface HpcPlace {
  place: string;
  id: string;
  label: string;
  via: 'password' | 'tabby' | 'certificate';
  login: { state: string; at: string | null; detail: string | null };
  /** Which logins are open in Tabby; null for an account with a certificate. */
  tabby: { login: boolean; data: boolean } | null;
  read_at: string | null;
  home: string | null;
  storage_gb: number | null;
  drive_reach: string | null;
  /** A connection stands, so that a look costs no login. */
  connected: boolean;
  /** Being read at this moment. */
  reading: boolean;
  quota: { group?: HpcQuota; user?: HpcQuota; cold?: HpcQuota } | null;
  /** The account in Slurm's books. `arrears`: the platform took its compute nodes away. */
  assoc: { account: string; qos: string[]; max_jobs: number | null; max_submit: number | null; max_gpus: number | null; arrears: boolean; fair_share?: number } | null;
  /** When quota and account were last read: less often than the queues. */
  details_at: string | null;
  used: HpcUsed;
  month: HpcUsage;
  balance: { entered_yuan: number; entered_at: string; /** Read from the account page, or entered. */ from: 'page' | 'entered'; /** Jobs that ended before this are in entered_yuan; since_yuan is what came after. */ settled_until?: string | null; since_yuan?: number; estimate_yuan: number; hours_left: number | null; unpriced: string[] } | null;
  mount: { at: string; since: string } | null;
  drive_check: HpcDriveCheck | null;
  /** Drive folders mounted on the data node, put back when they are gone. */
  node_mounts: { at: string; drive: string; read_only: boolean; since: string }[];
}
/** Whether Drive can be mounted there, tried out. `step`: where it failed. */
export interface HpcDriveCheck { at: string; way: string; works: boolean; step?: 'way' | 'fuse' | 'mount'; node?: string; detail?: string; entries?: number; mounted?: boolean; /** `text`: the platform's proxy refuses most uploads of other files. */ uploads?: 'all' | 'text' | 'unknown' }
/** The platform's account page, read with the operator's own sign-in. */
export interface HpcPortal {
  url: string; state: 'none' | 'signing_in' | 'ok' | 'signed_out'; reading: boolean; at: string | null; problem: string | null;
  /** The account it signs in with by itself. `held`: turned down, so not tried again. */
  auto: { user: string; held: boolean; said: string | null } | null;
  /** The sign-in waits for the operator to allow it in the app of the university. */
  allow: boolean;
  read: { at: string; account: string; balance: number; status: string | null; storage_gb?: number; prices: Record<string, { yuan: number; per: 'core' | 'gpu' }>; storage: Record<string, number> } | null;
}
export interface HpcQueue { queue: string; cores: number; per_core_gb: number | null; gpus: number; gpu: string | null; max_hours: number; nodes: number | null; idle_cpus: number | null; total_cpus: number | null; idle_gpus: number | null; total_gpus: number | null; up: boolean | null; price: number | null; /** By the operator; else it is the account page's. */ price_entered: boolean; /** Nodes by what they do. */ states: { idle?: number; mixed?: number; full?: number; out?: number } | null; /** Jobs waiting, everybody's. */ waiting: number | null; test_only: boolean; arm: boolean }
export interface HpcJob { key: string; cluster: string; job_id: string; queue: string; state: string; name: string; cpus: number; gpus: number; nodes: number; mem_gb: number | null; mem_used_gb: number | null; hours: number | null; submitted_at: string | null; starts_at: string | null; reason: string | null; yuan_per_hour: number | null; by: string | null; window: string | null; run_id: string | null }
export interface HpcJobDetail {
  job: string; state: string; used?: { mem_gb?: number; cpu_percent?: number }; run_dir?: string; parts?: { asked: number; failed: number; completed: number };
  node_list?: string; qos?: string; submitted_at?: string; started_at?: string; ended_at?: string; ends_by?: string; waiting_for?: string; expected_start?: string; ran_hours?: number;
  cards?: { percent?: number; used_gb: number; of_gb: number }[]; log_tail?: string;
}
/** A ready-made job size; `problem` when its queue no longer takes it. */
export interface HpcPreset { name: string; own: boolean; builtin: boolean; problem?: string; queue?: string; nodes?: number; cpus?: number; gpus?: number; gpu?: string | null; mem_gb?: number; hours?: number }
/** The answer to a job handed in from the console: first a preview, with `yes` the job. */
export interface HpcSubmitted {
  preview?: { plan: { queue: string; nodes: number; cpus: number; gpus: number; mem_gb: number; hours: number }; at_most: { core_hours?: number; gpu_hours?: number; yuan: number | null }; slurm_would_start_at?: string; slurm_refuses?: string; /** The same work elsewhere, the strongest first. */ choices?: { target: string; queue: string; size: string; starts_at: string }[] };
  job_id?: string;
}
export interface HpcCopy { id: string; cluster: string; direction: 'to_drive' | 'from_drive'; there: string; drive: string; state: string; by?: string; /** What it passed, when not straight from the cluster: this computer, or the operator's server. */ through?: string; progress?: string; error?: string }
export interface HpcFiles { path: string; home: string; items: { name: string; kind: 'dir' | 'file' | 'link'; bytes?: number; changed_at: string }[]; total: number }
/** Backblaze B2, the store uploads go to first: GET /connectors/b2. Only `state` and `rule` while it is not set up. The key itself never comes back. */
export interface B2Folder { name: string; count: number; bytes: number; error?: string }
export interface B2Upload { at: string; source?: string; path?: string; bytes?: number; files?: number; by?: string; state?: string; through?: string; error?: string }
/** A short-lived key AGORA lent to a machine; `id` is masked. */
export interface B2LentKey { id: string; name: string; purpose: string; by: string; made_at: string; expires_at: string; prefix?: string }
export interface B2Lifecycle { prefix: string; hide_after_days: number | null; delete_hidden_after_days: number | null }
/** One account's disk on the supercomputer. */
export interface StorageAccount {
  place: string; cluster: string; title: string; label: string; home: string | null;
  used_gb: number | null; limit_gb: number | null; files: number | null; max_files: number | null;
  /** Whose quota that is; null: none read. */
  scope: 'account' | 'user' | null;
  read_at: string | null; login: string;
  /** Results that are there and nowhere else. */
  kept: { count: number; bytes: number };
  waiting: { count: number; bytes: number };
  /** How fast it reaches the upload server, as last measured. */
  relay_mb_per_sec: number | null;
  /** How copies between this account and B2 go: straight from the data node, or through the operator's server; null: not asked yet. */
  b2_way: 'direct' | 'server' | null;
}
export interface StorageHeld { id: string; kind?: string; state: string; at?: string; for_drive?: string; files?: number; bytes?: number; since?: string; source?: string; note?: string }
/** A copy to or from Drive (`drive`), or between the supercomputer and the bucket (`b2`, with `check` once it is there). */
export interface StorageCopy { id: string; from: string; direction: 'to_drive' | 'from_drive' | 'to_b2' | 'from_b2' | string; there?: string; drive?: string; b2?: string; check?: string; state: string; started_at?: string; ended_at?: string; retry_at?: string; progress?: string; error?: string; by?: string; through?: string }
export type PlaceRuleMode = 'off' | 'record' | 'warn' | 'deny';
/** One folder of the register, here or in the cloud. */
export interface PlaceRow {
  place: string; path: string; store: string; kind: string; state: string; version: number; project: string | null; purpose: string | null;
  owner: string | null; owner_seen_at: string | null; created_at: string; expires_at: string | null; gb: number | null; files: number | null; from_before: boolean;
  ask?: { plan_id: string; by: string; at: string; why: string[]; page?: string };
}
export interface PlaceOne extends PlaceRow {
  log: { at: string; by: string; action: string; detail: { reason?: string; note?: string; plan?: string } | null }[];
  superseded_by: string | null; parent: string | null;
}
/** What one folder holds, who wrote in it, and what guards it. */
export interface PlaceDetail {
  parts: { name: string; gb: number; files: number; more: boolean }[];
  writers: { id: string; client: string; window: string | null; session: string | null; subs: number; writes: number; makes: number; removes: number; moves: number; runs: number; last: string }[];
  children: PlaceRow[]; inside: number; protected: { level: string; note: string | null } | null; keep: string[]; backup_of: string | null;
}
/** A folder somebody wrote in. `is`: own, other (another window's), before, project, outside, temp, home, cloud. */
export interface PlaceFolder {
  path: string; place: string | null; project: string | null; owner?: string | null; is: string; via: string[]; running: number;
  writes: number; makes: number; removes: number; moves: number; runs: number; minutes: number; first: string; last: string;
}
export interface PlaceWriter {
  id: string; client: string; window: string | null; session: string | null; subs: number; places: number; outside: number; others: number; folders: PlaceFolder[]; more: number;
  /** Calls by "YYYY-MM-DD HH" of this computer's clock. */
  series: Record<string, number>; writes: number; makes: number; removes: number; moves: number; runs: number; first: string; last: string;
}
/** Who wrote where in the last hours, what runs now, the jobs in the cloud and what is scheduled. */
export interface PlaceActivity {
  hours: number; who: PlaceWriter[]; more: number;
  running: { app: string; pid: number; path: string; started_at: string | null; state: string | null; window: string | null; opener: string | null; place: string | null; project: string | null; is: string }[];
  jobs: { run: string; name: string; target: string; state: string; exit: number | null; started_at: string; ended_at: string | null; dir: string; results: string | null; kept_at: string | null; removed: boolean; owner: string | null; place: string | null }[];
  tasks: { name: string; paths: string[] }[];
}
/** What is left to tidy, each with why: copy, temp, unregistered, outside, nobody, due, closed, idle. */
export interface PlaceTodo {
  items: { key: string; path: string; place: string | null; why: string; who: string | null; client: string | null; via: string | null; first: string; last: string; project: string | null; gb: number | null; files: number | null }[];
  more?: number; ignored: number;
}
export interface PlaceResult { place: string; state: string; holds?: string[] }
/** Removal that goes on in the background: how far it is, and what became of each folder. */
export interface PlaceClearing {
  act: string; total: number; done: number; current: string | null; /** Those that are being done at this moment. */ now?: string[]; waiting: string[];
  results: { place: string; path: string; state: string; holds?: string[] }[]; over: boolean; at: string;
}
export interface ProgramLimits { cpu: number; gpu: number; minutes: number; idle_minutes: number; heavy: 'off' | 'tell' | 'ease'; idle: 'off' | 'tell' | 'close'; /** From when this computer counts as full: the processor above this percent, or less memory free than this. */ full_cpu?: number; full_free_gb?: number; /** What the sessions' programs that give way may take of the processor together, in percent. */ cap_cpu?: number }
/** What some programs of AGORA take together: cpu in percent of the whole computer, memory in bytes. */
export interface OwnUse { processes: number; cpu: number; memory: number }
/** A piece of AGORA's own heavy work: done one at a time, and put off while the computer is full. */
export interface PaceWork { name: string; kind: string; since: string; for?: 'computer' | 'turn'; latest?: string }
export interface Pace {
  level: 'free' | 'busy' | 'full' | 'limit'; why: 'cpu' | 'memory' | null; running: PaceWork[]; waiting: PaceWork[];
  own: { cpu: number; memory: number; delay_ms: number; worst_ms: number };
}
/** The drives and the folders the operator took in, with what was counted in them. */
export interface SurveyArea {
  path: string; mode: 'write' | 'read'; is: 'area' | 'work' | 'project'; name: string | null; inside: string | null; there: boolean;
  bytes: number | null; files: number | null; folders: number | null; newest: string | null; at: string | null; grown: { bytes: number; since: string } | null; failed: string | null; unread: number;
  top: { name: string; bytes: number; files: number }[];
}
export interface Survey {
  busy: { path: string; since: string } | null;
  drives: { drive: string; disk: number; label: string; total: number; free: number; line_gb: number | null; areas: number }[];
  areas: SurveyArea[];
}
export interface BrowseFolder {
  name: string; path: string; bytes: number | null; files: number | null; newest: string | null; mode: 'write' | 'read' | null;
  place: string | null; owner: string | null; purpose: string | null; project: string | null; kind: string | null; protected: { level: string; note: string | null } | string | null; shut?: boolean;
}
export interface Browse extends BrowseFolder { parent: string | null; at?: string | null; loose: number; folders: BrowseFolder[]; more?: number | boolean }
/** A program a session started, with everything it started in turn. */
export interface ProgramGroup {
  id: string; name: string; does: string | null; cwd: string | null; app: string | null; owner: string | null;
  state: 'heavy' | 'left' | 'idle' | 'works' | 'helper'; why?: string; sure?: boolean; cpu: number; gpu: number; mean: { cpu: number; gpu: number };
  memory: number; gpu_memory: number; members: number; listens: number[]; low: boolean; spared: boolean; still_minutes: number;
  /** For how long it has kept a processor busy without a pause, and what it read and wrote meanwhile. */ steady_hours?: number; steady_moved?: number; since: string | null; points: [number, number][];
}
export interface ProgramOther { name: string; ids: string[]; members: number; cpu: number; gpu: number; memory: number; gpu_memory: number; window: boolean; service: boolean }
export interface Programs {
  at: string; computer: { cores: number; cpu: number; mean: number; memory: { total: number; free: number }; gpu: { percent: number; used: number; total: number } | null };
  meter: [number, number, number | null, number][]; groups: ProgramGroup[]; others: ProgramOther[]; limits: ProgramLimits;
  acting: { what: string; total: number; done: number; results: { id: string; name: string; state: string; why?: string }[]; over: boolean } | null;
  log: { at: string; what: string; by: string; program: string; owner: string | null; why?: string }[];
  /** What AGORA takes itself: the service with what it started, and the one small program per conversation. */
  own?: { service: OwnUse; bridges: OwnUse } | null; pace?: Pace | null;
}
export interface FolderLook {
  path: string; there: boolean; bytes: number | null; files: number | null; more?: number | boolean; counted_at?: string | null; recent: { name: string; bytes: number; at: string }[];
  place: string | null; owner: string | null; purpose: string | null; kind: string | null; project: string | null; protected: { level: string; note: string | null } | string | null;
  writers: { who: string; client: string | null; writes: number; makes: number; removes: number; moves: number; runs: number; last: string; above: boolean }[];
  programs: ProgramGroup[]; follow: { since: string; points: [number, number, number][] } | null;
}
export interface Followed { folders: { path: string; by: string | null; since: string; bytes: number | null; files: number | null; points: [number, number, number][] }[] }
export interface ConfigChange { name: string; from: unknown; to: unknown }
/** Settings others asked to change, and the record of what was changed. */
export interface PlaceConfig {
  requests: { id: string; at: string; by: string; reason: string | null; decides: 'operator' | 'scheduler'; only?: string[]; changes: ConfigChange[]; checks: { ok: boolean; note: string }[] }[];
  log: { id: string; at: string; by: string; what: string; reason?: string | null; names: string[]; changes?: ConfigChange[]; /** Who asked, on a request that was decided. */ asked_by?: string; /** The change this one took back. */ undoes?: string }[];
  schedulers: string[];
}
/** Folders and cleanup, as the gateway keeps them: what waits, what each project takes, the rules. */
/** Old conversations of the AI programs, caches, and folders that are over, by group. */
export interface OldSum { items: number; gb: number }
export interface OldGroup {
  group: string; client: string | null; kind: 'tasks' | 'talks' | 'caches' | 'places' | 'logs'; cloud: boolean;
  /** `auto`: cleared by itself once a day, never what was used within `least` days. */
  days: number; usual: number; by: 'operator' | 'ai' | 'auto'; least?: number; cleared_at?: string | null; ages?: Record<string, [number, number]>;
  all: OldSum; old: OldSum; kept: number; unclear: number;
  asked: (OldSum & { by: string; at: string; why?: string; paths?: string[] }) | null;
}
export interface OldItem { path: string; id: string; title?: string; cwd?: string; last: string; gb: number; bytes: number; files: number; old: boolean; keep: boolean; pin?: boolean; open?: boolean; unmeasured?: boolean }
export interface OldState {
  at: string | null; looking: boolean; clearing: { run: string; groups: string[]; done: number; of: number; gb: number } | null;
  groups: OldGroup[]; runs: { run: string; at: string; by: string; groups: string[]; removed: number; gb: number; stays: Record<string, number> }[];
}
export interface Counted { items: number; bytes: number }
/** A list of protected data one window asks to let go, decided as a whole. */
export interface ReleaseBrief {
  id: string; at: string; by: string; reason: string; file: string;
  /** waiting: for the operator. approved: may be cleared until `until`. clearing: under way. */
  state: 'waiting' | 'approved' | 'clearing' | 'done' | 'refused' | 'withdrawn' | 'expired';
  until?: string; decided_at?: string; ended_at?: string; answer?: string; /** Why it stopped by itself; it can go on. */ halt?: string; halt_code?: string; /** The operator ended it, and not the window it is from. */ stopped?: boolean;
  /** All that may go by it, and of that what the keep list protects. */
  asked: Counted; guarded: Counted; b2: Counted; drive: Counted;
  refused: Counted; left_out: Counted; removed: Counted; gone: Counted; stays: Counted; waiting: Counted;
  /** What is still to go, by store. */
  due: { b2: Counted; drive: Counted };
}
export interface ReleaseSaid { text: string; /** Other texts among its items. */ more?: number }
export interface ReleaseRun extends Counted {
  id: string; path: string; b2: Counted; drive: Counted; /** Items that go from Drive and the bucket both. */ both: number; /** Items with no word on where else it is or how it is made again. */ unsaid: number; done: number; left_out: boolean;
  what?: ReleaseSaid; stays?: ReleaseSaid; evidence?: ReleaseSaid; rebuild?: ReleaseSaid;
}
export interface ReleaseGroup extends Counted { id: string; paper: string | null; kind: string | null; b2: Counted; drive: Counted; both: number; /** Items with no word on where else it is or how it is made again. */ unsaid: number; left_out: boolean; runs: ReleaseRun[] }
export interface ReleaseWhy extends Counted { code: string; why: string | null; first: string[] }
export interface ReleaseList extends ReleaseBrief { groups: ReleaseGroup[]; /** What was no part of it from the start, and what stayed when it was cleared. */ refusals: ReleaseWhy[]; stayed: ReleaseWhy[] }
export interface ReleaseItem { path: string; bytes: number; /** Of a folder (its path ends in a slash): how many files it holds. */ files?: number; state: 'ready' | 'kept' | 'removed' | 'gone' | 'stays' | 'refused'; code?: string; why?: string; guard?: string }
export interface PlacesState {
  projects: { project: string; places: number; open: number; over: number; due: number; asking: number; unclaimed: number; gb: number }[];
  asking: PlaceRow[]; unclaimed: PlaceRow[]; due: PlaceRow[]; changed: PlaceRow[];
  before: { places: number; gb: number };
  refused: { counts: Record<string, { deny: number; warn: number; record: number; unsure: number }>; last: { at: string; client: string | null; rule: string; act: string; sure: boolean; path: string | null; cwd: string | null }[] };
  rules: { record_only: boolean; modes: Record<string, PlaceRuleMode>; all: string[]; choices: PlaceRuleMode[] };
  policy: {
    work_roots: string[]; projects: { name: string; path: string }[]; protected: { path: string; level?: string; note?: string }[]; /** Paths taken over from a keep list: protected, not listed. */ imported?: number;
    /** Protected whatever is said here. */ built_in: { path: string; level?: string; note?: string }[];
    days: Record<string, number>; space: Record<string, number>; big: { bytes: number; files: number }; quiet_hours: number; keep_records: number; read_too: string[]; cloud_tops: string[]; tell?: string; tell_whose: boolean;
    areas?: { path: string; mode: 'write' | 'read' }[]; schedulers?: string[]; programs?: ProgramLimits; /** A CSV file that lists the cloud folders that may be written into. */ cloud_classes?: string | null;
  };
  defaults: { days: Record<string, number>; space: Record<string, number>; big: { bytes: number; files: number }; quiet_hours: number; keep_records: number; rules: Record<string, PlaceRuleMode> };
  usage: { store: string; project: string; kind: string; before: number; places: number; gb: number }[];
  todo: { items: number; gb: number; why: Record<string, number>; ignored: number };
  /** Free gigabytes of each drive and what was written, day by day. */
  days: { day: string; free: Record<string, number>; writes: number; made: number }[];
  rounds_at: string | null;
  space: { drive: string; free_gb: number; total_gb: number | null; line_gb: number }[];
  /** What is being removed in the background, or was last. */
  clearing?: PlaceClearing | null;
  /** Requests to change settings that wait. */
  requests?: number;
  /** Folders inside protected ones that the user let go by name, for some days. */
  opened?: { path: string; until: string; by: string; said: string }[];
  /** Lists of protected data to let go: those that wait, run, or ended in the last two weeks. */
  releases?: ReleaseBrief[];
}
/** Every place data is kept, but the bucket's own panel. */
export interface StorageState {
  at: string;
  rule: string;
  b2: { state: string; bucket: string | null; counted_at: string | null; bytes: number | null; files: number | null; storage_usd_month: number | null; lent_keys: number };
  drive: {
    set_up: boolean; remote?: string;
    /** How full it is; with `error` the figures (if any) are older. */
    about: { at?: string; tried_at?: string; total_bytes?: number | null; used_bytes?: number | null; free_bytes?: number | null; trashed_bytes?: number | null; other_bytes?: number | null; error?: string } | null;
    cap: { state: 'ok' | 'capped' | 'unknown' | string; since?: string; checked_at?: string; how?: string; was_capped?: string; refused_at?: string; small_ok_at?: string };
  };
  hpc: {
    on: boolean; accounts: StorageAccount[];
    relay: { enabled: boolean; mode: 'fallback' | 'always'; state: string; checked_at: string | null; transfers: number; chunk_mb: number; memory_mb: number | null; google_ok: boolean | null } | null;
    login_cpu: { budget: number; used: number } | null;
  };
  /** `waiting` counts what waits for Drive once: records here and copies that wait without one. */
  held: { open: number; kept: { count: number; bytes: number; size_unknown?: number }; waiting: { count: number; bytes: number; size_unknown?: number }; items: StorageHeld[] };
  copies: { running: number; waiting: number; resend_minutes: number | null; items: StorageCopy[] };
  limits: {
    b2: { upload_per_day_gb: null; storage_usd_tb_month: number; free_storage_gb: number; free_egress_times_stored: number; egress_usd_gb: number; max_file_tb: number; part_mb: [number, number] };
    drive: { upload_per_day_gb: number; max_file_tb: number };
  };
}
/** Uploads counted: how many, how much, and how many of them were not confirmed. */
export interface B2Sum { uploads: number; bytes: number; files: number; failed: number }
export interface B2Stats {
  day: B2Sum;
  week: B2Sum;
  /** The last fourteen days, oldest first. */
  daily: (B2Sum & { day: string })[];
  by_platform: (B2Sum & { name: string })[];
  by_session: (B2Sum & { name: string })[];
  bytes_per_second?: number;
  growth_bytes_per_day?: number;
  in_30_days?: { bytes: number; storage_usd_month: number };
}
/** A job whose results are on their way to the bucket, or in one place only. */
export interface B2Job { run_id: string; name?: string; target?: string; path?: string; by?: string; since?: string; important?: boolean; why?: string; tries?: number; next_try_at?: string; has?: 'b2' | 'drive' | string; waits?: string }
/** What is under way for the bucket and what comes next. */
export interface B2Schedule {
  counting: boolean;
  counted_at?: string;
  next_count_at?: string;
  keys: { lent: number; next_expiry?: string };
  syncing?: B2Job[];
  ending?: B2Job[];
  retrying?: B2Job[];
  both_pending?: B2Job[];
  drive_cap?: { state: 'ok' | 'capped' | 'unknown' | string; since?: string; checked_at?: string };
  to_drive?: { id: string; from: string; path: string; state: string; started_at?: string; retry_at?: string; by?: string }[];
  kept?: { count: number; bytes: number; items: { id: string; at?: string; for_drive?: string; files?: number; bytes?: number; since?: string }[] };
  waiting_for_drive?: { count: number; bytes: number };
}
export interface B2State {
  state: 'not_set_up' | 'ok' | 'unchecked' | string;
  rule: string;
  bucket?: string;
  /** Masked. */
  key_id?: string;
  endpoint?: string | null;
  saved_at?: string;
  checked?: { state: string; at: string } | null;
  bucket_info?: { type: string; encryption: string | null; lifecycle: B2Lifecycle[]; object_lock: boolean; replication: boolean; revision?: number } | null;
  /** Whether a key lent as to a machine could write and read back, tried from this computer. */
  lend_check?: { state: 'ok' | 'failed' | string; at: string; why?: string; code?: string } | null;
  /** `tree`: the folders below the top ones, down to the third level, by path. */
  usage?: { at: string; total: { count: number; bytes: number }; folders: B2Folder[]; loose?: { count: number; bytes: number }; tree?: { path: string; count: number; bytes: number }[] } | null;
  costs?: { storage_usd_month: number; free_egress_gb_month: number; usd_per_tb?: number; price: string } | null;
  lent_keys?: B2LentKey[];
  /** What was removed from the bucket lately, newest first. */
  removed?: { at: string; path: string; by: string; files: number; bytes: number; note?: string; left?: number }[];
  /** Oldest first. */
  uploads?: B2Upload[];
  uploaded?: { count: number; bytes: number };
  /** The bucket's size at each count, oldest first. */
  history?: { at: string; bytes: number; count: number }[];
  stats?: B2Stats | null;
  schedule?: B2Schedule | null;
}
/** One level of the bucket; `more` when it holds more than was sent. */
export interface B2Listing { path: string; count: number; items: { path: string; dir: boolean; size?: number; at?: string; sha1?: string | null }[]; more?: number }
export interface HpcPlatform {
  name: 'pi' | 'siyuan';
  title: string;
  enabled: boolean;
  /** The account work goes to when none is named; null: the first that is logged in. */
  account: string | null;
  /** Which account that is at the moment. */
  used_by_default: string | null;
  /** null: as long as the queue lets a job run. */
  default_hours: number | null;
  limits: HpcLimits;
  accounts: HpcPlace[];
  /** The newest reading of its accounts. */
  read_at: string | null;
  queues: HpcQueue[];
  presets: HpcPreset[];
  used: HpcUsed;
  usage: { month: HpcUsage; day: HpcUsage };
  jobs: HpcJob[];
  copies: HpcCopy[];
}
export interface HpcState {
  accounts: { id: string; label: string; via: 'password' | 'tabby' | 'certificate'; password_saved: boolean; clusters: Record<string, boolean>; key_file: string; cert_file: string; certificate: { state: string; valid_to?: string } }[];
  platforms: HpcPlatform[];
  /** The plugin that lends open logins: in place, up to date, and answering. */
  tabby: { found: boolean; installed: boolean; current: boolean; answers: boolean };
  portal: HpcPortal;
  /** Where AGORA keeps its copies of keys and certificates. */
  keys_folder: string;
  settings: { relay_here: boolean; /** Cost is no criterion: the strongest machines first. */ prefer_best: boolean; /** Null: none set up. */ upload_relay: HpcUploadRelay | null; /** Drive through the platform's proxy that opens the encryption. */ drive_opened: boolean; /** Switched off, and not all taken back yet. */ drive_closing: boolean; /** Minutes between readings; 0: by hand only. */ refresh_minutes: number; /** CPU seconds per 10 minutes on a login node, per account; past it, the data node. */ login_cpu_budget: number; /** The most any account took in the last 10 minutes. */ login_cpu_used: number };
  winfsp: boolean;
  recent: { at: string; what: string; by: string; ok: boolean; code?: string }[];
}
export interface HpcRelayProbe { at: string; ok: boolean; detail: string | null; mb_per_sec?: number; /** late: nobody allowed the login in time; refused: the platform said no. */ why?: 'late' | 'refused' }
/** A server of the operator's that carries uploads from the supercomputer to Google Drive. */
export interface HpcUploadRelay {
  enabled: boolean;
  /** `fallback`: only what the cluster cannot upload by itself. */
  mode: 'fallback' | 'always';
  host: string; port: number; user: string; via: 'key' | 'password'; key_file: string; transfers: number; chunk_mb: number;
  password_saved: boolean; passphrase_saved: boolean;
  status: { state: string; checked_at: string | null; detail: string | null; rclone_version: string | null; shm_ok: boolean | null; shm_avail_mb: number | null; google_ok: boolean | null; tunnel_ok: boolean | null; hpc_probes: Record<string, HpcRelayProbe> };
}
/** Empty password or passphrase: the saved one stays. */
export interface HpcUploadRelayInput { host: string; port: number; user: string; via: 'key' | 'password'; key_file: string; password: string; passphrase: string; mode: 'fallback' | 'always'; transfers: number; chunk_mb: number }
export interface HpcAccountInput { user: string; label: string; via: 'password' | 'tabby' | 'certificate'; key_file: string; cert_file: string; /** Empty: the saved one stays. */ password: string; clusters: Record<string, boolean> }

/** What is entered once for Thunder Compute, as the gateway keeps it in <dataDir>/thunder. No secrets. */
export interface ThunderSetupState {
  dir: string;
  ready: boolean;
  missing: string[];
  token: { state: 'missing' | 'unchecked' | 'ok' | 'invalid' | 'unreachable'; saved_at: string | null; checked_at?: string; instances?: number | null; detail?: string };
  drive: {
    state: 'none' | 'client' | 'ok' | 'unchecked' | 'reauthorise' | 'unreachable';
    remote: string | null;
    remotes: string[];
    client: boolean;
    client_kind: 'installed' | 'web' | null;
    elsewhere: boolean;
    saved_at: string | null;
    checked_at?: string | null;
    folders?: number | null;
    work_folder?: boolean | null;
    detail?: string;
  };
  work_folder: string | null;
  authorising: { state: 'waiting' | 'done' | 'failed' | 'cancelled'; started_at: string; url: string | null; detail: string | null; mode?: 'auto' | 'manual'; step?: 'starting' | 'clicking' | 'consented' | 'needs_user' | 'browser'; result?: string | null } | null;
  /** Whether the browser automation can give the consent by itself (one click). */
  auto_consent: boolean;
  tools: Record<'rclone' | 'tnr', { found: boolean; path: string | null; version: string | null }>;
}

/** Thunder connector state adds local SSH discovery to the accepted setup layer state. */
export interface ThunderConnectorSetupState extends ThunderSetupState {
  ssh: { found: boolean; key: boolean };
}

/** The desktop programs beside the service, as the gateway finds them on its machine. */
export interface Companions {
  colab: { installed: boolean; running: boolean };
  cockpit: { installed: boolean; running: boolean };
}

export interface ColabState {
  app: { installed: boolean; running: boolean | null; control: 'on' | 'off' | null; changes: 'on' | 'off' | null; version: string | null; next_step?: string };
  read_at: string;
  units?: { balance: number | null; per_hour: number | null; hours_left: number | null; unknown_accounts: number; stale: boolean };
  accounts?: ColabAccount[];
  runtimes?: ColabRuntime[];
  runtimes_total?: number;
  jobs?: ColabJob[];
  /** The latest changes sessions asked for, oldest first. */
  recent?: { at: string; tool: string; detail?: string; by: string; ok: boolean; code?: string }[];
  /** Whether sessions may operate Colab through the service (colab_* tools). */
  sessions_may_use: boolean;
}

/** What is left of an account's quota: the window that is tightest. */
export interface AccountQuota {
  left_percent: number;
  resets_at: string | null;
  /** How long the window is, where the tool says so: 300 is five hours, 10080 a week. */
  window_minutes?: number;
  /** How often the quota can be reset at once, by the operator in the tool. */
  reset_credits?: number;
}

/** An account as the multi-account tool manages it: what the usual account of an application can be said to be. */
export interface ToolAccount {
  key: string;
  account: string;
  plan: string;
  quota?: AccountQuota;
  balance?: string;
  /** The one the tool itself has selected for the application. */
  current?: boolean;
  /** Switched off as a whole by the operator: every folder it has or gets, and itself while it has none. */
  off?: boolean;
}

/** One account of an application: its usual one ("default") or an instance of a multi-account tool. */
export interface RunningPool {
  pool: string;
  tasks: number;
  /** What is in force: its own limit, or the operator's number per account. Null is no limit. */
  limit: number | null;
  room: number | null;
  own_limit?: boolean;
  resting_until?: string;
  /** Out of its vendor's quota until then: its client said so, or the multi-account tool reads nothing left. */
  out_of_quota_until?: string;
  /** From the multi-account tool: a shortened name of the account, its plan, the tightest quota window, a prepaid balance. */
  account?: string;
  plan?: string;
  /** told_at: written down by somebody (no tool reads this account), at that time. */
  quota?: AccountQuota & { told_at?: string };
  balance?: string;
  /** Its share: how big its quota is against the other accounts'. Left out when 1. */
  weight?: number;
  /** The multi-account tool's key of the account: the same for every folder that runs under it. */
  account_key?: string;
  /** Switched off by the operator: it gets no task, and no session is told about it. */
  off?: boolean;
  /** The operator's order: used before the others, or only when no other has room. Left out when as usual. */
  priority?: 'first' | 'last';
  /**
   * What the operator keeps of its quota: percent of its quota window, amount of its prepaid
   * balance. own_* when that was said for this account, not for every account; reached when
   * the account is down to it and takes no further task.
   */
  reserve?: { percent?: number; amount?: number; own_percent?: boolean; own_amount?: boolean; reached?: boolean };
  /** A prepaid balance that is known to be used up: nothing is started under it. */
  out_of_balance?: boolean;
  // Deleted in the multi-account tool while its folder is still there: no new task is started in it.
  dropped?: boolean;
  /** The sign-in in its folder has run out: no task is started there until the instance is started in the tool. */
  signed_out?: boolean;
  /** Its folder holds an outdated copy of the sign-in, which serves until then. */
  sign_in_until?: string;
  // The tool has no usable reading of its quota: why, and when it last read it.
  quota_problem?: { reason: 'failed' | 'stale' | 'old'; read_at: string | null };
  // Little left or no reading: used only when no other account has room.
  last_resort?: boolean;
  /** Other folders that run under the same account, and the tasks of all of them together. */
  shares_account_with?: string[];
  account_tasks?: number;
  label?: string;
  note?: string;
  /** The folder of its settings, how its command line is started, and the folder tasks are started from. */
  home?: string;
  launcher?: string;
  workdir?: string;
  changed_by?: string;
  changed_at?: string;
}

/** What may be changed about an account; null takes a value away. */
export interface AccountPoolChange {
  app: string;
  /** The account's folder name, or "default"; left out only together with account_key. */
  pool?: string;
  limit?: number | null;
  rest_until?: string | null;
  label?: string | null;
  note?: string | null;
  home?: string | null;
  launcher?: string | null;
  workdir?: string | null;
  /** For the usual account ("default") only: which of the tool's accounts it is, by key. */
  main_account?: string | null;
  /** true takes the account out of use; false takes it back. */
  off?: boolean;
  /** Its place in the order accounts are used in. */
  priority?: 'first' | 'normal' | 'last';
  /** What is kept of its quota; null follows the number for every account, 0 keeps nothing. */
  reserve_percent?: number | null;
  reserve_amount?: number | null;
  /** Its share (1 to 100), and what is left of its quota as read now, for an account no tool reads. */
  weight?: number | null;
  quota_left?: number | null;
  quota_resets_at?: string | null;
  /** Instead of pool, with off: an account of the multi-account tool as a whole, by the tool's key of it. */
  account_key?: string;
  forget?: boolean;
}

export interface RunningView {
  supported: boolean;
  scanned_at: string;
  load: RunningLoad;
  processes: RunningProcess[];
  /** The applications' own servers and short-lived helpers: counted, not listed. */
  hidden: { backend: number; helper: number; unreadable: number };
  sessions: RunningSession[];
}

/** How the Colab Playground desktop app stands on the machine the service runs on (connectors/colab-playground). */
export interface ColabPlaygroundStatus {
  installed: boolean;
  exe: string | null;
  running: boolean | null;
  /** The app's own switches for programs: reading, and changing things. Null while unknown. */
  control: 'on' | 'off' | null;
  changes: 'on' | 'off' | null;
  version: string | null;
  opened?: boolean;
}

/** The sign-in to Thunder's web console, which alone tells the balance. */
export interface ThunderPortal { state: 'none' | 'signing_in' | 'ok' | 'signed_out'; reading: boolean; at: string | null; /** When the site ends the sign-in. */ ends_at?: string | null; problem: string | null }
export interface ThunderBalance {
  /** Read from Thunder, or entered by the operator; entered_* is then the reading. */
  from?: 'thunder' | 'entered';
  entered_usd: number;
  entered_at: string;
  estimate_usd: number;
  hours_left: number | null;
  /** One point per hour over the last day, the newest last. */
  trend: number[];
}

export interface ThunderLimits {
  // null: not counted (the default); money caps still apply.
  max_instances: number | null;
  max_gpus: number | null;
  max_per_hour_usd: number;
}

export interface ThunderIdle {
  remind_after_hours: number;
  auto_delete_after_hours: number | null;
  idle_minutes: number;
  idle_action: 'remind' | 'delete' | 'off';
}

export interface ThunderDefaults {
  template: string;
  disk_gb: number;
  hours: number | null;
}

export interface ThunderSettings {
  limits: ThunderLimits;
  idle: ThunderIdle;
  ssh_user: string;
  defaults: ThunderDefaults;
}

export interface ThunderUsage {
  instances: number;
  gpus: number;
  per_hour_usd?: number;
  per_hour?: number;
  spent_24h_usd: number;
}

export interface ThunderRoom {
  instances: number;
  gpus: number;
  per_hour_usd: number;
}

export interface ThunderDrive {
  state: 'none' | 'fuse' | string;
  remote?: string;
  path?: string;
  at?: string;
}

export interface ThunderInstance {
  key: string;
  id: string;
  uuid: string;
  name: string;
  spec: string;
  display: string;
  gpus: number;
  vcpus: number;
  disk_gb: number;
  template: string;
  status: string;
  ip: string | null;
  port: number | null;
  http_ports: number[];
  per_hour: number;
  created_at: string;
  up_hours: number;
  spent_usd: number;
  by: string;
  delete_at: string | null;
  remind_at: string | null;
  idle_since: string | null;
  /** Not deleted for being idle until then (null: without end). */
  protected?: { until: string | null; reason: string; by: string };
  drive: ThunderDrive;
  ssh: string | null;
  tnr: string | null;
  [key: string]: unknown;
}

export interface ThunderCatalogSpec {
  spec: string;
  gpu: string;
  gpus: number;
  display: string;
  vram_gb: number;
  vcpus: number[];
  ram_per_vcpu_gb: number;
  disk_gb: [number, number] | number[];
  available: boolean;
  per_hour: number;
}

export interface ThunderCatalog {
  specs: ThunderCatalogSpec[];
  templates: { name: string; display: string; ports?: number[] }[];
  prices: { additional_vcpus: number; disk_gb: number; snapshot_gb: number };
  read_at: string;
}

export interface ThunderSnapshot {
  id: string;
  name: string;
  status: string;
  gb: number;
  created_at: string;
  per_hour: number;
  [key: string]: unknown;
}

export interface ThunderSandbox {
  id: string;
  name: string;
  status: string;
  expires_at: string | null;
  [key: string]: unknown;
}

export interface ThunderCreditAlert {
  amount_cents: number;
  armed: boolean;
}

export interface ThunderRecent {
  at: string;
  what: string;
  by: string;
  ok: boolean;
  code?: string;
}

export interface ThunderState {
  setup: ThunderConnectorSetupState;
  settings: ThunderSettings;
  used: ThunderUsage;
  room: ThunderRoom;
  instances: ThunderInstance[];
  snapshots: ThunderSnapshot[];
  catalog: ThunderCatalog;
  sandboxes: ThunderSandbox[] | null;
  credit_alert: ThunderCreditAlert | null;
  /** Entered at the console (the API tells none), less what AGORA saw spent since. */
  balance?: ThunderBalance | null;
  portal?: ThunderPortal;
  recent: ThunderRecent[];
  read_at: string;
}

export interface ThunderCreateArgs {
  name: string;
  gpu?: string;
  gpus?: number;
  vcpus?: number;
  disk_gb?: number;
  template?: string;
  snapshot?: string;
  hours?: number | null;
  public_key?: string;
  yes?: boolean;
}

/** What one session owes: requests addressed to it that have no result yet, oldest first. */
export interface OwedResults {
  session_id: string;
  count: number;
  more: boolean;
  oldest_at: string;
  requests: { message_id: string; conversation_id: string; sequence: number; sent_at: string; from: string; state: 'silent' | 'holding'; excerpt: string }[];
}

export interface Bootstrap {
  projects: Project[];
  agents: Agent[];
  /** The reference roles the sessions read with their roster. */
  roles?: { customized: boolean; updated_at: string; agents: RoleEntry[] };
  /** Avatars the operator replaced, as slot (a provider, or "operator") to version. */
  avatars: Record<string, string>;
  conversations: Conversation[];
  sessions: Session[];
  proposals: Proposal[];
  settings: { open_mode: boolean; message_rate_per_minute: number; message_rate_per_hour: number; duplicate_window_seconds: number; urgent_per_hour: number; shared_rules: string; shared_rules_at: string; avatars_enabled: boolean; operator_name: string; alerts_enabled: boolean; grok_bot_id: string; autostart_colab?: boolean; autostart_cockpit?: boolean; quiet_lobby?: boolean; agent_channels?: boolean; /** Whether sessions may work with Colab, Thunder and the supercomputer. */ colab_sessions?: boolean; thunder_sessions?: boolean; hpc_sessions?: boolean; tidy?: TidyState };
  /** Sessions that owe results, with the oldest of what they were asked and have not delivered. */
  owed_results?: OwedResults[];
  bot_requests: BotRequest[];
  wake_hooks: WakeHook[];
  client_hooks: ClientHook[];
  /** Clients the service can hand an urgent message to while they are idle. */
  dispatch_clients: string[];
  /** Clients that have used up their quota: nothing is started for them until `until`. */
  client_limits?: Record<string, { until: string; detail: string; noted_at: string }>;
  remote_access: RemoteAccess;
  /** The operator's account for signing in, when one was made. */
  account: { username: string } | null;
  /** How this page is signed in: with the account, or with the installation's credential. */
  authority: 'login' | 'credential';
  /** How many tools a current bridge offers. */
  tool_count: number;
  /** Version of the tool contract a current bridge offers. */
  tool_contract: number;
  event_watermark: number;
  schema_version: number;
  service: ServiceInfo;
}

export interface EventRecord {
  event_id: number;
  event_type: string;
  occurred_at: string;
  project_id: string | null;
  conversation_id: string | null;
  actor_id: string | null;
  correlation_id: string | null;
  entity_id: string;
  payload: Record<string, unknown>;
}

/** A business error returned by the service, with its stable code. */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** What the sign-in page needs before anybody is known. */
export interface LoginStatus {
  /** Whether the operator made an account. */
  account: boolean;
  /** Whether one can be made here without signing in: only the first, only on the machine itself. */
  setup_allowed: boolean;
}

/** A login of the operator's account: presented like the credential, good for 30 days after its last use. */
export interface Login {
  token: string;
  expires_at: string;
  username: string;
}

async function plainCall<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', ...(token === undefined ? {} : { 'x-acm-admin-token': token }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const envelope = await response.json();
  if (!envelope.ok) {
    throw new ApiError(envelope.error.code, envelope.error.message, response.status, envelope.error.details ?? {});
  }
  return envelope.result as T;
}

export const loginStatus = (): Promise<LoginStatus> => plainCall('GET', '/api/v1/login');
export const signInWithAccount = (username: string, password: string): Promise<Login> => plainCall('POST', '/api/v1/login', { username, password });
/** Makes the first account. Works without signing in only on the machine the service runs on. */
export const createAccount = (username: string, password: string): Promise<Login> => plainCall('PUT', '/api/v1/account', { username, password });

export interface Api {
  bootstrap(): Promise<Bootstrap>;
  /** Changes the account. Signed in with the account, the current password is needed. */
  setAccount(body: { username?: string; password: string; current_password?: string }): Promise<Login>;
  /** Ends this login, or every login of the account. */
  signOut(all?: boolean): Promise<unknown>;
  createProject(body: { name: string; root_path?: string }): Promise<Project>;
  createAgent(body: { agent_id?: string; provider: string; client_kind: string; display_name: string }): Promise<Agent>;
  createPairing(body: { agent_id: string; project_id: string; label: string }): Promise<Session>;
  approvePairing(sessionId: string): Promise<Session>;
  revokeSession(sessionId: string): Promise<Session>;
  setOpenMode(enabled: boolean): Promise<Bootstrap['settings']>;
  setLinked(sessionId: string, linked: boolean): Promise<Session>;
  setRateExempt(sessionId: string, exempt: boolean): Promise<Session>;
  setUrgentDispatch(sessionId: string, enabled: boolean): Promise<Session>;
  renameWindow(windowId: string, name: string): Promise<{ window_id: string; name: string }>;
  /** Switches the service on or off for one conversation, as that conversation can itself. */
  switchWindow(windowId: string, on: boolean): Promise<{ window_id: string; acm: 'on' | 'off' }>;
  setAlerts(enabled: boolean): Promise<Bootstrap['settings']>;
  setSharedRules(text: string): Promise<Bootstrap['settings']>;
  setAvatarsEnabled(enabled: boolean): Promise<Bootstrap['settings']>;
  setOperatorName(name: string): Promise<Bootstrap['settings']>;
  renameAgent(agentId: string, name: string): Promise<Agent>;
  setRoles(agents: Record<string, { role?: string; substitutes?: string[] }>): Promise<NonNullable<Bootstrap['roles']>>;
  restoreRoles(): Promise<NonNullable<Bootstrap['roles']>>;
  /** The file goes up as it is: no resizing, no re-encoding. */
  uploadAvatar(slot: string, file: Blob): Promise<{ slot: string; custom: boolean; version?: string }>;
  removeAvatar(slot: string): Promise<{ slot: string; custom: boolean }>;
  createConversation(body: { project_id: string; task_code: string; title: string; purpose?: string }): Promise<Conversation>;
  updateConversation(conversationId: string, body: { title?: string; task_code?: string; purpose?: string; archived?: boolean }): Promise<Conversation>;
  /** Deletes messages for good: all of them, or those older than that many days. */
  clearConversation(conversationId: string, olderThanDays: number): Promise<Conversation & { deleted_messages: number }>;
  compactConversation(conversationId: string, body: CompactBody): Promise<{ digest: Conversation['digest']; kept_messages: number; dropped_messages: number; resolved_messages: number }>;
  compactions(conversationId: string): Promise<{ compactions: Compaction[] }>;
  digests(conversationId: string): Promise<{ digests: DigestEntry[] }>;
  stats(days: number): Promise<Stats>;
  /** Puts an earlier digest back in use in place of the current one. */
  useDigest(conversationId: string, digestId: number): Promise<{ digest: Conversation['digest']; digests: DigestEntry[] }>;
  deleteConversation(conversationId: string): Promise<{ deleted: boolean; deleted_messages: number; deleted_tasks: number }>;
  setMembers(
    conversationId: string,
    expectedVersion: number,
    members: { session_id: string; can_read: boolean; can_write: boolean }[],
  ): Promise<Conversation>;
  messages(conversationId: string, afterSeq: number, limit: number): Promise<MessagePage>;
  /** `sender` is an agent id, "operator" or "service". */
  senderMessages(sender: string, before: number | null): Promise<SenderHistory>;
  sendMessage(
    conversationId: string,
    body: { body: string; kind: string; recipient_session_ids?: string[]; urgent?: boolean; instant?: 'data_request' | 'colab_auth'; to_windows?: string[]; idempotency_key: string },
  ): Promise<Message>;
  setGoal(conversationId: string, goal: string | null): Promise<Conversation>;
  tasks(conversationId: string): Promise<{ tasks: Task[] }>;
  createTask(conversationId: string, body: { title: string; detail?: string; assignee_session_id?: string }): Promise<Task>;
  updateTask(taskId: string, body: { status?: TaskStatus; note?: string; assignee_session_id?: string | null; expected_version?: number }): Promise<Task>;
  decideProposal(proposalId: string, approve: boolean): Promise<Proposal>;
  decideBotRequest(requestId: string, approve: boolean): Promise<BotRequest>;
  withdrawBotRequest(requestId: string): Promise<BotRequest>;
  botRequest(requestId: string): Promise<BotRequest>;
  setWakeHook(sessionId: string, body: { url: string; key?: string; enabled?: boolean; include_text?: boolean; max_per_hour?: number; max_per_day?: number }): Promise<WakeHook>;
  setGrokBotId(botId: string): Promise<Bootstrap['settings']>;
  removeWakeHook(sessionId: string): Promise<unknown>;
  testWakeHook(sessionId: string): Promise<WakeHook>;
  setRemoteAccess(body: { enabled?: boolean; authtoken?: string; domain?: string }): Promise<RemoteAccess>;
  installRemoteComponent(): Promise<RemoteAccess>;
  setLimits(body: { message_rate_per_minute: number; message_rate_per_hour: number; duplicate_window_seconds: number; urgent_per_hour: number }): Promise<Bootstrap['settings']>;
  setTidyDays(days: number): Promise<Bootstrap['settings']>;
  tidyNow(): Promise<TidyState>;
  /** Asks the gateway (another port than the one this page is served from) to restart the service. */
  restartService(mcpUrl: string): Promise<void>;
  /** What runs on the machine of the service: command lines at work, and how each application stands. */
  running(): Promise<RunningView>;
  /** How many command-line tasks may run at once, in all and under one account; 0 is no limit. */
  setParallelLimits(total: number, perAccount: number): Promise<Bootstrap['settings']>;
  /** Whether the sessions that dispatch work may tune and describe single accounts. */
  setAgentsAdjust(allowed: boolean): Promise<Bootstrap['settings']>;
  setQuotaReserve(percent: number, amount: number): Promise<Bootstrap['settings']>;
  setAgentOrder(order: string[]): Promise<Bootstrap['settings']>;
  /** Whether sessions may operate Colab on this computer through the service. */
  setColabSessions(allowed: boolean): Promise<Bootstrap['settings']>;
  /** Whether a program beside the service is started with it, where it is installed. */
  setAutostart(program: 'colab' | 'cockpit', on: boolean): Promise<Bootstrap['settings']>;
  setTraffic(key: 'quiet_lobby' | 'agent_channels', on: boolean): Promise<Bootstrap['settings']>;
  setResultRequired(id: string, required: boolean): Promise<Session>;
  /** Which programs beside the service are installed and run. Asked of the gateway: only from its own machine. */
  companions(mcpUrl: string): Promise<Companions>;
  /** The Thunder setup: GET with no action, else POST to /connectors/thunder/setup/<action>. */
  thunderSetup(mcpUrl: string, action?: string, body?: object): Promise<ThunderSetupState>;
  /** Code sources and their version ledger: GET /code/versions, or POST to /code/sources[/remove]. */
  codeSources(mcpUrl: string, action?: 'add' | 'remove' | 'configure', body?: object): Promise<{ sources: CodeSourceSummary[]; github_token?: GithubTokenState }>;
  /** The shared GitHub token: save one, check it again, or remove it. Answers with its state only. */
  githubToken(mcpUrl: string, action: 'save' | 'check' | 'remove', token?: string): Promise<GithubTokenState>;
  /** The cleanup report of one source (fetched just now). */
  codeCleanup(mcpUrl: string, source: string): Promise<CodeCleanup>;
  /** Ends a grab or a keep-alive. Asked of the gateway, so only from the machine the service runs on. */
  stopColabJob(mcpUrl: string, id: string): Promise<ColabJob>;
  /** Has the multi-account tool read every account's quota anew now (which also tests each), and tells how each came out. */
  refreshAccounts(mcpUrl: string): Promise<AccountsChecked>;
  /** Instances of Cockpit Tools that another one of the same account has replaced, with what they hold. */
  oldInstances(mcpUrl: string): Promise<OldInstance[]>;
  /** Deletes them for good, files and all; their session records are moved to the instance in use, or deleted too. */
  clearOldInstances(mcpUrl: string, pools: string[], keepSessions: boolean): Promise<OldInstanceCleared[]>;
  /** Ends a command-line task or terminal, with what it started; only the process listed with this start time. */
  stopProcess(mcpUrl: string, pid: number, startedAt: string | null): Promise<{ pid: number; ended: boolean }>;
  /** One account: its own limit, a rest, and what is written down about how it is started. */
  setAccountPool(change: AccountPoolChange): Promise<RunningLoad>;
  /** Every limit and rest of single accounts is taken away; what is written down stays. */
  restoreAccountPools(): Promise<RunningLoad>;
  /** Asks the gateway how Colab Playground stands, or to open it. Only from the machine the service runs on. */
  colabPlayground(mcpUrl: string, open?: boolean): Promise<ColabPlaygroundStatus>;
  /** The way to a Colab runtime: read, chosen, or tried. */
  colabOfficial(mcpUrl: string, change?: { via?: ColabWay; project?: string | null } | 'check'): Promise<ColabOfficial>;
  /** Reads the Thunder connector state from the gateway origin. */
  thunderState(mcpUrl: string): Promise<ThunderState>;
  thunderSettings(mcpUrl: string, body: Partial<ThunderSettings>): Promise<{ settings: ThunderSettings }>;
  thunderCreate(mcpUrl: string, body: ThunderCreateArgs): Promise<{ instance?: ThunderInstance; preview?: Record<string, unknown> }>;
  thunderDelete(mcpUrl: string, key: string, force?: boolean): Promise<{ deleted: boolean }>;
  thunderKeep(mcpUrl: string, key: string, hours: number | null): Promise<{ instance: ThunderInstance }>;
  thunderUnprotect(mcpUrl: string, key: string): Promise<{ instance: ThunderInstance }>;
  thunderPorts(mcpUrl: string, key: string, body: { add?: number[]; remove?: number[] }): Promise<{ instance: ThunderInstance }>;
  thunderDrive(mcpUrl: string, key: string, body: { action: 'mount' | 'unmount' | 'status'; remote?: string; path?: string }): Promise<{ drive: ThunderDrive }>;
  thunderSnapshot(mcpUrl: string, instance: string, name: string): Promise<{ snapshot: ThunderSnapshot }>;
  thunderDeleteSnapshot(mcpUrl: string, id: string): Promise<{ deleted: boolean }>;
  thunderStopSandbox(mcpUrl: string, id: string): Promise<{ stopped: boolean }>;
  thunderCreditAlert(mcpUrl: string, amountCents: number | null): Promise<{ alert: ThunderCreditAlert | null }>;
  thunderPortal(mcpUrl: string, what: 'login' | 'read' | 'forget'): Promise<{ portal: ThunderPortal }>;
  thunderBalance(mcpUrl: string, usd: number | null): Promise<{ balance: ThunderBalance | null }>;
  /** The supercomputer: its state, and a change by its path under /connectors/hpc (most answer with the new state). */
  hpcState(mcpUrl: string): Promise<HpcState>;
  hpc<T = HpcState>(mcpUrl: string, method: 'POST' | 'PUT', path: string, body?: object): Promise<T>;
  setHpcSessions(allowed: boolean): Promise<Bootstrap['settings']>;
  /** Backblaze B2: its state, and a change by its path under /connectors/b2 (most answer with the new state). */
  b2State(mcpUrl: string): Promise<B2State>;
  b2<T = B2State>(mcpUrl: string, path: string, body?: object): Promise<T>;
  placesState(mcpUrl: string): Promise<PlacesState>;
  placesList(mcpUrl: string, project: string, before: boolean): Promise<{ places: PlaceRow[]; more: boolean }>;
  place(mcpUrl: string, place: string): Promise<PlaceOne>;
  placeDetail(mcpUrl: string, place: string): Promise<PlaceDetail>;
  placesActivity(mcpUrl: string, hours: number): Promise<PlaceActivity>;
  placesTodo(mcpUrl: string, ignored: boolean): Promise<PlaceTodo>;
  placesTodoMark(mcpUrl: string, body: { keys: string[]; act: 'ignore' | 'restore' }): Promise<PlaceTodo>;
  placesRecord(mcpUrl: string, days: number): Promise<{ days: number; csv: string }>;
  placesPage(mcpUrl: string, plan: string): Promise<{ page: string; list: string }>;
  placesDecide(mcpUrl: string, body: { places: string[]; act: 'clean' | 'keep'; plans?: Record<string, string>; days?: number; reason?: string }): Promise<{ results: PlaceResult[] }>;
  placesPolicy(mcpUrl: string, body: object): Promise<PlacesState>;
  placesDecideLater(mcpUrl: string, body: { places: string[]; act: 'clean' | 'keep'; plans?: Record<string, string> }): Promise<{ clearing: PlaceClearing | null }>;
  placesClearing(mcpUrl: string): Promise<{ clearing: PlaceClearing | null }>;
  placesSurvey(mcpUrl: string): Promise<Survey>;
  placesSurveyCount(mcpUrl: string, path: string): Promise<Survey>;
  placesSurveyStop(mcpUrl: string): Promise<Survey>;
  placesBrowse(mcpUrl: string, path: string): Promise<Browse>;
  placesFolder(mcpUrl: string, path: string, hours: number): Promise<FolderLook>;
  placesFollowed(mcpUrl: string): Promise<Followed>;
  placesFollow(mcpUrl: string, path: string, on: boolean): Promise<Followed>;
  placesConfig(mcpUrl: string): Promise<PlaceConfig>;
  /** The imported keep list: at most 50 entries whose path holds `find`. */
  placesProtect(mcpUrl: string, path: string): Promise<PlacesState>;
  placesKept(mcpUrl: string, find: string): Promise<{ all: number; found: number; items: { path: string; level?: string; note?: string }[] }>;
  /** One entry of it protects no longer. */
  placesRelease(mcpUrl: string, path: string): Promise<PlacesState>;
  placesReleaseGet(mcpUrl: string, id: string): Promise<ReleaseList>;
  /** Items of one run (`run`), or those refused or that stayed (`state`), 200 at a time. */
  placesReleaseItems(mcpUrl: string, id: string, which: { run?: string; state?: 'refused' | 'stays'; from?: number }): Promise<{ items: ReleaseItem[]; all: number }>;
  /** `except`: groups and runs (g2, g1.3) that stay protected. */
  placesReleaseDecide(mcpUrl: string, body: { id: string; act: 'grant' | 'refuse' | 'start' | 'stop'; except?: string[]; reason?: string }): Promise<ReleaseList>;
  placesConfigDecide(mcpUrl: string, body: { act: 'grant' | 'refuse' | 'undo'; id: string; reason?: string }): Promise<PlaceConfig>;
  programs(mcpUrl: string, last?: boolean): Promise<Programs>;
  programsAct(mcpUrl: string, body: { act: 'end' | 'ease' | 'keep' | 'unkeep' | 'close'; ids: string[] }): Promise<Programs>;
  placesOld(mcpUrl: string): Promise<OldState>;
  /** Only how far a look or an order is; the groups come with the whole. */
  placesOldProgress(mcpUrl: string): Promise<Pick<OldState, 'at' | 'looking' | 'clearing'> & Partial<OldState>>;
  placesOldItems(mcpUrl: string, group: string, all: boolean): Promise<{ items: OldItem[]; more: number }>;
  placesOldTable(mcpUrl: string, run: string): Promise<{ csv: string }>;
  placesOldLook(mcpUrl: string): Promise<OldState>;
  placesOldClear(mcpUrl: string, body: { groups: string[]; ids: string[]; seen?: string }): Promise<OldState>;
  placesOldKeep(mcpUrl: string, body: { paths: string[]; keep: boolean }): Promise<OldState>;
  placesOldRefuse(mcpUrl: string, body: { groups: string[] }): Promise<OldState>;
  /** Where data is kept: the bucket, Drive and the supercomputer's disks. `storageRefresh` asks Drive anew. */
  storageState(mcpUrl: string): Promise<StorageState>;
  storageRefresh(mcpUrl: string): Promise<StorageState>;
  /** Whether sessions may operate Thunder through the service. */
  setThunderSessions(allowed: boolean): Promise<Bootstrap['settings']>;
}

export function createApi(token: string): Api {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(path, {
      method,
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const envelope = await response.json();
    if (!envelope.ok) {
      throw new ApiError(envelope.error.code, envelope.error.message, response.status, envelope.error.details ?? {});
    }
    return envelope.result as T;
  }
  async function thunderRequest<T>(mcpUrl: string, method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${new URL(mcpUrl).origin}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const envelope = await response.json();
    if (!envelope.ok) {
      throw new ApiError(envelope.error.code, envelope.error.message, response.status, envelope.error.details ?? {});
    }
    return envelope.result as T;
  }
  return {
    bootstrap: () => request('GET', '/api/v1/bootstrap'),
    setAccount: (body) => request('PUT', '/api/v1/account', body),
    signOut: (all = false) => request('POST', '/api/v1/logout', { all }),
    createProject: (body) => request('POST', '/api/v1/projects', body),
    createAgent: (body) => request('POST', '/api/v1/agents', body),
    createPairing: (body) => request('POST', '/api/v1/pairings', body),
    approvePairing: (id) => request('POST', `/api/v1/pairings/${id}/approve`),
    revokeSession: (id) => request('POST', `/api/v1/sessions/${id}/revoke`),
    setOpenMode: (enabled) => request('PUT', '/api/v1/settings', { open_mode: enabled }),
    setLinked: (id, linked) => request('PUT', `/api/v1/sessions/${id}`, { linked }),
    setRateExempt: (id, exempt) => request('PUT', `/api/v1/sessions/${id}`, { rate_exempt: exempt }),
    setUrgentDispatch: (id, enabled) => request('PUT', `/api/v1/sessions/${id}`, { urgent_dispatch: enabled }),
    renameWindow: (id, name) => request('PUT', `/api/v1/windows/${id}`, { name }),
    switchWindow: (id, on) => request('PUT', `/api/v1/windows/${id}`, { acm: on ? 'on' : 'off' }),
    setAlerts: (enabled) => request('PUT', '/api/v1/settings', { alerts_enabled: enabled }),
    setSharedRules: (text) => request('PUT', '/api/v1/settings', { shared_rules: text }),
    setAvatarsEnabled: (enabled) => request('PUT', '/api/v1/settings', { avatars_enabled: enabled }),
    setOperatorName: (name) => request('PUT', '/api/v1/settings', { operator_name: name }),
    renameAgent: (id, name) => request('PUT', `/api/v1/agents/${id}`, { display_name: name }),
    running: () => request('GET', '/api/v1/running'),
    setParallelLimits: (total, perAccount) => request('PUT', '/api/v1/settings', { parallel_limit_total: total, parallel_limit_per_pool: perAccount }),
    setAgentsAdjust: (allowed) => request('PUT', '/api/v1/settings', { parallel_agents_adjust: allowed }),
    setQuotaReserve: (percent, amount) => request('PUT', '/api/v1/settings', { quota_reserve_percent: percent, quota_reserve_amount: amount }),
    setAgentOrder: (order) => request('PUT', '/api/v1/settings', { agent_order: order }),
    setColabSessions: (allowed) => request('PUT', '/api/v1/settings', { colab_sessions: allowed }),
    setHpcSessions: (allowed) => request('PUT', '/api/v1/settings', { hpc_sessions: allowed }),
    setThunderSessions: (allowed) => request('PUT', '/api/v1/settings', { thunder_sessions: allowed }),
    setAutostart: (program, on) => request('PUT', '/api/v1/settings', { [`autostart_${program}`]: on }),
    setTraffic: (key, on) => request('PUT', '/api/v1/settings', { [key]: on }),
    setResultRequired: (id, required) => request('PUT', `/api/v1/sessions/${id}`, { result_required: required }),
    companions: async (mcpUrl) => {
      const response = await fetch(`${new URL(mcpUrl).origin}/connectors/companions`, { headers: { 'x-acm-admin-token': token } });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new ApiError(envelope.error.code, envelope.error.message, response.status, {});
      }
      return envelope.result as Companions;
    },
    thunderSetup: async (mcpUrl, action, body) => {
      const response = await fetch(`${new URL(mcpUrl).origin}/connectors/thunder/setup${action === undefined ? '' : `/${action}`}`, {
        method: action === undefined ? 'GET' : 'POST',
        headers: { 'x-acm-admin-token': token, ...(body !== undefined && { 'content-type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new ApiError(envelope.error.code, envelope.error.message, response.status, {});
      }
      return envelope.result as ThunderSetupState;
    },
    codeSources: async (mcpUrl, action, body) => {
      const origin = new URL(mcpUrl).origin;
      const response = await fetch(action === undefined ? `${origin}/code/versions` : `${origin}/code/sources${action === 'add' ? '' : `/${action}`}`, {
        method: action === undefined ? 'GET' : 'POST',
        headers: { 'x-acm-admin-token': token, ...(body !== undefined && { 'content-type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new ApiError(envelope.error.code, envelope.error.message, response.status, {});
      }
      if (action !== undefined) {
        // After a change, the summary as it stands now.
        const again = await fetch(`${origin}/code/versions`, { headers: { 'x-acm-admin-token': token } });
        const next = await again.json();
        if (!next.ok) {
          throw new ApiError(next.error.code, next.error.message, again.status, {});
        }
        return next.result as { sources: CodeSourceSummary[]; github_token?: GithubTokenState };
      }
      return envelope.result as { sources: CodeSourceSummary[]; github_token?: GithubTokenState };
    },
    githubToken: async (mcpUrl, action, value) => {
      const response = await fetch(`${new URL(mcpUrl).origin}/code/token${action === 'save' ? '' : `/${action}`}`, {
        method: 'POST',
        headers: { 'x-acm-admin-token': token, 'content-type': 'application/json' },
        body: JSON.stringify(action === 'save' ? { token: value } : {}),
      });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new ApiError(envelope.error.code, envelope.error.message, response.status, {});
      }
      return envelope.result as GithubTokenState;
    },
    codeCleanup: async (mcpUrl, source) => {
      const response = await fetch(`${new URL(mcpUrl).origin}/code/versions?action=cleanup&source=${encodeURIComponent(source)}`, { headers: { 'x-acm-admin-token': token } });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new ApiError(envelope.error.code, envelope.error.message, response.status, {});
      }
      return envelope.result as CodeCleanup;
    },
    stopColabJob: async (mcpUrl, id) => {
      const response = await fetch(`${new URL(mcpUrl).origin}/connectors/colab-playground/jobs/${encodeURIComponent(id)}/stop`, { method: 'POST', headers: { 'x-acm-admin-token': token } });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new ApiError(envelope.error.code, envelope.error.message, response.status, {});
      }
      return envelope.result as ColabJob;
    },
    oldInstances: async (mcpUrl) => {
      const response = await fetch(`${new URL(mcpUrl).origin}/connectors/accounts/old`, { headers: { 'x-acm-admin-token': token } });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new ApiError(envelope.error.code, envelope.error.message, response.status, {});
      }
      return envelope.result.instances as OldInstance[];
    },
    clearOldInstances: async (mcpUrl, pools, keepSessions) => {
      const response = await fetch(`${new URL(mcpUrl).origin}/connectors/accounts/old`, { method: 'POST', headers: { 'x-acm-admin-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ pools, keep_sessions: keepSessions }) });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new ApiError(envelope.error.code, envelope.error.message, response.status, {});
      }
      return envelope.result.done as OldInstanceCleared[];
    },
    refreshAccounts: async (mcpUrl) => {
      const response = await fetch(`${new URL(mcpUrl).origin}/connectors/accounts/refresh`, { method: 'POST', headers: { 'x-acm-admin-token': token } });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new ApiError(envelope.error.code, envelope.error.message, response.status, {});
      }
      return envelope.result as AccountsChecked;
    },
    stopProcess: async (mcpUrl, pid, startedAt) => {
      const response = await fetch(`${new URL(mcpUrl).origin}/connectors/processes/${pid}/stop`, { method: 'POST', headers: { 'x-acm-admin-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ started_at: startedAt }) });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new ApiError(envelope.error.code, envelope.error.message, response.status, {});
      }
      return envelope.result as { pid: number; ended: boolean };
    },
    setAccountPool: (change) => request('PUT', '/api/v1/running/pools', change),
    restoreAccountPools: () => request('DELETE', '/api/v1/running/pools'),
    setRoles: (agents) => request('PUT', '/api/v1/roles', { agents }),
    restoreRoles: () => request('DELETE', '/api/v1/roles'),
    uploadAvatar: async (slot, file) => {
      const response = await fetch(`/api/v1/avatars/${slot}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'x-acm-admin-token': token }, body: file });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new ApiError(envelope.error.code, envelope.error.message, response.status, envelope.error.details ?? {});
      }
      return envelope.result;
    },
    removeAvatar: (slot) => request('DELETE', `/api/v1/avatars/${slot}`),
    createConversation: (body) => request('POST', '/api/v1/conversations', body),
    setMembers: (id, expectedVersion, members) =>
      request('PUT', `/api/v1/conversations/${id}/members`, { expected_version: expectedVersion, members }),
    messages: (id, afterSeq, limit) => request('GET', `/api/v1/conversations/${id}/messages?after_seq=${afterSeq}&limit=${limit}`),
    senderMessages: (sender, before) => request('GET', `/api/v1/agents/${encodeURIComponent(sender)}/messages?limit=40${before === null ? '' : `&before=${before}`}`),
    sendMessage: (id, body) => request('POST', `/api/v1/conversations/${id}/messages`, body),
    updateConversation: (id, body) => request('PUT', `/api/v1/conversations/${id}`, body),
    clearConversation: (id, olderThanDays) => request('POST', `/api/v1/conversations/${id}/clear`, olderThanDays > 0 ? { older_than_days: olderThanDays } : {}),
    compactConversation: (id, body) => request('POST', `/api/v1/conversations/${id}/compact`, body),
    compactions: (id) => request('GET', `/api/v1/conversations/${id}/compactions`),
    digests: (id) => request('GET', `/api/v1/conversations/${id}/digests`),
    stats: (days) => request('GET', `/api/v1/stats?days=${days}`),
    useDigest: (id, digestId) => request('PUT', `/api/v1/conversations/${id}/digest`, { digest_id: digestId }),
    deleteConversation: (id) => request('DELETE', `/api/v1/conversations/${id}`),
    setGoal: (id, goal) => request('PUT', `/api/v1/conversations/${id}/goal`, goal === null ? {} : { goal }),
    tasks: (id) => request('GET', `/api/v1/conversations/${id}/tasks`),
    createTask: (id, body) => request('POST', `/api/v1/conversations/${id}/tasks`, body),
    updateTask: (id, body) => request('PUT', `/api/v1/tasks/${id}`, body),
    decideProposal: (id, approve) => request('POST', `/api/v1/proposals/${id}/${approve ? 'approve' : 'reject'}`),
    decideBotRequest: (id, approve) => request('POST', `/api/v1/bot-requests/${id}/${approve ? 'approve' : 'reject'}`),
    withdrawBotRequest: (id) => request('POST', `/api/v1/bot-requests/${id}/withdraw`),
    botRequest: (id) => request('GET', `/api/v1/bot-requests/${id}`),
    setWakeHook: (id, body) => request('PUT', `/api/v1/sessions/${id}/wake-hook`, body),
    removeWakeHook: (id) => request('POST', `/api/v1/sessions/${id}/wake-hook/remove`),
    setGrokBotId: (botId) => request('PUT', '/api/v1/settings', { grok_bot_id: botId }),
    testWakeHook: (id) => request('POST', `/api/v1/sessions/${id}/wake-hook/test`),
    setRemoteAccess: (body) => request('PUT', '/api/v1/remote-access', body),
    installRemoteComponent: () => request('POST', '/api/v1/remote-access/install'),
    setLimits: (body) => request('PUT', '/api/v1/settings', body),
    setTidyDays: (days) => request('PUT', '/api/v1/settings', { tidy_days: days }),
    tidyNow: () => request('POST', '/api/v1/tidy', {}),
    colabOfficial: (mcpUrl, change) => thunderRequest<ColabOfficial>(mcpUrl, change === undefined ? 'GET' : 'POST', `/connectors/colab-official${change === 'check' ? '/check' : ''}`, change === undefined ? undefined : change === 'check' ? {} : change),
    colabPlayground: async (mcpUrl, open = false) => {
      const response = await fetch(`${new URL(mcpUrl).origin}/connectors/colab-playground${open ? '/open' : ''}`, { method: open ? 'POST' : 'GET', headers: { 'x-acm-admin-token': token } });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new ApiError(envelope.error.code, envelope.error.message, response.status, {});
      }
      return envelope.result as ColabPlaygroundStatus;
    },
    hpcState: (mcpUrl) => thunderRequest<HpcState>(mcpUrl, 'GET', '/connectors/hpc'),
    hpc: <T,>(mcpUrl: string, method: 'POST' | 'PUT', path: string, body?: object) => thunderRequest<T>(mcpUrl, method, `/connectors/hpc/${path}`, body ?? {}),
    b2State: (mcpUrl) => thunderRequest<B2State>(mcpUrl, 'GET', '/connectors/b2'),
    storageState: (mcpUrl) => thunderRequest<StorageState>(mcpUrl, 'GET', '/connectors/storage'),
    storageRefresh: (mcpUrl) => thunderRequest<StorageState>(mcpUrl, 'POST', '/connectors/storage/refresh', {}),
    placesState: (mcpUrl) => thunderRequest<PlacesState>(mcpUrl, 'GET', '/connectors/places'),
    placesList: (mcpUrl, project, before) => thunderRequest(mcpUrl, 'GET', `/connectors/places/list?${new URLSearchParams({ project, ...(before ? { before: '1' } : {}) })}`),
    place: (mcpUrl, place) => thunderRequest<PlaceOne>(mcpUrl, 'GET', `/connectors/places/one?place=${encodeURIComponent(place)}`),
    placeDetail: (mcpUrl, place) => thunderRequest<PlaceDetail>(mcpUrl, 'GET', `/connectors/places/detail?place=${encodeURIComponent(place)}`),
    placesActivity: (mcpUrl, hours) => thunderRequest<PlaceActivity>(mcpUrl, 'GET', `/connectors/places/activity?hours=${hours}`),
    placesTodo: (mcpUrl, ignored) => thunderRequest<PlaceTodo>(mcpUrl, 'GET', `/connectors/places/todo${ignored ? '?ignored=1' : ''}`),
    placesTodoMark: (mcpUrl, body) => thunderRequest<PlaceTodo>(mcpUrl, 'POST', '/connectors/places/todo', body),
    placesRecord: (mcpUrl, days) => thunderRequest(mcpUrl, 'GET', `/connectors/places/record?days=${days}`),
    placesPage: (mcpUrl, plan) => thunderRequest(mcpUrl, 'GET', `/connectors/places/page?plan=${encodeURIComponent(plan)}`),
    placesDecide: (mcpUrl, body) => thunderRequest(mcpUrl, 'POST', '/connectors/places/decide', body),
    placesPolicy: (mcpUrl, body) => thunderRequest<PlacesState>(mcpUrl, 'POST', '/connectors/places/policy', body),
    placesDecideLater: (mcpUrl, body) => thunderRequest(mcpUrl, 'POST', '/connectors/places/decide', { ...body, background: true }),
    placesClearing: (mcpUrl) => thunderRequest(mcpUrl, 'GET', '/connectors/places/clearing'),
    placesSurvey: (mcpUrl) => thunderRequest<Survey>(mcpUrl, 'GET', '/connectors/places/survey'),
    placesSurveyCount: (mcpUrl, path) => thunderRequest<Survey>(mcpUrl, 'POST', '/connectors/places/survey', { path }),
    placesSurveyStop: (mcpUrl) => thunderRequest<Survey>(mcpUrl, 'POST', '/connectors/places/survey/stop', {}),
    placesBrowse: (mcpUrl, path) => thunderRequest<Browse>(mcpUrl, 'GET', `/connectors/places/browse?path=${encodeURIComponent(path)}`),
    placesFolder: (mcpUrl, path, hours) => thunderRequest<FolderLook>(mcpUrl, 'GET', `/connectors/places/folder?path=${encodeURIComponent(path)}&hours=${hours}`),
    placesFollowed: (mcpUrl) => thunderRequest<Followed>(mcpUrl, 'GET', '/connectors/places/follow'),
    placesFollow: (mcpUrl, path, on) => thunderRequest<Followed>(mcpUrl, 'POST', '/connectors/places/follow', { path, on }),
    placesConfig: (mcpUrl) => thunderRequest<PlaceConfig>(mcpUrl, 'GET', '/connectors/places/config'),
    placesProtect: (mcpUrl, path) => thunderRequest<PlacesState>(mcpUrl, 'POST', '/connectors/places/protect', { path }),
    placesKept: (mcpUrl, find) => thunderRequest(mcpUrl, 'GET', `/connectors/places/kept?find=${encodeURIComponent(find)}`),
    placesRelease: (mcpUrl, path) => thunderRequest<PlacesState>(mcpUrl, 'POST', '/connectors/places/kept', { path }),
    placesReleaseGet: (mcpUrl, id) => thunderRequest(mcpUrl, 'GET', `/connectors/places/release?id=${encodeURIComponent(id)}`),
    placesReleaseItems: (mcpUrl, id, { run, state, from }) => thunderRequest(mcpUrl, 'GET', `/connectors/places/release/items?${new URLSearchParams({ id, ...(run ? { run } : {}), ...(state ? { state } : {}), ...(from ? { from: String(from) } : {}) })}`),
    placesReleaseDecide: (mcpUrl, body) => thunderRequest(mcpUrl, 'POST', '/connectors/places/release', body),
    placesConfigDecide: (mcpUrl, body) => thunderRequest<PlaceConfig>(mcpUrl, 'POST', '/connectors/places/config', body),
    programs: (mcpUrl, last = false) => thunderRequest<Programs>(mcpUrl, 'GET', `/connectors/places/programs${last ? '?last=1' : ''}`),
    programsAct: (mcpUrl, body) => thunderRequest<Programs>(mcpUrl, 'POST', '/connectors/places/programs', body),
    placesOld: (mcpUrl) => thunderRequest<OldState>(mcpUrl, 'GET', '/connectors/places/old'),
    placesOldProgress: (mcpUrl) => thunderRequest(mcpUrl, 'GET', '/connectors/places/old?progress=1'),
    placesOldItems: (mcpUrl, group, all) => thunderRequest(mcpUrl, 'GET', `/connectors/places/old/items?${new URLSearchParams({ group, ...(all ? { all: '1' } : {}) })}`),
    placesOldTable: (mcpUrl, run) => thunderRequest(mcpUrl, 'GET', `/connectors/places/old/table?run=${encodeURIComponent(run)}`),
    placesOldLook: (mcpUrl) => thunderRequest<OldState>(mcpUrl, 'POST', '/connectors/places/old/look', {}),
    placesOldClear: (mcpUrl, body) => thunderRequest<OldState>(mcpUrl, 'POST', '/connectors/places/old/clear', body),
    placesOldKeep: (mcpUrl, body) => thunderRequest<OldState>(mcpUrl, 'POST', '/connectors/places/old/keep', body),
    placesOldRefuse: (mcpUrl, body) => thunderRequest<OldState>(mcpUrl, 'POST', '/connectors/places/old/refuse', body),
    b2: <T,>(mcpUrl: string, path: string, body?: object) => thunderRequest<T>(mcpUrl, 'POST', `/connectors/b2/${path}`, body ?? {}),
    thunderState: (mcpUrl) => thunderRequest<ThunderState>(mcpUrl, 'GET', '/connectors/thunder'),
    thunderSettings: (mcpUrl, body) => thunderRequest<{ settings: ThunderSettings }>(mcpUrl, 'POST', '/connectors/thunder/settings', body),
    thunderCreate: (mcpUrl, body) => thunderRequest<{ instance?: ThunderInstance; preview?: Record<string, unknown> }>(mcpUrl, 'POST', '/connectors/thunder/instances', body),
    thunderDelete: (mcpUrl, key, force = false) => thunderRequest<{ deleted: boolean }>(mcpUrl, 'POST', `/connectors/thunder/instances/${encodeURIComponent(key)}/delete`, force ? { force } : {}),
    thunderKeep: (mcpUrl, key, hours) => thunderRequest<{ instance: ThunderInstance }>(mcpUrl, 'POST', `/connectors/thunder/instances/${encodeURIComponent(key)}/keep`, { hours }),
    thunderUnprotect: (mcpUrl, key) => thunderRequest<{ instance: ThunderInstance }>(mcpUrl, 'POST', `/connectors/thunder/instances/${encodeURIComponent(key)}/keep`, { protect_hours: 0 }),
    thunderPorts: (mcpUrl, key, body) => thunderRequest<{ instance: ThunderInstance }>(mcpUrl, 'POST', `/connectors/thunder/instances/${encodeURIComponent(key)}/ports`, body),
    thunderDrive: (mcpUrl, key, body) => thunderRequest<{ drive: ThunderDrive }>(mcpUrl, 'POST', `/connectors/thunder/instances/${encodeURIComponent(key)}/drive`, body),
    thunderSnapshot: (mcpUrl, instance, name) => thunderRequest<{ snapshot: ThunderSnapshot }>(mcpUrl, 'POST', '/connectors/thunder/snapshots', { instance, name }),
    thunderDeleteSnapshot: (mcpUrl, id) => thunderRequest<{ deleted: boolean }>(mcpUrl, 'POST', `/connectors/thunder/snapshots/${encodeURIComponent(id)}/delete`),
    thunderStopSandbox: (mcpUrl, id) => thunderRequest<{ stopped: boolean }>(mcpUrl, 'POST', `/connectors/thunder/sandboxes/${encodeURIComponent(id)}/stop`),
    thunderCreditAlert: (mcpUrl, amountCents) => thunderRequest<{ alert: ThunderCreditAlert | null }>(mcpUrl, 'PUT', '/connectors/thunder/credit-alert', { amount_cents: amountCents }),
    thunderPortal: (mcpUrl, what) => thunderRequest<{ portal: ThunderPortal }>(mcpUrl, 'POST', `/connectors/thunder/portal/${what}`),
    thunderBalance: (mcpUrl, usd) => thunderRequest<{ balance: ThunderBalance | null }>(mcpUrl, 'PUT', '/connectors/thunder/balance', { usd }),
    restartService: async (mcpUrl) => {
      // Opened through the tunnel, the page cannot reach the gateway port of the
      // machine the service runs on; the tunnel's proxy restarts it instead.
      const local = ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
      const target = local ? `${new URL(mcpUrl).origin}/restart` : '/_gateway/restart';
      const response = await fetch(target, { method: 'POST', headers: { 'x-acm-admin-token': token } });
      if (!response.ok) {
        throw new ApiError(response.status === 401 ? 'ADMIN_REQUIRED' : 'RESTART_FAILED', `the service answered ${response.status}`, response.status, {});
      }
    },
  };
}

/**
 * Follows the committed-event stream, starting after `after`. Resolves when the
 * server closes the stream and rejects on a transport or authorization error;
 * the caller reconnects with the last event id it received.
 */
export async function followEvents(
  token: string,
  after: number,
  onEvent: (event: EventRecord) => void,
  onOpen: () => void,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch('/api/v1/events', {
    headers: { accept: 'text/event-stream', 'x-acm-admin-token': token, 'last-event-id': String(after) },
    signal,
  });
  if (!response.ok || response.body === null) {
    throw new ApiError(response.status === 401 ? 'ADMIN_REQUIRED' : 'STREAM_FAILED', `event stream returned ${response.status}`, response.status, {});
  }
  onOpen();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return;
    }
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = frame.split('\n').find((line) => line.startsWith('data: '));
      if (data !== undefined) {
        onEvent(JSON.parse(data.slice('data: '.length)) as EventRecord);
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
}
