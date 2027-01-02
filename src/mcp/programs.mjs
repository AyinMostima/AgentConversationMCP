// The programs the sessions started on this computer, and what they take of it: processor,
// memory, graphics card. Once a minute `acm-core programs` looks. One that takes much for
// minutes gives way to others, and its window is told that the cloud is the place for it. One
// that was left behind is ended where the operator wants that, and only when nothing speaks
// against it: its conversation is over and was not heard of since, it is a script's remains, it
// has done nothing at all for hours, nobody can call it, it has no window, and it holds much
// memory. Whatever is in doubt, and whatever holds little, is only shown. What the operator and
// other programs run is shown, and asked to close by the operator alone.
//
// Every act is written down in <data>/places/programs-log.jsonl.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PlaceError, writeWhole } from './place-clean.mjs';
import { localKey, within } from './place-paths.mjs';

const MINUTE = 60_000;
const SHELLS = /^(bash|sh|pwsh|powershell|cmd|conhost|timeout|openconsole|windowsterminal)\.exe$/i;
/** A command line, as the sessions' tools start one; what a program starts without one is a helper of its own (an MCP server). */
const COMMAND = /^(bash|sh|pwsh|powershell)\.exe$/i;
const WAITS = /^(sleep|timeout|ping|waitfor)\.exe$/i;
// What remains of a command: a shell and what scripts are run with. Anything else may be a program somebody uses.
const SCRIPTED = /^(bash|sh|pwsh|powershell|cmd|conhost|openconsole|env|tee|python[\d.]*|py|uv|uvx|node|deno|bun|npm|npx|rscript|rterm|r|julia|java|ruby|perl|git|git-remote-https|rclone|ffmpeg|ffprobe|make|ninja|cmake|cl|link|msbuild|cargo|rustc|ssh|scp|curl|wget|tar|7z)\.exe$/i;
// Less than this is no burden: it may be a script that sleeps until tomorrow.
const MUCH = 500e6;
const MUCH_GPU = 300e6;
// One that keeps most of a processor busy without a pause for so long may be running in a circle.
const STEADY_HOURS = 3;
// How often it is looked on a busy computer, so that what begins there gives way soon.
const BUSY_LOOK_MS = 15_000;
// A little of both is used by a program that only waits.
const STILL_MS = 300;
const STILL_BYTES = 64 * 1024;
const bad = (message) => new PlaceError('INVALID_ARGUMENT', message, 400);
const round1 = (value) => Math.round(value * 10) / 10;

/** What some programs take of the graphics card together: of the part of the card they use most, not of two cards added up. */
function cardOf(members) {
  const parts = new Map();
  for (const each of members) if (each.gpu > 0) parts.set(each.gpu_on ?? '', (parts.get(each.gpu_on ?? '') ?? 0) + each.gpu);
  return round1(Math.min(100, Math.max(0, ...parts.values())));
}

/** The programs of one look, each with what it belongs to: {groups, others}. */
export function grouped(programs) {
  const byId = new Map(programs.map((each) => [each.pid, each]));
  // The desktop application starts some of its conversations without saying which on the command line:
  // what such a one started says it.
  const live = new Set(programs.filter((each) => each.ai?.session && each.ai.role !== 'gone').map((each) => each.ai.session));
  const groups = new Map();
  const others = [];
  for (const each of programs) {
    if (each.ai === undefined) { others.push(each); continue; }
    if (each.ai.self) continue;
    let root = each;
    for (let up = byId.get(root.parent), level = 0; up?.ai !== undefined && !up.ai.self && level < 32; up = byId.get(root.parent), level += 1) root = up;
    const id = `${root.pid}:${root.start}`;
    const group = groups.get(id) ?? { id, root, members: [] };
    group.members.push(each);
    groups.set(id, group);
  }
  return {
    others,
    groups: [...groups.values()].filter((group) => group.members.some((each) => !/^(conhost|openconsole)\.exe$/i.test(each.name))).map(({ id, root, members }) => {
      const sum = (name) => members.reduce((total, each) => total + (each[name] ?? 0), 0);
      const weight = (each) => each.cpu_ms + each.memory / 1e6;
      const real = members.filter((each) => !SHELLS.test(each.name)).sort((left, right) => (right.does === undefined ? 0 : 1) - (left.does === undefined ? 0 : 1) || weight(right) - weight(left));
      const main = real[0] ?? root;
      const ai = members.find((each) => each.ai.session)?.ai ?? root.ai;
      // Its conversation runs on though what stood between them is over: then it is not left behind.
      const gone = root.ai.role === 'gone' && !live.has(ai.session);
      return {
        id, pid: root.pid, start: root.start, name: main.name.replace(/\.exe$/i, ''), does: main.does ?? null, cwd: main.cwd ?? root.cwd ?? null, app: ai.app, session: ai.session || null, parent: root.ai.pid, place: members.find((each) => each.place)?.place ?? null,
        gone, helper: !COMMAND.test(root.name) && root.ai.role !== 'gone', members: members.length,
        cpu: round1(sum('cpu')), gpu: cardOf(members), memory: sum('memory'), gpu_memory: sum('gpu_memory'), cpu_ms: sum('cpu_ms'), moved: sum('moved'),
        listens: [...new Set(members.flatMap((each) => each.listens ?? []))], called: members.some((each) => each.datagrams === true), scripted: members.every((each) => SCRIPTED.test(each.name)), window: members.some((each) => each.window), waits: members.some((each) => WAITS.test(each.name)), low: members.every((each) => each.low),
        ids: members.map((each) => `${each.pid}:${each.start}`),
      };
    }),
  };
}

/**
 * What one is, from what was seen of it: {state: 'heavy' | 'left' | 'idle' | 'helper' | 'works', why?, sure?}.
 * computer: {cpu (mean over the minutes), memory: {total}, ports_known}; use: {cpu, gpu} (means), span and still in minutes.
 * `sure`: nothing speaks against ending it by itself; `why` of one that is left: what does.
 */
export function judged(group, { computer, use, span, still }, limits) {
  const long = span >= limits.minutes * 0.9;
  const full = computer.cpu >= (limits.full_cpu ?? 90);
  const heavy = long && use.cpu >= limits.cpu ? 'cpu' : long && use.gpu >= limits.gpu ? 'gpu'
    // On a computer that is full the large ones are too much before they reach the line.
    : long && full && use.cpu >= Math.max(5, limits.cpu / 4) ? 'full' : group.memory >= computer.memory.total * 0.3 ? 'memory' : undefined;
  // A part of the application itself: what it takes is shown, and it is left to the application.
  const too = heavy ?? (group.steady_hours >= STEADY_HOURS ? 'steady' : undefined);
  if (group.helper) return { state: 'helper', ...(too === undefined ? {} : { why: too }) };
  if (too !== undefined) return { state: 'heavy', why: too };
  const quiet = still >= limits.idle_minutes;
  if (group.gone) {
    if (!quiet) return { state: 'works', why: 'gone' };
    const against = group.listens.length > 0 || group.called || computer.ports_known === false ? 'called' : group.window ? 'window' : group.waits ? 'waits' : !group.scripted ? 'unknown' : group.heard ? 'heard' : group.memory < MUCH && group.gpu_memory < MUCH_GPU ? 'small' : undefined;
    return { state: 'left', sure: against === undefined, ...(against === undefined ? {} : { why: against }) };
  }
  return quiet ? { state: 'idle' } : { state: 'works' };
}

/** `acm-core programs --stay`: one that keeps the counters open and looks when it is asked. Started at the first look, and again when it ended. */
export function watchPrograms(exe, { ms = 1000, timeout = 60_000 } = {}) {
  let child;
  let asked = [];
  const drop = (one, why) => { if (child !== one) return; child = undefined; const waiting = asked; asked = []; for (const each of waiting) each.fail(new Error(why)); };
  function begin() {
    const one = spawn(exe, ['programs', '--stay', '--ms', String(ms)], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    child = one;
    one.on('error', (error) => drop(one, error.message));
    one.on('close', () => drop(one, 'the look over programs ended'));
    one.stdin.on('error', () => undefined);
    createInterface({ input: one.stdout }).on('line', (line) => {
      if (child !== one) return;
      const next = asked.shift();
      try { const answer = JSON.parse(line); if (answer.error !== undefined) throw new Error(answer.error.message); next?.done(answer); } catch (error) { next?.fail(error); }
    });
    // It keeps nobody from ending.
    one.unref(); one.stdin.unref?.(); one.stdout.unref?.();
  }
  const ask = (line) => new Promise((done, fail) => {
    if (child === undefined) begin();
    const one = child;
    const limit = setTimeout(() => { one.kill(); drop(one, 'the look over programs took too long'); }, timeout);
    asked.push({ done: (value) => { clearTimeout(limit); done(value); }, fail: (error) => { clearTimeout(limit); fail(error); } });
    one.stdin.write(`${line}\n`);
  });
  return {
    look: () => ask(''),
    /** Lets these (pid:start) give way to others, and take no more than `share` percent of the processor together: {id, done, missed} of each, its processes that do and those that could not be made to. Never the processes of `spare`. */
    giveWay: async (ids, share, spare = []) => (await ask(`way ${share} ${[...spare, ...ids].join(' ')}`)).gave_way,
    /** Its number while it runs. */
    pid: () => child?.pid,
    stop() { const one = child; one?.stdin.end(); if (one !== undefined) drop(one, 'the look over programs was stopped'); },
  };
}

/**
 * `watch`: {look, stop}, a program that stays and answers each time it is asked (watchPrograms); without it
 * one is started for each look. `pace`: when AGORA's own work is done, and how full the computer is.
 */
export function startPrograms({ dataDir, run, watch, pace, places, trace = () => undefined, tell = async () => false, spare = () => [process.pid], intervalMs = MINUTE, now = () => Date.now(), say = () => undefined }) {
  const dir = join(dataDir, 'places');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'programs.json');
  const logFile = join(dir, 'programs-log.jsonl');
  const kept = (() => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } })();
  // {id of a group or a program: {at, cpu_ms, moved}}: since when it has done nothing.
  const still = new Map(Object.entries(kept.still ?? {}));
  // What was said to be left alone: by what it is (`does|cwd`), so that it holds when it is started
  // again, and by its number, so that it holds when it goes to another folder.
  let spared = new Map(Object.entries(kept.spared ?? {}));
  const told = new Map(Object.entries(kept.told ?? {}));
  const points = new Map(Object.entries(kept.points ?? {}));
  // Told once to give way: where Windows does not let it, asking every minute changes nothing.
  const eased = new Set();
  // {id: the share it was put within}: those that gave way because the computer was busy.
  const behind = new Map();
  const gaveWay = new Set();
  const missed = new Map();
  // {id: {at, moved, paused}}: since when it keeps a processor busy without a pause.
  const steady = new Map(Object.entries(kept.steady ?? {}));
  let busyTimer;
  let quick;
  const meter = kept.meter ?? [];
  let last;
  let looking;
  let timer;
  let acting;
  let savedAt = 0;
  let seenAt = kept.seen ?? 0;
  const limits = () => places.policy().programs;
  const nameOf = (group) => `${group.does ?? group.name}${group.cwd ? ` in ${group.cwd}` : ''}`;
  // Without a script there is nothing it could be told by but its number.
  const signOf = (group) => (group.does === null ? group.id : `${group.does.toLowerCase()}|${(group.cwd ?? '').toLowerCase()}`);
  const sparedAs = (group) => spared.get(signOf(group)) ?? [...spared.values()].find((each) => each.id === group.id);
  const spareIt = (group, entry) => { spared.set(signOf(group), { at: now(), id: group.id, ...entry }); group.spared = true; };
  const unspare = (group) => { for (const [sign, each] of spared) if (sign === signOf(group) || each.id === group.id) spared.delete(sign); group.spared = false; };
  function save() { savedAt = now(); writeWhole(file, JSON.stringify({ seen: seenAt, meter: meter.slice(-60), points: Object.fromEntries([...points].map(([id, line]) => [id, line.slice(-40)])), still: Object.fromEntries(still), steady: Object.fromEntries(steady), spared: Object.fromEntries(spared), told: Object.fromEntries([...told].slice(-500)) })); }
  function log(entry) {
    try { if (statSync(logFile).size > 2 * 1024 * 1024) renameSync(logFile, `${logFile}.1`); } catch { /* the first one */ }
    appendFileSync(logFile, `${JSON.stringify({ at: new Date(now()).toISOString(), ...entry })}\n`);
  }
  function history(most = 40) { try { return readFileSync(logFile, 'utf8').trimEnd().split('\n').slice(-most * 20).reverse().map((line) => JSON.parse(line)).filter((each) => each.what !== 'gave way').slice(0, most); } catch { return []; } }

  /** Whose it is: the window of its conversation, or of whoever holds the folder it was started for. */
  async function ownersOf(groups) {
    const asked = new Map();
    let running;
    for (const group of groups) {
      if (group.session !== null) {
        if (!asked.has(group.session)) asked.set(group.session, await places.core('window', { client_session: group.session }).catch(() => undefined));
        const found = asked.get(group.session);
        if (found?.window !== undefined || found?.session_id !== undefined) { group.owner = { window: found.window ?? found.label, session_id: found.session_id, window_id: found.window_id }; group.seen_at = Date.parse(found.seen_at ?? '') || 0; continue; }
      }
      const place = group.place === null ? undefined : places.places().find((each) => each.id === group.place);
      if (place?.owner !== undefined) { group.owner = { window: place.owner, session_id: place.session_id }; continue; }
      running ??= await trace()?.running().catch(() => []) ?? [];
      const above = running.find((each) => each.pid === group.parent);
      if (!above?.window_id) continue;
      if (!asked.has(above.window_id)) asked.set(above.window_id, await places.core('window', { window_id: above.window_id }).catch(() => undefined));
      const found = asked.get(above.window_id);
      if (found?.session_id !== undefined) group.owner = { window: found.window, session_id: found.session_id, window_id: found.window_id };
    }
  }

  /** One look: what runs, since when, and what it is. */
  function look() {
    looking ??= (async () => {
      const seen = await (watch === undefined ? run(['programs', '--ms', '1000'], { timeout: 60_000 }) : watch.look());
      const at = now();
      const { groups, others } = grouped(seen.programs);
      // Time in which nobody looked is nobody's idleness: a computer that slept, AGORA that stood still.
      if (at - seenAt > 10 * MINUTE) for (const each of [...still.values(), ...steady.values()]) each.at = Math.min(at, each.at + at - seenAt);
      seenAt = at;
      meter.push([at, seen.cpu, seen.gpu?.percent ?? 0, seen.memory.total - seen.memory.free]);
      while (meter.length > 180 || (meter.length > 1 && at - meter[0][0] > 3 * 3_600_000)) meter.shift();
      const since = at - limits().minutes * MINUTE;
      const mean = (list, which) => { const some = list.filter((each) => each[0] >= since - 30_000); return some.length === 0 ? 0 : some.reduce((sum, each) => sum + each[which], 0) / some.length; };
      const computer = { cpu: mean(meter, 1), memory: seen.memory, ports_known: seen.ports_known !== false };
      const alive = new Set();
      await ownersOf(groups);
      for (const group of groups) {
        alive.add(group.id);
        const had = still.get(group.id);
        // One of them that is over takes its share of the sum with it: counted anew.
        if (had === undefined || group.cpu_ms - had.cpu_ms > STILL_MS || group.moved - had.moved > STILL_BYTES || group.cpu_ms < had.cpu_ms || group.moved < had.moved) still.set(group.id, { at, cpu_ms: group.cpu_ms, moved: group.moved });
        // What was seen before a longer pause says nothing about the minutes until now.
        const had_ = points.get(group.id) ?? [];
        const line = had_.length > 0 && at - had_.at(-1)[0] < 5 * MINUTE ? had_ : [];
        line.push([at, group.cpu, group.gpu]);
        while (line.length > 180) line.shift();
        points.set(group.id, line);
        group.still_minutes = Math.floor((at - still.get(group.id).at) / MINUTE);
        // A short pause is none: a minute and a half without it, and it begins anew.
        const keeps = group.cpu >= 80 / (seen.cores ?? 1);
        const run_ = steady.get(group.id);
        if (keeps) { if (run_ === undefined || (run_.paused !== undefined && at - run_.paused >= 1.5 * MINUTE)) steady.set(group.id, { at, moved: group.moved }); else delete run_.paused; } else if (run_ !== undefined && at - (run_.paused ??= at) >= 1.5 * MINUTE) steady.delete(group.id);
        const since_ = steady.get(group.id);
        // In a pause it is not at work just now, however short that may turn out to be.
        group.steady_hours = since_ === undefined || since_.paused !== undefined ? 0 : Math.floor((at - since_.at) / 360_000) / 10;
        group.steady_moved = since_ === undefined ? 0 : Math.max(0, group.moved - since_.moved);
        group.mean = { cpu: round1(mean(line, 1)), gpu: round1(mean(line, 2)) };
        group.spared = sparedAs(group) !== undefined;
        // Its conversation was heard of lately: closed or not, somebody may come back to it.
        group.heard = at - (group.seen_at ?? 0) < limits().idle_minutes * MINUTE;
        Object.assign(group, judged(group, { computer, use: group.mean, span: (at - line[0][0]) / MINUTE, still: group.still_minutes }, limits()));
      }
      for (const id of [...still.keys()]) if (!alive.has(id)) { still.delete(id); points.delete(id); told.delete(id); eased.delete(id); }
      for (const map of [steady, behind, missed, gaveWay]) for (const id of [...map.keys()]) if (!alive.has(id)) map.delete(id);
      pace?.note?.(seen.memory);
      last = { at, computer: { cores: seen.cores, cpu: seen.cpu, mean: round1(computer.cpu), memory: seen.memory, gpu: seen.gpu }, own: seen.own ?? null, groups, others: otherOnes(others) };
      if (at - savedAt > 5 * MINUTE) save();
      return last;
    })().finally(() => { looking = undefined; });
    return looking;
  }
  /** Programs no session started, by name: what a program has running under one name is one. */
  function otherOnes(list) {
    const byName = Map.groupBy(list, (each) => each.name.toLowerCase());
    return [...byName.values()].map((all) => {
      const sum = (name) => all.reduce((total, each) => total + (each[name] ?? 0), 0);
      return { name: all[0].name.replace(/\.exe$/i, ''), ids: all.map((each) => `${each.pid}:${each.start}`), members: all.length, cpu: round1(sum('cpu')), gpu: round1(Math.min(100, sum('gpu'))), memory: sum('memory'), gpu_memory: sum('gpu_memory'), window: all.some((each) => each.window), service: all.every((each) => each.service) };
    }).sort((left, right) => right.cpu + right.gpu - left.cpu - left.gpu || right.memory - left.memory).slice(0, 15);
  }

  const order = async (what, id, more = []) => {
    const answer = await run(['programs', `--${what}`, id, ...spare().filter((pid) => Number.isInteger(pid)).flatMap((pid) => ['--spare', String(pid)]), ...more], { timeout: 60_000 });
    if (answer.error !== undefined) throw new PlaceError(answer.error.code, answer.error.message, 409);
    return answer;
  };
  const about = (group) => ({ program: nameOf(group), owner: group.owner?.window ?? null, app: group.app ?? null, memory: group.memory, cpu: group.mean?.cpu ?? group.cpu });
  /** `only`: the processes it was judged by; with any other in it nothing is ended. */
  async function end(group, by, why, only = []) {
    try {
      const done = await order('end', group.id, only.flatMap((id) => ['--only', id]));
      log({ what: 'ended', by, ...(why === undefined ? {} : { why }), ...about(group), processes: done.done, ...(done.left.length > 0 ? { left: done.left.slice(0, 5) } : {}) });
      return { id: group.id, name: nameOf(group), state: done.left.length === 0 ? 'ended' : 'partly', ...(done.left.length === 0 ? {} : { why: done.left[0].why }) };
    } catch (error) {
      if (error.code === 'NOT_THERE') return { id: group.id, name: nameOf(group), state: 'ended' };
      log({ what: 'stays', by, ...about(group), why: error.message });
      return { id: group.id, name: nameOf(group), state: 'stays', why: error.message };
    }
  }
  async function ease(group, by) {
    try { await order('ease', group.id); group.low = true; log({ what: 'eased', by, ...about(group) }); return { id: group.id, name: nameOf(group), state: 'eased' }; } catch (error) { return { id: group.id, name: nameOf(group), state: error.code === 'NOT_THERE' ? 'ended' : 'stays', why: error.message }; }
  }

  // So many processes are named to the core one by one; what has more is for a person to end.
  const MOST_ENDED = 300;
  /** Ends one that was left behind, when a new look says the same of it, with the same programs in it. */
  async function endLeft(group) {
    const again = (await look()).groups.find((each) => each.id === group.id);
    if (again === undefined) return;
    if (again.state !== 'left' || !again.sure || again.spared || limits().idle !== 'close' || again.ids.length > MOST_ENDED || again.ids.join() !== group.ids.join()) return;
    const done = await end(again, 'AGORA', `its conversation is over and it did nothing for ${again.still_minutes} minutes`, again.ids);
    if (done.state !== 'ended') spareIt(again, { why: 'it could not be ended' });
  }

  /**
   * On a computer that is busy the sessions' commands go behind what the operator works with, and
   * leave some processors free; nobody is told, and nothing of it is undone later: on a free
   * computer it takes nothing from them. Not a program with a window, nor one that is to be left alone.
   */
  async function giveWay(groups, { cores, cpu, mean = cpu }) {
    const rules = limits();
    if (watch?.giveWay === undefined || rules.heavy !== 'ease' || places.known_policy?.() === false || Math.max(cpu, mean) < rules.full_cpu - 15) return;
    const share = rules.cap_cpu ?? 100;
    const some = groups.filter((group) => !group.helper && !group.window && sparedAs(group) === undefined && group.cpu >= 50 / (cores ?? 1) && behind.get(group.id) !== share && !(now() - missed.get(group.id) < 10 * MINUTE)).slice(0, 100);
    if (some.length === 0) return;
    let gave = [];
    // It is a help to the operator and no condition: without it the round goes on.
    try { gave = await watch.giveWay(some.map((group) => group.id), share, spare().filter((pid) => Number.isInteger(pid))); } catch (error) { say(`[WARN] programs: letting them give way: ${String(error.message).slice(0, 200)}`); }
    const way = new Map(gave.map((each) => [each.id, each]));
    for (const group of some) {
      const { done = 0, missed: not = 0 } = way.get(group.id) ?? {};
      // One that could not be reached whole is tried again, and not every few seconds.
      if (done === 0 || not > 0) missed.set(group.id, now()); else { behind.set(group.id, share); missed.delete(group.id); }
      if (done === 0) continue;
      group.low = true;
      if (!gaveWay.has(group.id)) { gaveWay.add(group.id); log({ what: 'gave way', by: 'AGORA', ...about(group), share }); }
    }
  }
  /** Between two rounds on a busy computer: only to let what has begun since give way. */
  async function between() {
    if (quick !== undefined || looking !== undefined || watch?.giveWay === undefined || (pace?.level?.().cpu ?? 0) < 1 || now() - seenAt < BUSY_LOOK_MS) return;
    quick = (async () => { const seen = await watch.look(); await giveWay(grouped(seen.programs).groups, seen); })();
    try { await quick; } finally { quick = undefined; }
  }

  /** Once a minute: looks, and does what the limits say. */
  async function round() {
    const seen = await look();
    await giveWay(seen.groups, seen.computer);
    // What the operator set could not be read yet: nothing is done on what is usual elsewhere.
    if (places.known_policy?.() === false) { await places.readPolicy().catch(() => undefined); if (places.known_policy() === false) return; }
    const rules = limits();
    const size = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
    for (const group of seen.groups) {
      if (group.spared) continue;
      if (group.state === 'heavy' && rules.heavy !== 'off') {
        if (rules.heavy === 'ease' && !group.low && !eased.has(group.id) && group.why !== 'memory' && !(group.why === 'steady' && group.window)) { eased.add(group.id); await ease(group, 'AGORA'); }
        if (told.has(group.id)) continue;
        if (group.why === 'steady') {
          if (await notify(group, `${nameOf(group)} of yours has kept ${round1((group.cpu * (seen.computer.cores ?? 1)) / 100)} processor core(s) busy for ${Math.floor(group.steady_hours)} hours without a pause${group.steady_moved > 1024 ** 3 ? ` and read or written ${size(group.steady_moved)}` : ''}. Is it still wanted, or does it run in a circle? End it: place programs {end: "${group.id}"}; leave it: {keep: "${group.id}"}.`)) log({ what: 'told', by: 'AGORA', ...about(group), why: 'steady' });
          continue;
        }
        const takes = group.why === 'memory' ? size(group.memory) : group.why === 'gpu' ? `${group.mean.gpu} % of the graphics card` : `${group.mean.cpu} % of the processor`;
        if (await notify(group, `${nameOf(group)} of yours has taken ${takes} for ${group.why === 'memory' ? 'a while' : `${rules.minutes} minutes`}${group.why === 'full' ? ' on a computer that is full' : ''}.${rules.heavy === 'ease' && group.why !== 'memory' ? ' It gives way to the others now.' : ''} Heavy work belongs in the cloud: compute_exec {"op":"options"} says where. Not needed any more: place programs {"end":"${group.id}"}.`)) log({ what: 'told', ...about(group), why: group.why });
      } else if (group.state === 'left' && rules.idle === 'close' && group.sure && group.ids.length <= MOST_ENDED) {
        await endLeft(group);
      // A small one costs a reader more than it costs the computer: it is on the page, and nobody is told.
      } else if ((group.state === 'left' || group.state === 'idle') && rules.idle !== 'off' && (group.memory >= MUCH || group.gpu_memory >= MUCH_GPU) && !told.has(group.id) && group.owner !== undefined) {
        if (await notify(group, `${nameOf(group)} of yours (${size(group.memory)}) has done nothing for ${group.still_minutes} minutes${group.listens.length === 0 ? '' : ` and waits for calls on port ${group.listens.slice(0, 3).join(', ')}`}. Not needed any more: place programs {"end":"${group.id}"}. Still needed: place programs {"keep":"${group.id}"}.`)) log({ what: 'told', ...about(group), why: group.state });
      }
    }
  }
  async function notify(group, text) {
    told.set(group.id, now());
    return group.owner === undefined ? false : tell(group.owner, text, `program-${group.id}`).catch(() => false);
  }

  const lean = ({ ids, cpu_ms, moved, root, ...group }) => ({ ...group, owner: group.owner?.window ?? null, since: new Date(group.start).toISOString(), points: (points.get(group.id) ?? []).slice(-40).map((each) => [each[1], each[2]]) });
  function view() {
    return {
      at: last === undefined ? null : new Date(last.at).toISOString(), computer: last?.computer ?? null, meter: meter.map(([at, cpu, gpu, memory]) => [at, cpu, gpu, memory]),
      groups: (last?.groups ?? []).map(lean).sort((left, right) => right.cpu + right.gpu - left.cpu - left.gpu || right.memory - left.memory), others: last?.others ?? [],
      // What AGORA takes itself, and what of its own work waits, for what.
      own: last?.own ?? null, pace: pace?.view() ?? null,
      limits: limits(), acting: acting === undefined ? null : { what: acting.what, total: acting.total, done: acting.results.length, results: acting.results, over: acting.over === true }, log: history(),
    };
  }
  const find = (id) => last?.groups.find((each) => each.id === id);

  /** The operator's order for some of them; it goes on by itself, and `view` tells how far it is. */
  function act({ act: what, ids }) {
    const chosen = Array.isArray(ids) ? [...new Set(ids.map(String))] : [];
    if (!['end', 'ease', 'keep', 'unkeep', 'close'].includes(what)) throw bad('act is end, ease, close, keep or unkeep');
    if (chosen.length === 0 || chosen.length > 100) throw bad('ids names 1 to 100 programs of the list');
    if (what === 'keep' || what === 'unkeep') {
      for (const id of chosen) { const group = find(id); if (group === undefined) continue; if (what === 'keep') spareIt(group, { by: 'operator' }); else unspare(group); }
      save();
      return view();
    }
    if (acting !== undefined && !acting.over) throw new PlaceError('BUSY', 'the order before is still under way', 409);
    const work = chosen.map((id) => ({ id, group: find(id), other: last?.others.find((each) => each.ids.includes(id)) }));
    // One that was started by no session is asked to close, as by its own cross, and never ended from here.
    if (what !== 'close' && work.some((each) => each.group === undefined && each.other !== undefined)) throw new PlaceError('NOT_ALLOWED', 'a program no session started is only asked to close', 403);
    const mine = { what, total: work.length, results: [], over: false };
    acting = mine;
    mine.done = (async () => {
      for (const { id, group, other } of work) {
        if (group === undefined && other === undefined) { mine.results.push({ id, name: id, state: 'ended' }); continue; }
        if (what === 'close') {
          try { for (const each of other?.ids ?? [id]) await order('end', each, ['--gentle']).catch((error) => { if (!['NO_WINDOW', 'NOT_THERE'].includes(error.code)) throw error; }); mine.results.push({ id, name: other?.name ?? nameOf(group), state: 'asked' }); log({ what: 'asked to close', by: 'operator', program: other?.name ?? nameOf(group) }); } catch (error) { mine.results.push({ id, name: other?.name ?? id, state: 'stays', why: error.message }); }
        } else mine.results.push(await (what === 'end' ? end(group, 'operator') : ease(group, 'operator')));
      }
      await look().catch(() => undefined);
    })().catch((error) => say(`[WARN] programs: ${error.message}`)).finally(() => { mine.over = true; });
    return view();
  }

  /** Tool `place`, op `programs`: one's own, and what the computer has left. A scheduler sees and ends all of the sessions'. */
  async function use(args, who, scheduler = false) {
    if (last === undefined || now() - last.at > 20_000) await look();
    // By the numbers AGORA gives, not by names: another session's window may be called the same.
    const own = (group) => scheduler || who === 'operator' || (group.owner?.session_id !== undefined && group.owner.session_id === who.session_id && (who.window_id === undefined || who.window_id === null || group.owner.window_id === undefined ? (who.window ?? undefined) === undefined || group.owner.window === who.window : group.owner.window_id === who.window_id));
    const id = args.end ?? args.keep ?? args.ease;
    if (id !== undefined) {
      const group = find(String(id)) ?? (await look()).groups.find((each) => each.id === String(id));
      if (group === undefined) throw new PlaceError('NOT_THERE', 'no such program of the sessions is running any more', 404);
      if (!own(group)) throw new PlaceError('NOT_YOURS', `it is ${group.owner?.window ?? 'nobody'}’s: ask that window, a scheduler or the operator`, 403);
      if (group.helper && who !== 'operator') throw new PlaceError('NOT_ALLOWED', 'it is a part of the application that runs the conversation: that one ends it', 403);
      const by = who === 'operator' ? 'operator' : who.window ?? who.label;
      if (args.keep !== undefined) { spareIt(group, { by }); save(); return { id, state: 'kept' }; }
      const kept_ = sparedAs(group);
      if (args.end !== undefined && kept_?.by !== undefined && kept_.by !== by && who !== 'operator') throw new PlaceError('KEPT', `${kept_.by} said to leave it alone: ask there`, 409);
      return args.end !== undefined ? end(group, by) : ease(group, by);
    }
    return {
      computer: brief(),
      programs: last.groups.filter((group) => own(group) && !group.helper).slice(0, 30).map((group) => ({ id: group.id, does: nameOf(group), ...(scheduler ? { owner: group.owner?.window ?? null } : {}), state: group.state, cpu: group.mean.cpu, ...(group.mean.gpu > 0 ? { gpu: group.mean.gpu } : {}), memory_gb: Math.round(group.memory / 1e8) / 10, ...(group.still_minutes > 0 ? { still_minutes: group.still_minutes } : {}) })),
    };
  }
  /** The computer in one line, for whoever is about to start something. */
  function brief() {
    if (last === undefined || now() - last.at > 5 * MINUTE) return undefined;
    const { mean, gpu, memory } = last.computer;
    const { level, why } = pace?.view() ?? { level: mean >= limits().full_cpu ? 'full' : 'free', why: 'cpu' };
    const full = level === 'full' || level === 'limit';
    return {
      cpu_percent: Math.round(mean), cores_free: Math.max(0, Math.round(((last.computer.cores ?? 0) * (100 - mean)) / 100)), ...(gpu === null ? {} : { gpu_percent: Math.round(gpu.percent) }), free_memory_gb: Math.round(memory.free / 1024 ** 3),
      ...(full ? { note: `this computer is full (${why === 'memory' ? 'memory' : 'processor'}): heavy work goes to the cloud (compute_exec), or waits` } : {}),
    };
  }

  return {
    look, round, view, act, use, brief,
    /** A look for the page: the last one when it is fresh. */
    fresh: async () => { if (last === undefined || now() - last.at > 8000) await look(); return view(); },
    in: (key) => (last?.groups ?? []).filter((group) => group.cwd !== null && within(localKey(group.cwd).key ?? '?', key)).slice(0, 12).map(lean),
    settled: async () => { await looking?.catch(() => undefined); await acting?.done; },
    start() { timer = setInterval(() => void round().catch((error) => say(`[WARN] programs: ${error.message}`)), intervalMs); timer.unref?.(); if (intervalMs >= MINUTE) { busyTimer = setInterval(() => void between().catch((error) => say(`[WARN] programs: ${error.message}`)), BUSY_LOOK_MS); busyTimer.unref?.(); } void round().catch((error) => say(`[WARN] programs: ${error.message}`)); },
    /** As the timers do it. */
    between,
    stop() { clearInterval(timer); clearInterval(busyTimer); watch?.stop(); save(); },
  };
}
