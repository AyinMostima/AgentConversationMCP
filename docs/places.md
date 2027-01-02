# Working Folders and Cleanup

AGORA maintains a unified register of local and cloud folders used by agent sessions, recording owner, purpose, retention period, and cleanup eligibility. Enforcement runs through three components: client pre-tool hooks, the `place` MCP tool, and a one-minute gateway scan. File deletion occurs exclusively through explicit cleanup commands after verification.

- [Session lifecycle](#session-lifecycle)
- [Three enforcement gates](#three-enforcement-gates)
- [Rules and modes](#rules-and-modes)
- [Protected paths](#protected-paths)
- [Tracked scope](#tracked-scope)
- [Settings authority and change log](#settings-authority-and-change-log)
- [Ten-point cleanup verification](#ten-point-cleanup-verification)
- [Old conversations, caches, and closed folders](#old-conversations-caches-and-closed-folders)
- [Write activity](#write-activity)
- [Background programs](#background-programs)
- [Background task pacing](#background-task-pacing)
- [Backups](#backups)
- [Cloud storage rules](#cloud-storage-rules)
- [Client hook coverage](#client-hook-coverage)
- [Failure behavior](#failure-behavior)
- [Adopting pre-existing folders and keep lists](#adopting-pre-existing-folders-and-keep-lists)
- [Files and environment variables](#files-and-environment-variables)

## Session lifecycle

| Stage | Call | Behavior |
| --- | --- | --- |
| Open | `place open {project, task}` | Creates `<work root>\<project>\<task>\` containing `code`, `tmp`, `out`, and `PLACE.json`, plus PowerShell and Bash snippets that redirect `TEMP`, caches, and bytecode into the folder. Passing `repo` and `branch` creates a Git worktree inside `code`. |
| Delegate | `place child {place, name}` | Creates a nested subfolder for a sub-agent or worker and returns its ID and path for inclusion in the task prompt. |
| Back up | `place backup {path}` | Records the Git commit hash for committed files. For uncommitted directories, uploads one latest snapshot to B2 and verifies checksums before removing the previous snapshot. |
| Supersede | `place supersede {new, old, evidence}` | Verifies that new outputs exist and the named evidence file is at least as recent, then queues the replaced folder for verification and cleanup. Superseded `final` and `support` outputs wait for operator approval. |
| Finalize | `place open {location, kind: "final"}` | Locks the folder as read-only with file checksums. `place revise {path, reason}` opens a declared revision window, and `{done: true}` reseals it. |
| Close | `place close {place, keep, copies, rebuild}` | Clears caches and rebuildable files immediately, then returns a cleanup plan for remaining contents. |
| Clean | `place plan {path}`, then `place clean {plan}` | Runs ten safety checks during plan creation and repeats all ten at execution time. |

Paths in `keep`, `copies`, and `rebuild` accept either folder-relative paths (`out/fig.csv`) or full paths. Any nonexistent or out-of-folder path causes the call to fail immediately so declared retention entries remain unambiguous. Declared `keep` entries carry forward into subsequent plans, including plans targeting parent folders; passing `keep: []`, `copies: []`, or `rebuild: []` on `close` clears the corresponding list, and entries pointing to already deleted files drop automatically.

Command-line access follows the same operations: `node src\mcp\cli.mjs place <op> key=value ...`.

Default retention schedules vary by folder kind. `final` and `support` folders stay indefinitely. `work`, `worktree`, and `task` folders expire after 14 days, `backup` and `env` after 30 days, `trial` after 7 days, and `cache` after 3 days. Reaching an expiration date sends one review prompt to the folder owner while leaving files untouched.

## Three enforcement gates

1. **Pre-tool hooks.** Client hooks (`PreToolUse` and equivalents) inspect shell commands and file-write calls against the local rules cache in roughly 35 ms beyond Node startup.
2. **Worker launch checks.** Sub-agents and CLI workers launched without an assigned folder are logged; clients that allow task-prompt rewriting automatically inject an opened child folder.
3. **One-minute shallow scans.** The gateway scans the top level of configured drives, projects, and work roots each minute to attribute new folders and notify their owning windows. Unclaimed entries surface in the console. Each round also resumes interrupted cleanups, verifies checksums on `final` folders, and checks free disk space.

## Rules and modes

Each rule runs in `off`, `record`, `warn`, or `deny` mode under **Folders > Rules**. Disabling **Rules active** switches every rule to record-only mode.

| Rule | Default mode | Scope |
| --- | --- | --- |
| `root` | deny | Creating entries at a drive root or at the [cloud top level](#cloud-storage-rules) |
| `protected` | deny | Deleting or moving a protected path |
| `project-root` | record | Temporary folders or renamed copies placed at a project root |
| `bash-path` | record | Unquoted `D:\x`, `D:name`, or `> NUL` patterns in Bash |
| `launch` | record | Launching `codex`, `agy`, or `grok` without an open working folder |
| `bulk-delete` | record | Recursive deletion outside the caller's own registered folders |
| `final` | record | Modifying a `final` folder without calling `place revise` |
| `subagent` | record | Launching a sub-agent without an assigned folder |
| `area` | record | Creating a working folder outside configured work areas |
| `read-only` | deny | Writing inside a folder marked [Read-only](#tracked-scope) |
| `schedule` | record | Unregistered scheduled tasks touching tracked directories |
| `cloud-path` | record | Duplicate bucket names or sibling paths beside configured cloud top folders |
| `cloud-class` | warn | Writing to a cloud folder absent from the configured allowlist (see [Cloud storage rules](#cloud-storage-rules)) |

All rules except `root`, `protected`, and `read-only` apply exclusively within registered projects. Commands whose target path cannot be parsed statically log as uncertain and proceed unimpeded.

## Protected paths

| Level | Protection scope |
| --- | --- |
| `all` | Blocks edits, moves, and deletions (credentials, sign-in stores, sealed datasets) |
| `final` | Blocks deletions and moves; overwrites fall under the `final` revision rule |
| `keep` | Blocks deletions and moves; in-place edits remain permitted |
| `tree` | Blocks whole-folder deletion, moves, and recursive deletion inside the tree |

Registered `final` places inherit level `final`, and `support` places inherit level `keep` for all sessions, including during active revisions until the operator approves removal of the superseded version. Prior to recursive deletions, hooks scan up to four levels deep (1,500 entries, 60 ms budget) for sealed datasets and Git repositories; deeper nested entries are caught by `place clean`.

### Releasing and setting protection

Keep lists protect entire directories across old and new versions. Sessions can release specific paths named by the user or append new protection rules:

```
place config {"unprotect": ["<path>\\final\\export_0718"], "user_said": "the old export may go"}
place config {"protect": ["<path>\\final\\export_0801"], "reason": "submitted version", "level": "final"}
```

| Target path | Behavior of `unprotect` |
| --- | --- |
| Local file or folder inside a protected tree, or an entire `keep` entry in the keep list | Releases immediately for 3 days across all sessions, recording the quoted user instruction in the change log |
| Whole `final` or `tree` entry, custom operator-protected entry, or cloud path | Queues under **Folders > Settings requests** for operator approval |
| Level `all`, built-in paths, Git data, project and work roots, registered `final` places, or folders holding separately protected descendants | Refused immediately with reason |

Each temporary release binds strictly to the protection entries active at approval time and the existing file or folder instance. Newly added rules, elevated protection levels, or recreated paths under the same name inherit full protection automatically, and renewing a release requires a fresh call. For the requesting session, a release also resolves ownership for an unregistered folder. `place plan` and `place clean` still enforce all remaining verification checks, so sole-copy files require `place backup` or console approval. **Folders > Released folders** lists active releases alongside their quoted rationale, and **Protect** revokes a release immediately. Calling `protect` takes effect immediately from any session.

Built-in rules live in `src\mcp\place-policy.mjs`. Operators extend the list in the console; sessions may append paths while permanent removal from the list remains operator-only. Remote Zenodo records and GitHub branches have no delete path.

## Tracked scope

AGORA scopes disk inspection strictly to operator-selected drives and folders under **Folders > Tracked scope**, with configured work areas and projects included automatically.

- **Read & write**: New folders inside the area satisfy the `area` rule, while drive-root restrictions remain active.
- **Read-only**: Hooks block writes, moves, and deletions under the `read-only` rule except inside a working folder registered to the active session. The nearest configured ancestor determines the effective mode, allowing a writable subfolder inside a read-only tree.

`acm-core survey` measures only names, byte sizes, and timestamps at low process priority, one folder at a time. Directories re-scan one day after new writes, weekly when idle, or on manual **Scan** requests. Drives outside tracked scope report free space only. Opening a folder in the console displays directory names immediately alongside the latest recorded sizes; paths protected at level `all` stay closed to browsing.

## Settings authority and change log

| Role | Permitted changes |
| --- | --- |
| Operator | Full configuration access in the console |
| Schedulers (`schedulers`, initially Claude; bound by application or pinned window ID) | Immediate edits to retention days, manifest thresholds, low-space alerts, additional projects/work areas/scope entries, additional protected paths, `record`/`warn` rule toggles, and program load thresholds |
| All other sessions | Submit proposals via `place config {set, reason}`; a scheduler or operator approves or rejects, and the caller receives the decision |

Operator-only controls cover removing or weakening protected paths, modifying `root`/`protected`/`read-only`, disabling rules or toggling record-only mode, granting write access to an entire drive or read-only folder, lowering the quiet window below 24 hours, changing old-item cleanup authority, and enabling automatic process termination. Session requests for these fields route directly to the console **Settings requests** queue.

Every change validates path existence, numeric bounds, and current state before taking effect. All edits and requests append to `<data-dir>\places\config-log.jsonl` with actor, timestamp, rationale, previous value, and new value, supporting one-click revert in the console when no subsequent edit touches the same field.

Inspect settings with `place config {}` or `{show: ["days"]}`, and resolve requests with `{grant: "req_..."}`, `{refuse, reason}`, or `{withdraw}`. List updates operate per item: `{set: {areas: [{path, mode}]}}` adds or updates an entry, and `{path, remove: true}` deletes it.

## Ten-point cleanup verification

| # | Verification check | Override authority |
| --- | --- | --- |
| 1 | Folder ownership verified and lifecycle closed | Operator |
| 2 | Path and ancestors free of protected rules; path resolves directly without symlinks | None |
| 3 | Free of other sessions' places, `final` results, lock files (including zero-byte locks), and dependent worktrees | None |
| 4 | Free of active processes, active jobs, and writes within the past 24 hours | None |
| 5 | Unreferenced by scripts or reports belonging to finished work | None |
| 6 | Git commits pushed to a branch or remote with zero uncommitted changes | None |
| 7 | Every file is rebuildable or duplicated elsewhere with matching checksum in a distinct file | Operator |
| 8 | Folder is distinct from backup copies relied on by another cleanup | None |
| 9 | Symlinks unlink without descending; hard links count separately | — |
| 10 | Directory contents unchanged since plan creation | Generate new plan |

`place clean` accepts only a plan ID. Folders reaching 1 GB or 5,000 files generate a CSV manifest and human-readable summary alongside the plan. Operator-gated plans wait in the console **Pending approval** list until explicitly approved. Local removals first rename the folder beside its original path before deleting, ensuring interrupted cleanups resume cleanly without leaving half-deleted trees under the active path. Resumed cleanups re-verify contents against the recorded list and retain newly added files. Backup copies verified by check 7 are locked against deletion before removal begins.

Check 5 relies on a background reference index built from project scripts, tables, and reports. Initial indexing takes several minutes; subsequent updates scan only changed files and deduplicate shared worktree contents. Temporary directories (`tmp`, `temp`, `pytest-of-...`) skip scanning unless they hold `final` outputs. Cleanup defers whenever the reference index is absent, older than 15 minutes, mismatched with current project settings, or blocked by unreadable finished-work files or scheduled-task definitions. Dynamically assembled string paths in scripts fall outside static reference indexing.

Console approvals apply strictly to the previewed snapshot; any subsequent change aborts removal and refreshes the list. Approved cleanups run in the background (up to four concurrent B2 folders, three concurrent Drive folders, and sequential execution for local and supercomputer targets), preventing simultaneous operations on nested paths. Progress and per-folder hold reasons render live in the console. Clicking **Keep** or adding a protection rule stops an item right up until its first file is unlinked.

Large session-initiated removals return within 90 seconds while continuing in the background; repeating the same call polls progress and final status across restarts without launching duplicate runs. Each plan executes once. Direct B2 removals require a prior preview call (without `yes`) from the same window and delete exclusively the previewed file set while blocking bucket or key switches until complete. Empty Drive folders remain active until Drive confirms absence on post-removal verification.

## Old conversations, caches, and closed folders

Twice daily and on manual **Rescan**, a dedicated worker inventories old conversation logs from Claude, Codex, Antigravity, and Grok alongside program caches, replaced editor extensions, closed local folders, and finished cloud runs. Every deletion requires prior operator authorization, either per request, by granting AI authority for a group, or by enabling daily automatic cleanup.

| Group | Contents | Default retention | Default authority |
| --- | --- | --- | --- |
| `claude-tasks`, `codex-tasks`, `agy-tasks`, `grok-tasks` | Sub-agent and CLI worker transcripts | 30 days | Operator |
| `claude-talks`, `codex-talks`, `agy-talks`, `grok-talks` | Personal operator conversations | 90 days | Operator |
| `caches`, `extensions` | Program caches and superseded editor extensions | 0, 7 days | Operator |
| `logs` | Daily grouped logs and crash dumps from Claude, Codex, Grok, Antigravity, Cockpit Tools, and npm | 14 days | Operator |
| `folders` | Closed local working folders | 14 days | Operator |
| `cloud-runs`, `cloud-folders` | Completed cloud run folders; closed B2 and Drive places | 7, 14 days | Operator |

Each group exposes configurable retention days and cleanup authority (`operator`, `ai`, or `auto`). Under `ai`, sessions clear expired entries via `place old {group, clean: true}`; under `operator`, the same call queues an approval card in the console. Session-initiated cleanup of personal conversations (`*-talks`) requires explicit item IDs (`ids`).

Enabling `auto` schedules one daily cleanup pass using the full verification pipeline and CSV audit log. Hard safety floors preserve items used within 3 days (tasks and logs), 14 days (personal conversations), or 7 days (all other groups) regardless of configured retention days. Daily passes defer until reference indexing finishes and host load drops below high-load thresholds. Only the operator can enable `auto`.

Log cleanup matches explicit log directories and filenames (`x.log`, rotated `x.log.1`, dated `x.log.2026-12-01`, `x.log.1.gz`), re-checking every listed file right before removal to retain newly modified files, symlinked paths, and open file handles. Active shell logs used by Claude stay excluded from the inventory.

Task vs. personal conversation classification relies on native client metadata (Codex thread index, Claude `entrypoint` and `subagents`, Antigravity nesting depth and parent ID, Grok `session_kind`). Antigravity CLI sessions classify as tasks only when executed as single-turn non-interactive invocations. Unmarked Claude records default to personal conversations; ambiguous records in other clients count in totals and stay excluded from cleanup offers.

Cleanup removes only application-owned transcript files (Claude records, titles, and tool-result text; Antigravity session records), preserving companion images, documents, reports, and independently tracked sub-agent sessions.

Right before deleting an entry, AGORA re-validates expected parent path, absence of symlinks, unchanged file metadata, inactivity across the session and its sub-agents, zero open handles, absence of console **Keep** or pin flags, and zero references from finished work. Unreadable client indices or reference files halt removal for safety. Console **Keep** markers propagate to enclosing directories across all cleanup paths. Staging renames each target beside itself (`*.acm-clean-<order>`) so Windows rejects open files automatically; interrupted orders resume on restart by re-verifying staged items and restoring any unverified entries first without overwriting new files. Orders older than 24 hours stop starting new work.

Queued orders re-check authority, retention age, and finished-work references upon launch. Folders and cloud runs run through the [ten-point cleanup verification](#ten-point-cleanup-verification) inside-out; folders containing sole-copy files route individually to operator approval. Run folders clean as a single unit. Every cleanup writes an itemized audit table to `<data-dir>\places\old\<order>.csv`. Source applications may keep stale empty titles in their own history lists after deletion.

## Write activity

Client hooks log one compact record per write, create, move, delete, or build event (client, window, directory, operation counts, and tool name, excluding prompts and full command strings). The gateway aggregates records daily by directory and joins them with the folder register, active processes, cloud jobs, and scheduled tasks under **Folders > Write activity**, paired with **Disk usage** and **Pending review**. Sessions query write provenance via `place where {path}` (owner, writers, active processes), `place where` (caller's own writes), and `place list {todo: true}` (leftover folders). Writing into another window's directory triggers a one-time advisory notice without blocking execution. Write records retain for 365 days and export to CSV.

Expanding any directory reveals recent file edits, disk size, recent writers, and active processes. Enabling **Track growth** samples directory size every 10 minutes (up to 20 tracked folders; inactive folders detach after 14 days) to plot growth trends.

## Background programs

`acm-core programs` samples CPU, GPU, and memory every minute and attributes processes to owning sessions via process-tree lineage and session environment markers, recording only executable and script names.

| State | Trigger condition | Automatic action |
| --- | --- | --- |
| High load | 40% CPU or 60% GPU for 10 minutes (one-fourth threshold under host saturation), or 30% memory | Lowers process priority and sends one cloud-offload notice to the owning window |
| Sustained full core | Near-full single CPU core for 3 hours with no 90-second pause | Prompts the owning window once with cumulative I/O stats to verify progress |
| Stalled | Owning conversation ended with zero CPU and disk activity for 2 hours | Auto-terminates when all strict criteria below hold; otherwise flags in console |
| Long idle | Owning conversation remains open with zero activity for 2 hours | Sends one advisory notice when holding at least 500 MB RAM or 300 MB VRAM |

**Immediate priority yield under load.** Once host CPU reaches within 15 percentage points of the high-load threshold, session-launched processes using at least half a core drop to lower priority and share a configurable CPU affinity cap (default 85%, range 25%–100%). Remaining capacity stays reserved for desktop interactivity so parallel builds keep the host responsive. Child processes inherit the lowered priority, and checks tighten to every 15 seconds while load stays high. Yielding activates when **High-load action** is set to **Lower priority**, excluding windowed apps, application helpers, exempted programs, AGORA processes, and processes with custom CPU affinity. Yield events record as `gave way`, and AGORA-launched sessions start at lowered priority automatically.

Automatic termination targets strictly orphaned script processes (shells, Python, Node, and similar interpreters) with zero listening sockets, zero visible windows, zero active timers, at least 500 MB RAM or 300 MB VRAM, two hours of conversation silence, and confirmation on a fresh check right before termination. Smaller processes stay listed for manual review. Sub-processes belonging to another active conversation remain untouched. System sleep intervals exclude from idle timers, and automation waits until operator settings load.

Thresholds and actions live under **Running > Background programs > Thresholds & actions**. Automatic termination defaults on for stalled script orphans and switches off under **Notify only**; enabling automatic termination remains operator-only. Exempting a program persists across restarts in the same directory. System services, AI client apps, and AGORA processes remain excluded from termination; external apps surface for polite close requests (**Request close**).

Sessions inspect and manage their own processes via `place programs {}`, `{end: id}`, and `{keep: id}`; schedulers manage across sessions. Ownership binds to session and window IDs, and another session's exemption blocks termination. `running_load` reports available `cores_free` for parallel build sizing. All program actions log to `<data-dir>\places\programs-log.jsonl`.

## Background task pacing

Directory scans, expired-item inventories, reference indexing, output verification, and cleanups share CPU and memory with interactive work. AGORA serializes these internal jobs through [pace.mjs](../src/mcp/pace.mjs), prioritizing operator actions and active sessions.

Every 10 seconds, AGORA evaluates 30-second mean CPU and free memory. The host enters high load above 85% CPU or below 8 GB free RAM (capped at 15% of installed RAM), configurable under **Running > Background programs**. Commit-limit headroom also applies: falling below 12%, 8%, or 4% remaining commit capacity marks memory short, full, or at limit. Load escalation applies immediately; recovery requires 30 seconds of sustained headroom.

| Priority class | Tasks | Under high load | At memory limit | Maximum deferral |
| --- | --- | --- | --- | --- |
| `asked` | Interactive requests (scans, listings, cleanups; up to 2 concurrent) | Runs | Waits | 1 min (5 min when memory short) |
| `turn` | Urgent-message conversation wakes | Runs | Waits | 2 min (15 min when memory short) |
| `due` | Interrupted cleanup resumes and result checks | Waits | Waits | 30 min (2 h when memory short) |
| `upkeep` | Routine sizing, surveys, inventories, reference scans, daily auto-cleanup | Waits | Waits | 6 h (24 h when memory short) |

Deferred tasks run FIFO by longest wait as soon as capacity clears, preventing recurring one-minute jobs from starving older work. Interactive requests promote matching deferred tasks immediately, and deferrals preserve every verification step. The **Running** page displays AGORA's own CPU/RAM overhead and deferred queue, while `running_load` exposes host load state to sessions.

Additional footprint controls keep overhead low: a single persistent worker handles program sampling, process lists share across concurrent callers, unchanged directory scans back off up to once daily, reference indexing runs in memory-bounded chunks on demand or twice daily, service logs rotate on startup past 4 MB, and hook logs rotate past 2 MB.

## Backups

Backups follow a single-latest-copy model. AGORA uploads the new snapshot, verifies checksums, compares total size against the prior snapshot (rejecting >50% shrinkage unless `accept_smaller` is set), and deletes the older copy only after verification succeeds—unless pinned with `place keep` (up to 10 years, prompting for review on expiry). Uploads snapshot the exact previewed file list, excluding files added mid-transfer. Any failure removes the partial upload and keeps the prior copy intact. Files containing credentials skip upload and record path-only placeholders; inside config files (`.env`, `config.toml`, `settings.json`, `mcp.json`), key-like field names trigger credential detection regardless of value format.

Backups reaching 1 GB or 5,000 files preview size, destination, largest files, replaced copy, and opaque archive count on the first call, requiring `yes: true` to execute. Unknown parameters return an error immediately without performing work. Aborted B2 multipart uploads purge immediately after failure and daily under `90_ARCHIVE/backup` by upload ID while leaving completed snapshots intact.

## Cloud storage rules

`compute_exec` runs accept `purpose`, `keep` (`final`, `support`, `trial`), `supersedes`, and `clean_when_done`. Runs without `keep` default to 7-day trials. Automatic work-folder cleanup at run completion runs only when requested at launch and after checksum verification of outputs. Before uploading to Drive, AGORA inspects folder permissions and blocks public link-shared folders unless `public: true` is passed. Drive deletions move to Trash (30-day recovery); B2 and supercomputer deletions are permanent and flagged as such in plans. Cloud top levels mirror drive roots: the bucket root, Drive root, configured `cloud_tops`, and supercomputer home directories. Calls to `compute_exec`, `b2_call`, `hpc_call`, or `colab_call` that would create top-level entries fail with guidance to the proper subfolder while writes to existing folders proceed. Inspection covers explicit arguments and inline commands; if cloud listing times out after 15 seconds, the call continues. Batch job lists validate independently so one rejected job leaves valid siblings unaffected.

Direct cloud deletions (`b2_call remove`, `compute_exec clean`, `hpc_call files` delete/move) query the folder register first. Registered places route through `place plan` and `place clean` (`BY_PLACE`); kept, protected, `final`, or backup-basis targets block immediately (`STAYS`). Unregistered targets proceed normally, and register unavailability halts deletion. Console supercomputer deletes and moves run the same checks across resolved symlinks, treating multiple cluster accounts as views of the same underlying storage. External script files, variable-constructed paths, and non-AGORA clients fall outside call inspection, while host `rclone` commands log under `cloud-path`.

Because B2 deletions are permanent, every bucket removal (session or **B2** console page) compares target files against the matching Google Drive path first. The preview reports the count of B2-only files (`only_copy`, counting mismatched or unverified checksums as distinct), and execution requires echoing that exact count alongside confirmation. Listing queries B2 directly in 1–2 seconds for thousands of files and falls back to `rclone` when needed, ignoring sender-supplied `unverified:` hashes. Pre-removal re-reads abort on any file change or bucket switch. Active Drive transfer queues match by storage location and hold pending folders automatically. Confirmed files delete 16 in parallel. Incomplete listings and nested sealed datasets block removal; during Drive outages, only console operator actions can proceed. Active B2 removals lock that path from serving as a backup copy for parallel cleanups.

Unowned bucket folders growing past 50 GB or appearing above 1 GB are reported and registered automatically with a provisional kind: `work` under raw and staged trees (`10_RAW`, `20_STAGED`), allowing verified subfolders to clear once Drive holds matching copies, and `support` elsewhere. Claiming the folder sets its final kind once via `place claim {place, kind}` (`work`, `trial`, `cache`, or `support`), while whole-folder removal remains operator-approved. Empty verified run outputs do not hold a folder open. B2's removal log (`<data-dir>\b2\removed.json`, retaining the last 2,000 entries) records `same_on: "drive"` when Drive confirmed matching files at the same path, `only_copy` for unverified or B2-only counts, and the `plan` ID for plan-based cleanups.

**Cloud folder allowlist (`cloud_classes`).** Operators can point `cloud_classes` to a local unprotected `.csv` file (up to 1 MB) with columns `path`, `stores` (`drive`, `b2`, or both), and `status` (`active` entries allow writes) defining valid first- and second-level cloud folders. `b2_call`, `hpc_call`, `compute_exec`, `colab_call`, and host `rclone` commands check each destination store against the list. Unlisted targets receive the nearest valid path in `path_note` under `warn` mode, or block under `deny` mode. Existing data remains readable. AGORA reloads the file on change, retains the last valid table if a read fails, and skips allowlist checks when unset.

## Client hook coverage

Verified with live non-destructive probes unless noted.

| Client | Shell | File writes | Sub-agents | Limitations |
| --- | --- | --- | --- | --- |
| Claude Desktop | Blocked (including bypass mode and sub-agents) | Blocked | Blocked or assigned a folder | Internal actions inside executed scripts |
| Codex (`codex exec` and Desktop) | Blocked (including full access) | Blocked (`apply_patch`) | Prompt immutable; prepends folder context | Sub-agent tool calls unverified; built-in `node_repl` JS tool uncovered. New or updated hooks require one-time approval in Codex **Settings > Hooks**. Alternate `CODEX_HOME` profiles use that folder's own hooks. |
| Grok Build | Blocked | Blocked | Blocked | Internal actions inside executed scripts |
| Antigravity | Blocked | Blocked | Blocked | Internal actions inside executed scripts |
| Scheduled tasks, manual scripts, interactive shells | — | — | — | Covered by one-minute shallow scans |

Hooks parse shell command text including `find`, `git`, `rclone`, archive tools, and inline Python/Node snippets, reading folder-related environment variables only. External script files remain unparsed, and ambiguous paths log without blocking. Every client allows a call to proceed if its hook errors or times out, which the one-minute scan catches.

## Failure behavior

- **Service stopped or rules cache older than 200 seconds**: `root` and `protected` continue blocking from the local rules cache; remaining rules log and pass.
- **Missing or corrupt local rules cache**: Built-in `root` and `protected` rules enforce directly.
- **Hook runtime failure**: Tool call proceeds without interruption.
- **Unreadable process list, Git status, Drive, or B2 state**: Affected verification check fails and deletion halts.

## Adopting pre-existing folders and keep lists

On its first scan, the service registers existing top-level drive roots, worktrees, `_coordination`, and bucket directories as *Pre-existing*, requiring operator approval before removal. Import existing keep lists or worktree ledgers via CLI:

```powershell
node scripts\place-import.mjs --keep <KEEP_LIST.csv>                                  # preview protected paths
node scripts\place-import.mjs --keep <KEEP_LIST.csv> --yes
node scripts\place-import.mjs --ledger <worktrees.csv> --owner <window> --under <folder> --yes
```

Browse and filter large keep lists under **Folders > Settings > Protection > Keep list**. Releasing an individual path records an undoable entry under **Changes** and remains operator-only.

### Release lists

Keep lists often protect entire cloud directories containing intermediate artifacts alongside deliverables. To clear a bounded subset, a session submits a CSV manifest for single-step operator approval:

```
place config {"release": "<path>\\list.csv", "reason": "checkpoints of finished runs"}
```

Required columns are `store` (`b2` or `drive`), `path`, `bytes`, and `files`. Folder entries end with `/` and specify their file count in `files`; single-file entries leave `files` blank. Optional columns `paper`, `kind`, `what`, `stays_elsewhere`, `evidence`, and `rebuild` populate the operator review view, while rows carrying a value in `wait_for` are deferred automatically. Each CSV accepts up to 10,000 rows.

1. **Validation on submission.** Every path must sit at least two levels below a cloud top folder. Rows targeting sealed datasets, operator-kept items, custom or built-in protected paths, registered/kept/`final` places, active folders owned by other windows, or files referenced by finished work are excluded with reasons. Excluding any child row excludes its enclosing folder row as well. Tables and notes located in the same `_coordination` directory as the CSV count as sorting notes.
2. **Operator review.** **Folders > Release lists** groups eligible items by paper, kind, and run. The operator approves the list in full, excludes selected groups, or rejects it. Approvals stay valid for 14 days while keeping all protection rules intact and all unlisted paths protected.
3. **Verified background removal.** Either the submitting window (`place clean {"release": "rel_..."}`) or the operator starts execution. Each item re-verifies immediately prior to deletion, retaining items whose type, size, or file count changed, items modified after list creation, paths touched by active jobs, and Drive paths with duplicate sibling names. B2 deletions remove all object versions permanently; Drive deletions move items to Trash for 30 days.
4. **Audit log and recovery.** `<data-dir>\places\releases\<id>.csv` logs per-item outcomes and hold reasons. Execution can stop at any point, pauses after three consecutive errors, and resumes automatically after a service restart.

## Files and environment variables

| Purpose | Path or variable |
| --- | --- |
| Folder register and audit history | `<data-dir>\acm.db` |
| Local rules snapshot read by hooks | `<data-dir>\places\rules.json` |
| Hook audit log (rule, action, path, window) | `<data-dir>\logs\places.jsonl` |
| Cleanup plans and CSV manifests | `<data-dir>\places\plans` |
| Daily folder write ledgers | `<data-dir>\places\ledger` |
| Expired-item inventories, keep flags, and cleanup CSVs | `<data-dir>\places\old` |
| Release lists, items, and outcomes | `<data-dir>\places\releases` |
| Tracked-scope sizes and growth history | `<data-dir>\places\survey`, `follow.json` |
| Pending settings requests and change log | `<data-dir>\places\config.json`, `config-log.jsonl` |
| Background program state, exemptions, and action log | `<data-dir>\places\programs.json`, `programs-log.jsonl` |
| Finished-work reference index (check 5) | `<data-dir>\places\refs.json`, `refs.json.seen` |
| `ACM_PLACES=off` | Disables one-minute folder scans |
| `ACM_PROGRAMS=off` | Disables background program monitoring |
| `ACM_PLACES_INTERVAL_MS` | Scan interval in milliseconds (default `60000`) |
