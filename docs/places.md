# Working Folders and Cleanup

AGORA keeps one register of every folder agents work in, on this computer and in the cloud: whose it is, what it is for, until when, and what may go. The rules are carried out by programs: a hook in each client, one MCP tool, and a round in the gateway every minute. Nothing is removed by the rounds or by the hook.

- [What a session does](#what-a-session-does)
- [Three gates](#three-gates)
- [Rules and modes](#rules-and-modes)
- [What is protected](#what-is-protected)
- [Removing: ten checks](#removing-ten-checks)
- [Old conversations, caches and what is over](#old-conversations-caches-and-what-is-over)
- [Who writes where](#who-writes-where)
- [Backups](#backups)
- [The cloud](#the-cloud)
- [What each client can be stopped from](#what-each-client-can-be-stopped-from)
- [When something fails](#when-something-fails)
- [Taking over what was there before](#taking-over-what-was-there-before)
- [Files and settings](#files-and-settings)

## What a session does

| Step | Call | What happens |
| --- | --- | --- |
| Begin | `place open {project, task}` | A folder `<work root>\<project>\<task>\` with `code`, `tmp`, `out` and `PLACE.json`, and lines for PowerShell and Bash that send TEMP, caches and bytecode there. With `repo` and `branch`: a worktree in `code` |
| Hand work on | `place child {place, name}` | A new folder below it for a sub-agent or worker; its id and path go into the task text |
| Keep a copy | `place backup {path}` | Committed files: the commit id, no copy. Else one latest copy on B2, read back before the earlier one goes |
| Better results | `place supersede {new, old, evidence}` | Once the new ones are accepted, with the evidence file named, the old ones are checked and cleared. The new results must be there and the evidence not older than they are. Old `final` and `support` results wait for the operator |
| Finished results | `place open {location, kind: "final"}` | Read-only from then on, with a list of check values. `place revise {path, reason}` opens them for a new version, `{done: true}` closes them |
| End | `place close {place, keep, copies, rebuild}` | Caches go at once; what can be made again goes; the rest comes back as a plan |
| Clear | `place plan {path}`, then `place clean {plan}` | Ten checks for the plan, and the same ten again at the moment of removal |

In `keep`, `copies` and `rebuild` a file is named below its folder (`out/fig.csv`) or in full. A name that is in none of the folders, or not there, is refused before anything is touched: passed over in silence, it would mean that what was to stay goes. What was said to stay holds for every later plan, also for one of a folder around it; `close` with `keep: []` takes it back; `copies: []` and `rebuild: []` do the same. What was said of files that are gone since counts no more.

The same from a shell: `node src\mcp\cli.mjs place <op> key=value …`.

Kinds: `final` and `support` stay. `work`, `worktree` and `task` are asked about after 14 days, `backup` and `env` after 30, `trial` after 7, `cache` after 3. Nothing goes because a date has come: the owner is asked, once.

## Three gates

1. **Before the act.** The client's own hook (`PreToolUse` and its like) looks at each command line and each file write. It takes about 35 ms more than starting Node and reads only the local copy of the rules.
2. **At the start of workers.** A sub-agent or a command-line worker that is not told its folder is noted, and, where the client lets the hook change the task, is given one.
3. **The round, every minute, shallow.** It looks at the first level of the drives, projects and work roots, says whose a new thing is, and tells that window. What nobody answers for is listed at the console. It also finishes removals that were broken off, compares finished results with their list, and watches the free room.

## Rules and modes

Each rule is `off`, `record`, `warn` or `deny`, set at **Folders → Rules**. The switch **Rules in force** makes all of them only record.

| Rule | Starts as | What it is about |
| --- | --- | --- |
| `root` | deny | something new in the root of a drive, or in the [first level of the cloud](#the-cloud) |
| `protected` | deny | removing or moving what is protected |
| `project-root` | record | a temporary folder or a renamed copy in a project's root |
| `bash-path` | record | `D:\x` without quotes in Bash, `D:name`, `> NUL` |
| `launch` | record | `codex`, `agy`, `grok` started where no open place is |
| `bulk-delete` | record | a recursive removal outside the caller's own places |
| `final` | record | writing into finished results without declaring a new version |
| `subagent` | record | a sub-agent that is not told its folder |
| `area` | record | a new working folder outside the work roots |
| `read-only` | deny | writing into a folder the operator named as [only read](#what-is-taken-in) |
| `schedule` | record | a scheduled task nobody registered |
| `cloud-path` | record | a bucket named twice, or something beside the folder that holds all |
| `cloud-class` | warn | a folder in the cloud that is not in the operator's list of them (see [The cloud](#the-cloud)) |

Every rule but `root`, `protected` and `read-only` applies to the registered projects only. A finding the command line leaves in doubt is recorded as unsure and never refused.

## What is protected

| Level | Meaning |
| --- | --- |
| `all` | nothing in it is removed, moved or overwritten (keys, sign-ins, sealed data) |
| `final` | nothing in it is removed or moved; writing over it comes under the rule `final` |
| `keep` | nothing in it is removed or moved; editing is ordinary work |
| `tree` | it is not removed or moved, and nothing in it is removed recursively |

Registered places of the kind `final` count as level `final`, those of the kind `support` as `keep`, for everybody and also while a new version is declared: the old one is superseded, and the operator lets it go. Before a recursive removal the hook also looks four levels down (1,500 names, 60 ms) for sealed data and for repositories; what lies deeper is found by `place clean`, not by the hook.

The built-in list is in `src/mcp/place-policy.mjs`. The operator adds to it at the console; a session can add to it and take nothing away, and there is no call that deletes a Zenodo record or a GitHub branch.

## What is taken in

AGORA does not look through the whole computer. At **Folders** the operator names drives and folders, each for writing or only for reading. The work roots and the registered projects belong to them without being named.

- **For writing**: a new folder there is no stray (rule `area`). The root of a drive stays clear all the same.
- **Only for reading**: making, changing, moving and removing there is refused by the hooks (rule `read-only`), except in a place the session holds. The nearest folder that was named decides, so one for writing can lie in one for reading.

Only these are counted: names, sizes and dates, never content, by `acm-core survey`, a process of its own with low priority, one folder at a time. They are counted again when something was written there and a day has passed, or after a week, or when the operator asks. Of every other drive only the free room is told. A folder the operator opens on the page shows its names at once, and sizes as they were counted last; **Count** looks at that one folder. Folders protected with level `all` are not entered.

## Settings, and who changes them

| Who | What |
| --- | --- |
| The operator | everything, at the console |
| Schedulers (`schedulers`, at first Claude; an application, or a window, which is known by its number from then on: another one of the same name is not meant) | what is a matter of weighing, at once: days, the size from which a list is written, free room, more projects, work roots and areas, more protection, rules between record and warn, limits for programs |
| Everybody else | asks: `place config {set, reason}`. A scheduler or the operator decides, and whoever asked is told |

Nobody but the operator takes a path out of the protected ones or lowers its level, touches `root`, `protected` and `read-only`, switches a rule off or all of them to record, opens a whole drive or something that is only read for writing (as an area, a work root or a project), puts weaker protection inside stronger, goes below 24 quiet hours, decides who clears old conversations, or has programs closed by themselves. Asked for by a session, this waits at the console.

Before a change is made, and again before a request is granted, it is checked: the folder is there, the value is within its bounds, and the settings are those of now. Every change and request is written to `<data-dir>\places\config-log.jsonl` with who, when, why, before and after, and can be taken back at the console as long as nothing has changed it since.

`place config {}` shows the settings, `{show: ["days"]}` some of them, `{grant: "req_…"}`, `{refuse, reason}` and `{withdraw}` settle a request. Lists take one entry at a time: `{set: {areas: [{path, mode}]}}` adds or changes it, `{path, remove: true}` takes it out.

## Removing: ten checks

| | Check | Who can let it pass |
| --- | --- | --- |
| 1 | whose it is, and that it is over | operator |
| 2 | nothing protected in, at or above it; the path leads through no link | nobody |
| 3 | no other's place, no finished results in it, no lock file (an empty one counts), no worktree hanging on it | nobody |
| 4 | no process, no job, nothing written in the last 24 hours | nobody |
| 5 | no script or report of finished work reads or names it | nobody |
| 6 | git: all commits on a branch or remote, nothing uncommitted | nobody |
| 7 | each file can be made again, or lies elsewhere with the same check value, in a file of its own and not the same one by another way | operator |
| 8 | it is not the copy for whose sake another one went | nobody |
| 9 | links are undone, never entered; hard links counted apart | – |
| 10 | nothing changed since the plan | a new plan |

`clean` takes the number of a plan, never a path or a pattern. From 1 GB or 5,000 files on, a written list (CSV, and one page to read) belongs to the plan. What only the operator may decide waits at the console: no answer is no consent. The folder is first renamed beside itself and then removed, so a removal that is broken off is finished later and never half done under the old name. Before it goes on after a break it compares what is there with what was written down; anything new stays and is told. The copies that stand in for what goes are reserved first: from then on they cannot be removed themselves.

For check 5 the folders that scripts, tables and reports of the projects name are collected beforehand by a program of its own: the first time takes some minutes, later ones read only what changed. Content that many worktrees of a repository share is read once. Folders named temporary (`tmp`, `temp`, `pytest-of-…`) are left out unless something finished lies in one. Nothing is removed, and the plan says why, as long as the list is not there, is older than 15 minutes, was made of other projects than there are now, or a file of finished work or the scheduled tasks could not be read. What it cannot see: a path that a program puts together from parts.

At the console the operator agrees to the list that was on the screen. When it has changed since, nothing goes and the new list is shown. The removal goes on in the background: up to four folders of the bucket and three of Drive side by side, for most of their time goes by waiting for an answer, and those of this computer or of the supercomputer one after the other. Two of which one lies in the other never go at the same time. The page shows which are being removed, how far it is, and why one stayed. What is said of a folder last is what counts, also while it is being looked at: until its first file goes, **Keep** holds it, and so does a path that is protected again; both are asked once more right before that.

A session that orders a large removal is answered after a minute and a half at the latest: the work goes on, and the same call says how far it is and in the end how it went, however often it is asked and also after a restart. That call never begins a second removal, for what lies there by then is not what was ordered away; a plan is carried out once, and a direct order for the bucket needs the same window's look at that folder of that bucket first (the call without `yes`), uses it up, and removes only the files that were seen then. While something is being removed from the bucket, no other bucket or key can be set. An empty folder of Drive counts as there; it is *gone* only when Drive says that there is no such folder, and after a removal Drive is asked.

## Old conversations, caches and what is over

Twice a day, and when the operator asks, a program of its own lists what Claude, Codex, Antigravity and Grok keep of earlier conversations, the caches of some programs, and, from the register, folders that are closed and runs that ended, here and in the cloud. Nothing of it goes before the operator said so: for each order, for all orders of a session, or once for a group that AGORA clears by itself.

| Group | What it is | Old after | Who may order it at first |
| --- | --- | --- | --- |
| `claude-tasks`, `codex-tasks`, `agy-tasks`, `grok-tasks` | what sub-agents and command-line workers left | 30 days | operator |
| `claude-talks`, `codex-talks`, `agy-talks`, `grok-talks` | the operator's own conversations | 90 days | operator |
| `caches`, `extensions` | caches; versions of an editor's extensions it no longer uses | 0, 7 days | operator |
| `logs` | what Claude, Codex, Grok, Antigravity, Cockpit Tools and npm wrote down about themselves, and crash dumps; one item for a day | 14 days | operator |
| `folders` | places on this computer that are closed | 14 days | operator |
| `cloud-runs`, `cloud-folders` | folders of runs that ended; places on B2 and Drive that are closed | 7, 14 days | operator |

For each group the operator sets the days and who decides (`by`): `operator`, `ai` or `auto`. Where AI decides, a session clears what is old with `place old {group, clean: true}`; elsewhere the same call puts it before the operator. The operator's own conversations go by name only (`ids`) when a session orders it.

`auto`: AGORA clears the group once a day, by the same checks as an order, and leaves the same table. Whatever number of days is set, what was used within 3 days (tasks, logs), 14 days (the operator's own conversations) or 7 days (the rest) stays. It waits until it is known what finished work names, and while the computer is full. Only the operator turns it on.

Of logs only files that are known as such by folder and name go (`x.log`, and what a program put aside: `x.log.1`, `x.log.2026-12-01`, `x.log.1.gz`), and of those only the ones that were in the list, unchanged, each looked at once more: one written in since stays, and so does one that came in later with an old date, one below a link, and one a program has open. The notes of a shell Claude goes on using are no logs and are not listed.

Tasks are told from conversations by what each program writes itself (Codex's thread index, Claude's `entrypoint` and `subagents`, Antigravity's nesting depth and parent, Grok's `session_kind`). In Antigravity's command line a conversation counts as a task only when it was asked once, in the call that began it; one that was written to again or typed by hand is the operator's own. A record of Claude without a mark counts as a conversation; of the others, one that cannot be told is counted and never offered.

Only files the programs wrote for themselves go, each known by its name: of Claude the record, its title and the texts of tool results, of Antigravity the records. Pictures, documents, reports and everything else beside them stay, and so do the sub-agents of a conversation, which are items of their own.

Right before it goes each one is looked at again. It stays when it is not where such a thing lies, a link is on the way, its files or their times changed since the list, it or one of its sub-agents was used again, a program has it open, the operator set it to stay, it or the conversation it belongs to is pinned, or a script or report of finished work names it. The programs' own lists and the marks to keep are read anew for each one, also when an order is carried on; a list that cannot be read keeps it. What belongs to a conversation used within the last day stays with it. A mark at the console also holds for the folder around it, by every way of removing. It is first renamed beside itself, which Windows refuses while a file in it is open, and then removed; an order that was broken off is carried on, each item looked at again; only what had been looked at where it was set aside is finished without that, each file of it known by its size, time and number on the disk; the rest is put back first. One that is a day old begins nothing more.

An order may wait for its turn, or for the next start of AGORA. When it begins it is asked about anew: whether it is still for the one who gave it to decide, old enough by the days and the clock as they are now, and, after ten minutes, named by no finished work. While that is not known the order waits. What was written up to the moment it might first have begun is read for that. A name that is in more files than can be told apart counts as named, a script with very many names may mean all that lies in the folders it names, and a file of finished work that could not be read keeps everything. Folders and runs go through the [ten checks](#removing-ten-checks) instead, the inner ones first; one that holds the only copy of something is put before the operator by itself, whoever gave the order. A run's folder goes whole: what is registered in it is not offered beside it.

What is deleted is put aside first under another name (`*.acm-clean-<order>`) and looked at there. When that is broken off, what had not been looked at goes back at the next start, and never over something that took its name meanwhile. As long as anything lies aside the order is kept and taken up again: after an hour, then after twice as long each time, up to a day.

Every order leaves a table with what went, what stayed and why: `<data-dir>\places\old\<order>.csv`. A program's own list may go on showing the title of a conversation that is gone.

## Who writes where

The hook leaves one line for each call that writes, makes, moves, removes or builds something: client, window, folder, counts and the name of the tool, never a prompt or a whole command. The gateway adds them up by day and folder and joins them with the register, the running programs, the jobs and the scheduled tasks. The console shows it under **Who writes where**, with what each drive holds and what is left to tidy; a session asks with `place where {path}` (whose it is, who writes there, what runs there) or `place where` (what it wrote itself), and `place list {todo: true}` gives what is left over. A session that writes into another window's folder is told so once. Nothing of this holds anybody up. The record is kept 365 days and can be exported as a table.

One folder can be looked at more closely: the files that changed last, its size, who else writes there, which programs work in it. A folder that is followed is measured every ten minutes (20 at most; one nobody writes in for two weeks is let go), so that its growth can be drawn.

## Programs in the background

Once a minute `acm-core programs` measures what runs: processor, graphics card, memory, and which program of the sessions it belongs to, by what started it and by the mark a conversation leaves on all it starts. Of a command line it tells the program's and the script's name, nothing more.

| State | When | What happens by itself |
| --- | --- | --- |
| heavy | 40 % of the processor or 60 % of the graphics card for 10 minutes, a quarter of that on a computer that is full, or 30 % of the memory | it gives way to others (lower priority), and its window is told once that the cloud is the place for it |
| steady | it has kept most of a processor core busy for 3 hours without a pause of a minute and a half | its window is asked once whether it is still wanted or runs in a circle; what it read and wrote meanwhile is said |
| left behind | its conversation is over, and it has used neither processor nor disk for 2 hours | it is ended, under all of the conditions below; otherwise it is shown |
| idle | the same, and its conversation is still there | its window is told once, where it holds 500 MB of memory or 300 MB of the graphics card |

**On a busy computer the sessions' programs give way at once.** From 15 % below the line of the full processor on, whatever the sessions started and takes half a core or more goes behind what the operator works with (lower priority), and all of it together is kept to a part of the processors: 85 % as it is set at first, 25 to 100 on the page. The rest stays free for the desktop, so that a build with as many compilers as there are processors does not bring the computer to a stop. What such a program starts from then on does the same by itself. While the computer is busy this is looked at every 15 seconds and not only once a minute. It goes only as far as **lower its priority** is chosen for what takes too much; left out are programs with a window, helpers of an application, what was said to be left alone, AGORA itself, and a program that chose its processors. None gets more than it had, one that was lower already stays so, and nothing is said of it: on a computer that is free it costs them nothing. It is written to the log as `gave way`. Conversations that AGORA starts itself run with the lower priority from the beginning.

One that was left behind is ended only when it is the remains of a script (a shell, Python, Node and the like, no other program), nothing can call it, it has no window, waits for no timer, holds at least 500 MB of memory or 300 MB of the graphics card, its conversation was not heard of for the same two hours, and a new look right before says the same of it. What holds less is no burden and may be a script that sleeps until tomorrow: it is listed, and ended by hand. What belongs to another conversation below it stays. Hours in which nobody looked, as when the computer slept, do not count, and nothing is done until the operator's settings were read.

The limits and what happens by itself are set on the page **Running**. Only the operator turns on that programs are ended; it is on at first for those left behind, and **Only tell** switches it off. What was told to be kept is left alone from then on, also after it was started anew in the same folder. Helpers an application runs itself, Windows, the applications and AGORA are never ended. Programs no session started are shown, and at the operator's order asked to close, as by their own cross.

A session sees and ends its own: `place programs {}`, `{end: id}`, `{keep: id}`; a scheduler those of all sessions. Whose it is goes by the numbers of session and window, not by names; what somebody else said to keep is not ended by a session. `running_load` says what the computer has left, in `cores_free` how many processors: whoever starts a build or tests takes no more than that. Every act is written to `<data-dir>\places\programs-log.jsonl`.

## When AGORA does its own heavy work

Counting folders, listing old conversations, reading what finished work names, checking results, clearing: all of it weighs on the computer the sessions work on. So it is done one piece at a time, and the sessions and the operator come first ([pace.mjs](../src/mcp/pace.mjs)).

Every ten seconds it is looked how busy the processor is (the mean of half a minute) and how much memory is free. The computer counts as full from 85 % of the processor on, or with less than 8 GB free (never more than 15 % of what is built in); both are set on the page **Running**. What programs may still ask for counts as well as what is free: with less than 12, 8 or 4 % of it left memory is short, full, or at its limit, for from there on programs fail, whatever is free. Fuller counts at once, emptier after half a minute.

| Kind | What | On a full computer | At its limit | Waits at most |
| --- | --- | --- | --- | --- |
| asked | somebody waits for it: a count, a list, a removal; two at a time | goes on | waits | 1 minute, 5 when memory is short |
| turn | a conversation started for an urgent message | goes on | waits | 2 minutes, 15 when memory is short |
| due | what was broken off, results that are checked | waits | waits | 30 minutes, 2 hours |
| upkeep | sizes, surveys, lists, names, automatic clearing | waits | waits | 6 hours, 24 hours |

Among those that wait the one that waits longest goes first; it is kept and begins by itself as soon as there is a place, so what comes back every minute puts nothing off for ever. What was put off goes at once when somebody asks for it, and nothing is left out of a check because it came later. The page **Running** shows what AGORA takes itself and what waits, and `running_load` tells a session when the computer is full.

What it keeps small besides: one process looks over the programs and stays; who runs what is looked at once for all who ask; a folder that did not change is measured more and more rarely, down to once a day; the list of names is made anew when a removal needs it, otherwise twice a day, in pieces and with a limit of memory; the service's log is begun anew at a start once it is over 4 MB, and the records of the hooks at 2 MB.

## Backups

One object, one copy. The new one is written, read back with check values, compared in size with the last (less than half is refused without `accept_smaller`), and only then the earlier one goes, unless it was said to stay (`place keep`, up to ten years: the date is when it is asked about again, nothing goes by itself then). What was looked at is sent, by name: a file that comes into the folder meanwhile is not. When any step fails the new copy is taken away and the earlier one stays. Files with keys or sign-ins in them are not sent; they are named by path alone. In files of settings (`.env`, `config.toml`, `settings.json`, `mcp.json` and the like) the name in front of a value tells a key, whatever its shape.

From 1 GB or 5,000 files on the first call sends nothing: it says how much would go, where to, the largest files, what it replaces, and how many archives are in it, which nobody looks into. `yes: true` sends it. A word an operation does not know is refused, not passed over, and nothing is done. What is left on B2 of uploads that broke off is cleared after a failure at once, and once a day below `90_ARCHIVE/backup`, each by its number: versions that came out whole are not touched.

## The cloud

Runs of `compute_exec` carry `purpose`, `keep` (`final`, `support`, `trial`), `supersedes` and `clean_when_done`. Without `keep` a run is a trial of seven days. Its work folder goes at the end when that was said at its start and its results are confirmed by check values, not by size alone. Drive is asked who can open a folder before anything is sent there: one that anyone with the link can open is refused unless the call says `public: true`. On Drive a removal goes to the trash (30 days); on B2 and on the supercomputer it is final, and the plan says so. The first level of the cloud is the operator's, like the root of a drive: the bucket, Drive, any configured top folder in both (`cloud_tops`), and the home folders on the supercomputer. A call of `compute_exec`, `b2_call`, `hpc_call` or `colab_call` that would make something new there is refused and told where to go; what exists is written into as before. Looked at are the paths the call names and the commands and programs written into it. When the cloud does not say within 15 seconds what is there, the call goes on. The jobs of a list are looked at one by one: one that is refused does not hold up the others.

A removal asked for directly (`b2_call remove`, `compute_exec clean`, `hpc_call files` with `delete` or `move`) asks the register first. What is registered goes by `place plan` and `clean` (`BY_PLACE`); what the operator set to stay, what is kept, protected or finished, and the copy for whose sake another one went, does not go this way at all (`STAYS`). Anything else goes as before. When the register does not answer nothing is removed. The same is asked when the operator deletes or moves files of the supercomputer on its page; a path there counts by what it is behind a link as well. An account of the supercomputer is a way in and no other place: a copy is the same copy by whichever account it is named. Not seen are script files, paths put together from variables, and programs that reach the cloud without AGORA; `rclone` on this computer is recorded under `cloud-path`.

From the bucket it is gone for good, so every removal there, by a session or at the page **B2**, is compared with the same path on Drive first. The preview says how many files Drive does not hold the same (`only_copy`; without a check value on both sides a file counts as not the same), and they go only when that number is given with the yes. The list is asked of B2 itself, a second or two for some thousand files; what cannot be told for certain that way is asked of `rclone`. A check value the sender only claimed (`unverified:`) is none. Right before it goes the folder is read once more, and stays when one file is another by now, or when another bucket was set meanwhile. What in it still waits to be copied to Drive is told by where it lies, not by its name, and holds it. The files then go sixteen at a time. What cannot be listed whole is not removed, nor what holds sealed data further down. While Drive cannot be read only the operator can let it go, at that page. As long as such a removal is under way nothing else is removed for the sake of that copy.

Folders in the bucket that grow by more than 50 GB, or that appear with more than 1 GB, and have no owner are told.

**Which folders there are.** The setting `cloud_classes` names a list of the folders below the one that holds all, two levels deep: a CSV file with the columns `path`, `stores` (`drive`, `b2` or both) and `status`; only `active` ones are written into. It is a `.csv` file of this computer of at most 1 MB, and none that is protected. `b2_call`, `hpc_call`, `compute_exec`, `colab_call` and `rclone` in a shell are held against it before they send, in each store they really send to. What is not in it is told with the nearest right place and goes on (`path_note` in the answer); set to refuse, the rule `cloud-class` sends nothing. What lies there from before stays readable. A new kind of data is a new line in the list; AGORA knows no names of its own, reads the file again when it changed, and keeps the last good one when it cannot be read. Without a list nothing is checked.

## What each client can be stopped from

Measured with a harmless probe in a live session unless noted.

| Client | Shell | File writes | Sub-agents | Not covered |
| --- | --- | --- | --- | --- |
| Claude desktop | refused, also in bypass mode and inside sub-agents | refused | refused, or given a folder | what a script does inside itself |
| Codex (`codex exec` and the desktop app) | refused, also with full access | refused (`apply_patch`) | the task text is sealed: the folder is added at its start, not refused | calls made by sub-agents: not verified; code run in its own JavaScript tool (`node_repl`). New or updated hooks require one-time operator approval in Codex **Settings > Hooks**. A worker under another account folder (`CODEX_HOME`) has the hooks of that folder: none, where nobody set them up |
| Grok Build | refused | refused | refused | as above, scripts |
| Antigravity | refused | refused | refused | as above, scripts |
| Scheduled tasks, double-clicked scripts, the operator's own windows | – | – | – | no hook: the round finds what they leave |

The hook reads the text of a command: shells, `find`, `git`, `rclone`, archives, and short Python or Node programs written into it. It does not read script files, and a path it cannot tell is recorded, not refused. Of the environment it reads only the variables that name folders.

Every client lets a call through when its hook fails or takes too long. That is why there is a round.

## When something fails

- Service not running, rules older than 200 seconds: `root` and `protected` go on refusing from the local copy; all else passes and is logged.
- No local copy, or a damaged one: the built-in rules for `root` and `protected`.
- The hook itself fails: the call passes.
- The list of processes, git, Drive or B2 cannot be read: the check counts as not passed, and nothing is removed.

## Taking over what was there before

On its first round the service registers the first level of drive roots, worktrees, `_coordination` and the bucket as *from before*. Only the operator lets those go. To take over a keep list or a ledger of worktrees:

```powershell
node scripts\place-import.mjs --keep <KEEP_LIST.csv>                                  # shows what would be protected
node scripts\place-import.mjs --keep <KEEP_LIST.csv> --yes
node scripts\place-import.mjs --ledger <worktrees.csv> --owner <window> --under <folder> --yes
```

The keep list is long, so the page looks through it: **Settings → Protection → Keep list**. There the operator lifts a single path, for one that was moved away, say. It is written down and can be taken back under **Changes**. No session can ask for it.

## Files and settings

| What | Where |
| --- | --- |
| Register and its history | `<data-dir>\acm.db` |
| The copy the hooks read | `<data-dir>\places\rules.json` |
| What hooks noted: rule, act, path, window; never a prompt or a whole command | `<data-dir>\logs\places.jsonl` |
| Plans and lists | `<data-dir>\places\plans` |
| Who wrote where, a file a day | `<data-dir>\places\ledger` |
| The list of old conversations, what is set to stay, the orders and their tables | `<data-dir>\places\old` |
| How full the named folders are; the folders that are followed | `<data-dir>\places\survey`, `follow.json` |
| Requests to change settings, and every change | `<data-dir>\places\config.json`, `config-log.jsonl` |
| Programs: since when they do nothing, what is kept, what was done | `<data-dir>\places\programs.json`, `programs-log.jsonl` |
| What the projects' scripts and reports name (check 5), and what was read for it | `<data-dir>\places\refs.json`, `refs.json.seen` |
| `ACM_PLACES=off` | leaves the rounds out |
| `ACM_PROGRAMS=off` | leaves the watch over programs out |
| `ACM_PLACES_INTERVAL_MS` | time between rounds, 60,000 by default |
