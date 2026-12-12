#!/usr/bin/env node
// render-queue: one heavy job at a time on the whole machine, shared by every agent and script.
// Zero dependencies, Node 18+, Windows / macOS / Linux.
//
//   node render-queue.mjs run   [--name X] [--lane express|normal|batch] [--timeout 1800] [--idle 0] [--watch file] [--retries 2] -- cmd args...
//   node render-queue.mjs wait  <name|pid|id> [--cap 30]          block until the job ends (or cap minutes), return its exit code
//   node render-queue.mjs status                                  running, waiting, orphans, cloud spend
//   node render-queue.mjs stuck                                   list overdue / orphaned / outside-the-queue jobs (read only)
//   node render-queue.mjs kill  <pid...>                          coordinator only (RQ_COORDINATOR=1): kill a process tree
//   node render-queue.mjs final --minutes 2.5 [--preview] [--dry-run] -- local-command...    cloud overflow or local
//   node render-queue.mjs cloud-spend [--add USD --note text]     month total, or correct it with the provider's real bill
//
// Environment (all optional): RQ_DIR (state folder), RQ_SLOTS (1), RQ_CORES (Windows only), RQ_RAM_FLOOR_GB (1 on Windows, 0 elsewhere),
// RQ_RAM_WAIT_MAX (1200 s), RQ_PROMOTE_MIN (45), RQ_EXPRESS_CAP (300 s), RQ_MIN_LIMIT (300 s), RQ_DEFAULT_JOB_MIN (4),
// RQ_CLOUD_CMD + RQ_CLOUD_CAP_USD (both needed to enable cloud), RQ_CLOUD_USD_PER_MIN (0.10), RQ_CLOUD_SLOTS (3),
// RQ_CLOUD_MIN_WAIT_MIN (3), RQ_CLOUD_MIN_QUEUED (2), RQ_CLOUD (0 turns the cloud off), RQ_COORDINATOR=1, RQ_WATCH, RQ_STUCK_MIN (20).
// Exit codes of wait: the job's own code; 98 = cap reached (job keeps running); 99 = not found; 3 = vanished without result.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LANES, median, autoLimit, pickNext, estimateWaitMin, monthKey, reserveCost, spentInMonth, decideDestination, redact, parseArgs, num, safePid, winCommandLine } from './lib.mjs';

const DIR = process.env.RQ_DIR || path.join(os.homedir(), '.render-queue');
const WIN = process.platform === 'win32';
const SLOTS = Math.floor(num(process.env.RQ_SLOTS, 1, { min: 1, max: 64 }));
const CLOUD_SLOTS = Math.floor(num(process.env.RQ_CLOUD_SLOTS, 3, { min: 1, max: 64 }));
const PROMOTE = { batch: num(process.env.RQ_PROMOTE_MIN, 45, { min: 1 }), normal: num(process.env.RQ_PROMOTE_MIN, 45, { min: 1 }) };
const EXPRESS_CAP = num(process.env.RQ_EXPRESS_CAP, 300, { min: 1 });
const DEFAULT_JOB_MIN = num(process.env.RQ_DEFAULT_JOB_MIN, 4, { min: 0.1 });
const HISTORY = path.join(DIR, 'history.jsonl');
const LEDGER = path.join(DIR, 'cloud-spend.jsonl');
const LOG = path.join(DIR, 'queue.log');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = line => { try { fs.mkdirSync(DIR, { recursive: true }); fs.appendFileSync(LOG, `${new Date().toISOString()} | ${redact(line)}\n`); } catch {} };
const alive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function killTree(pid) {
  if (safePid(pid) === null) return; // never signal 0, 1, negative numbers or ourselves: on POSIX those hit whole process groups
  try { if (WIN) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); else process.kill(-pid, 'SIGKILL'); }
  catch { try { process.kill(pid, 'SIGKILL'); } catch {} }
}
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  // Windows can refuse a rename while another process has the target open (EPERM/EBUSY): retry before the non-atomic fallback.
  for (let i = 0; i < 8; i++) {
    try { fs.renameSync(tmp, file); return; }
    catch (e) { if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) break; pause(15 * (i + 1)); }
  }
  fs.writeFileSync(file, JSON.stringify(data)); try { fs.unlinkSync(tmp); } catch {}
}
const readLines = file => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const typeOf = name => String(name).split(' ')[0];

// Cross-process lock: mkdir is atomic. A lock older than 15 s belongs to a crashed holder (the critical section takes milliseconds).
async function withLock(name, fn) {
  const lock = path.join(DIR, `lock-${name}`);
  fs.mkdirSync(DIR, { recursive: true });
  for (;;) {
    try { fs.mkdirSync(lock); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 15000) { fs.rmSync(lock, { recursive: true, force: true }); continue; } } catch {}
      await sleep(30 + Math.random() * 40);
    }
  }
  try { return await fn(); } finally { try { fs.rmSync(lock, { recursive: true, force: true }); } catch {} }
}

const poolDir = pool => path.join(DIR, `queue-${pool}`);
const doneDir = () => path.join(DIR, 'done');

// Live tickets of a pool. A ticket whose owner and child are both dead is removed. Owner dead + child alive = orphan (keeps the slot).
function readTickets(pool, { clean = true } = {}) {
  const dir = poolDir(pool); fs.mkdirSync(dir, { recursive: true });
  const out = [];
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort()) {
    const full = path.join(dir, f);
    let raw; try { raw = fs.readFileSync(full, 'utf8'); } catch { continue; } // vanished between listing and reading
    let t; try { t = JSON.parse(raw); } catch {
      // Unreadable (probably being written right now): a young one still holds its place, as running, so the slot is never given away.
      let age = Infinity; try { age = Date.now() - fs.statSync(full).mtimeMs; } catch { continue; }
      if (age < 60000) out.push({ id: f.slice(0, -5), name: '(ticket being written)', lane: 'normal', arrived: Date.now() - age, pid: 0, state: 'running', timeout: 0, unreadable: true });
      else if (clean) try { fs.unlinkSync(full); } catch {}
      continue;
    }
    t.id = f.slice(0, -5);
    const ownerAlive = alive(t.pid), childAlive = alive(t.child);
    if (!ownerAlive && !childAlive) { if (clean) try { fs.unlinkSync(path.join(dir, f)); } catch {} continue; }
    if (!ownerAlive) t.orphan = true;
    out.push(t);
  }
  return out;
}

function history() { return readLines(HISTORY); }
const durationsOf = type => history().filter(h => h.type === type && h.code === 0).map(h => h.sec).slice(-20);
const estimateMinOf = t => { const d = durationsOf(typeOf(t.name)); return d.length ? median(d) / 60 : DEFAULT_JOB_MIN; };

// Optional core limit (Windows only, RQ_CORES=n): this process and every child keep the highest n cores.
function limitCores(n) {
  if (!WIN || !n) return;
  const total = os.availableParallelism ? os.availableParallelism() : os.cpus().length;
  const k = Math.min(total, Math.max(1, Math.floor(n)));
  const mask = ((1n << BigInt(total)) - 1n) & ~((1n << BigInt(total - k)) - 1n);
  try { execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${process.pid}).ProcessorAffinity = ${mask}`], { stdio: 'ignore' }); } catch {}
}

function needsShell(cmd) { return WIN && /^(npx|npm|pnpm|yarn)(\.cmd)?$|\.(cmd|bat)$/i.test(cmd); }
// One place that starts children. npm, npx and .cmd/.bat files go through cmd.exe, so the whole command line is built
// with cmd-safe quoting and passed as a single string (arguments never reach the shell raw).
function launch(cmd, args, shell, opts) {
  if (!shell && needsShell(cmd)) return spawn(winCommandLine(cmd, args), [], { ...opts, shell: true });
  if (shell && args.length) return spawn([cmd, ...args].join(' '), [], { ...opts, shell: true });
  return spawn(cmd, args, { ...opts, shell });
}

// ---- The core: wait for a slot, run, enforce limits, retry ----
// Free-RAM floor: only Windows reports free RAM in a way that is safe to gate on. On macOS and many Linux kernels
// os.freemem() is low while plenty is reclaimable, so there the floor is opt-in (RQ_RAM_FLOOR_GB).
const RAM_FLOOR_DEFAULT_GB = WIN ? 1 : 0;

async function runJob(o) {
  const { pool = 'local', cmd, args = [], shell = false } = o;
  const slots = pool === 'cloud' ? CLOUD_SLOTS : SLOTS;
  const lane = pool === 'cloud' ? 'normal' : (LANES.includes(o.lane) ? o.lane : (process.env.RQ_LANE && LANES.includes(process.env.RQ_LANE) ? process.env.RQ_LANE : 'normal'));
  const name = o.name || `${path.basename(cmd)} ${args.slice(0, 2).join(' ')}`.trim();
  const env = { ...process.env, ...(o.env || {}), RQ_INSIDE: '1' };

  if (process.env.RQ_INSIDE === '1') { // already inside a queued job: run directly, never wait for ourselves
    return new Promise(ok => { const c = launch(cmd, args, shell, { stdio: 'inherit', env }); c.on('error', () => ok(127)); c.on('close', code => ok(code ?? 1)); });
  }

  let timeout = num(o.timeout, 1800, { min: 1 });
  let retries = Math.floor(num(o.retries, 2, { min: 1, max: 10 }));
  if (lane === 'express') { timeout = Math.min(timeout, EXPRESS_CAP); retries = 1; }
  else if (pool !== 'cloud') { const auto = autoLimit(durationsOf(typeOf(name)), { min: num(process.env.RQ_MIN_LIMIT, 300, { min: 1 }) }); if (auto) timeout = Math.min(timeout, auto); }
  const idle = num(o.idle, 0, { min: 0 });

  const dir = poolDir(pool); fs.mkdirSync(dir, { recursive: true });
  const id = `${String(Date.now()).padStart(13, '0')}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  const file = path.join(dir, `${id}.json`);
  const ticket = { name, lane, arrived: Date.now(), pid: process.pid, cwd: process.cwd(), cmd: redact([cmd, ...args].join(' ')).slice(0, 300), timeout, state: 'waiting' };
  const save = extra => writeAtomic(file, { ...ticket, ...extra });
  // Every ticket write happens under the pool lock, so a reader that holds the lock never sees a half-written ticket.
  const saveLocked = extra => withLock(pool, () => save(extra));
  const cleanup = () => { try { fs.unlinkSync(file); } catch {} };

  let child = null;
  const onSignal = () => { if (child) killTree(child.pid); log(`${name} | interrupted`); cleanup(); process.exit(130); };
  const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  let testTimer = null;
  await saveLocked({});
  for (const s of SIGNALS) process.on(s, onSignal); // registered once per job, removed in finally (a failed cloud job followed by a local one must not stack listeners)
  if (process.env.RQ_TEST_SIGNAL_MS) testTimer = setTimeout(() => process.emit('SIGINT'), +process.env.RQ_TEST_SIGNAL_MS); // tests only: Ctrl+C cannot be sent on Windows

  try {
    // Wait for a slot. The reservation is made under a lock, so two jobs can never take the same slot.
    const floorGb = num(process.env.RQ_RAM_FLOOR_GB, RAM_FLOOR_DEFAULT_GB, { min: 0 }), ramWaitMax = num(process.env.RQ_RAM_WAIT_MAX, 1200, { min: 0 });
    let announced = false, holdSince = 0;
    for (;;) {
      const got = await withLock(pool, () => {
        const tickets = readTickets(pool);
        if (!tickets.some(t => t.id === id)) { save({}); return false; } // someone deleted it: recreate
        if (pickNext(tickets, slots, Date.now(), PROMOTE) !== id) return false;
        const freeGb = os.freemem() / 2 ** 30;
        if (floorGb > 0 && freeGb < floorGb) {
          if (!holdSince) { holdSince = Date.now(); log(`${name} | held: free RAM ${freeGb.toFixed(1)} GB < floor ${floorGb} GB`); console.error(`[render-queue] your turn, but free RAM is ${freeGb.toFixed(1)} GB (floor ${floorGb} GB): waiting`); }
          if (Date.now() - holdSince < ramWaitMax * 1000) return false;
          log(`${name} | RAM did not recover in ${ramWaitMax}s: going anyway`);
        }
        save({ state: 'running', started: Date.now() });
        return true;
      });
      if (got) break;
      if (!announced) { const t = readTickets(pool); console.error(`[render-queue] waiting (${lane}): ${t.filter(x => x.state === 'running').map(x => x.name).join(', ') || 'your turn soon'}; ${t.filter(x => x.state === 'waiting').length - 1} ahead or beside you`); announced = true; }
      await sleep(1000);
    }

    try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    limitCores(num(process.env.RQ_CORES, 0, { min: 0 }));
    env.RQ_THREADS = String(Math.max(1, (os.availableParallelism ? os.availableParallelism() : os.cpus().length) - 2));

    let code = 1, reason = null, took = 0, lastChild = null;
    for (let attempt = 1; attempt <= retries; attempt++) {
      const t0 = Date.now(); reason = null;
      let lastActivity = Date.now(), watchSig = '';
      const pipeOut = idle > 0;
      child = launch(cmd, args, shell, { stdio: pipeOut ? ['inherit', 'pipe', 'pipe'] : 'inherit', env, detached: !WIN });
      lastChild = child.pid ?? lastChild;
      const current = child;
      // Attach every listener before the first await: a child that fails to start or ends fast must never emit into the void.
      const finished = new Promise(ok => { current.on('error', e => ok({ code: 127, err: e.message })); current.on('close', c => ok({ code: c ?? 1 })); });
      if (pipeOut) { current.stdout.on('data', d => { lastActivity = Date.now(); process.stdout.write(d); }); current.stderr.on('data', d => { lastActivity = Date.now(); process.stderr.write(d); }); }
      await saveLocked({ state: 'running', started: t0, child: current.pid });
      const stop = why => { if (reason) return; reason = why; console.error(`[render-queue] ${why}: stopping ${name}`); killTree(current.pid); };
      const timer = setTimeout(() => stop(lane === 'express' && timeout === EXPRESS_CAP ? `EXPRESS CAP (${timeout}s): long jobs go in --lane normal or batch` : `TIMEOUT (${timeout}s)`), timeout * 1000);
      const watcher = idle > 0 ? setInterval(() => {
        if (o.watch) { try { const s = fs.statSync(o.watch); const sig = `${s.size}:${s.mtimeMs}`; if (sig !== watchSig) { watchSig = sig; lastActivity = Date.now(); } } catch {} }
        if (Date.now() - lastActivity > idle * 1000) stop(`IDLE (${idle}s without output or file change)`);
      }, 2000) : null;
      const r = await finished;
      child = null;
      clearTimeout(timer); if (watcher) clearInterval(watcher);
      took = (Date.now() - t0) / 1000; code = reason ? 124 : r.code;
      log(`${name} | ${took.toFixed(0)}s | ${reason ? reason + ' -> 124' : 'exit ' + code}`);
      fs.appendFileSync(HISTORY, JSON.stringify({ type: typeOf(name), sec: Math.round(took), code, at: new Date().toISOString() }) + '\n');
      if (r.err) { console.error(`[render-queue] could not start: ${r.err}`); break; }
      if (reason && attempt < retries && !reason.startsWith('EXPRESS')) { console.error(`[render-queue] retry ${attempt + 1}/${retries}: ${name}`); continue; }
      break;
    }
    fs.mkdirSync(doneDir(), { recursive: true });
    // id, pid and child let `wait` find a finished job by any of them
    writeAtomic(path.join(doneDir(), `${id}.json`), { id, pid: process.pid, child: lastChild, name, code, sec: Math.round(took), finished: Date.now() });
    return code;
  } finally {
    if (testTimer) clearTimeout(testTimer);
    for (const s of SIGNALS) process.removeListener(s, onSignal);
    cleanup();
  }
}

// ---- Commands ----
async function cmdRun(args) {
  const { flags, rest } = parseArgs(args);
  if (!rest.length) { console.error('usage: render-queue.mjs run [--name X] [--lane express|normal|batch] [--timeout s] [--idle s] [--watch file] [--retries n] -- command args'); return 2; }
  if (flags.lane && flags.lane !== true && !LANES.includes(flags.lane)) { console.error(`unknown lane "${flags.lane}" (use ${LANES.join(', ')})`); return 2; }
  const [cmd, ...cargs] = rest;
  return runJob({ cmd, args: cargs, name: flags.name === true ? undefined : flags.name, lane: flags.lane, timeout: flags.timeout, idle: flags.idle, watch: flags.watch, retries: flags.retries });
}

function findTicket(key) {
  for (const pool of ['local', 'cloud']) for (const t of readTickets(pool, { clean: false })) if (t.id === key || String(t.pid) === key || String(t.child) === key || String(t.name).includes(key)) return t;
  return null;
}
// Newest finished job that matches by id, queue pid, child pid or name. A damaged result file is skipped, never fatal.
function lastDone(key) {
  let best = null, files = [];
  try { files = fs.readdirSync(doneDir()); } catch { return null; }
  for (const f of files) {
    let d; try { d = JSON.parse(fs.readFileSync(path.join(doneDir(), f), 'utf8')); } catch { continue; }
    if (!d || typeof d.code !== 'number') continue;
    const hit = d.id === key || String(d.pid) === key || String(d.child) === key || String(d.name || '').includes(key);
    if (hit && (!best || d.finished > best.finished)) best = d;
  }
  return best;
}
async function cmdWait(args) {
  const { flags, positional } = parseArgs(args);
  const key = positional[0]; if (!key) { console.error('usage: render-queue.mjs wait <name|pid|id> [--cap minutes]'); return 2; }
  const capMs = num(flags.cap, 30, { min: 0.01 }) * 60000, t0 = Date.now();
  const first = findTicket(key);
  if (!first) { const d = lastDone(key); if (d) return d.code; console.error(`[render-queue] "${key}" not found`); return 99; }
  while (findTicket(first.id)) { if (Date.now() - t0 > capMs) { console.error('[render-queue] cap reached, the job keeps running'); return 98; } await sleep(1000); }
  const d = lastDone(first.id); return d ? d.code : 3;
}

function cmdStatus() {
  const min = ms => ((Date.now() - ms) / 60000).toFixed(1) + ' min';
  const cap = num(process.env.RQ_CLOUD_CAP_USD, 0, { min: 0 });
  console.log(`free RAM ${(os.freemem() / 2 ** 30).toFixed(1)} GB | slots ${SLOTS} | cloud ${cloudEnabled() ? 'on' : 'off'}${cap ? `, spent this month ${spentInMonth(readLines(LEDGER), monthKey()).toFixed(2)} of ${cap}` : ''}`);
  for (const pool of ['local', 'cloud']) {
    const tickets = readTickets(pool);
    if (!tickets.length) { console.log(`${pool}: empty`); continue; }
    for (const t of tickets) console.log(`${pool.padEnd(5)} ${t.state === 'running' ? (t.orphan ? 'ORPHAN ' : 'RUNNING') : 'WAITING'} [${t.lane}] ${t.name} (${t.state === 'running' ? 'for ' + min(t.started || t.arrived) + ', limit ' + t.timeout + 's' : 'arrived ' + min(t.arrived) + ' ago'}) owner=${t.pid} child=${t.child ?? '-'}`);
  }
  try { console.log('\nlast log lines:\n' + fs.readFileSync(LOG, 'utf8').trim().split('\n').slice(-6).join('\n')); } catch {}
  return 0;
}

// Process list (pid, parent, age in seconds, command line). Best effort, per platform.
export function listProcesses() {
  try {
    if (WIN) {
      const ps = "$ProgressPreference='SilentlyContinue'; Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; pp = $_.ParentProcessId; t = [int64]([DateTimeOffset]$_.CreationDate).ToUnixTimeSeconds(); c = $_.CommandLine } } | ConvertTo-Json -Compress";
      const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
      const arr = [].concat(JSON.parse(out));
      const now = Math.floor(Date.now() / 1000);
      return arr.map(x => ({ pid: x.p, ppid: x.pp, age: now - (x.t || now), cmd: x.c || '' }));
    }
    const out = execFileSync('ps', ['-eo', 'pid=,ppid=,etimes=,args='], { maxBuffer: 64 << 20 }).toString();
    return out.split('\n').map(l => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map(m => ({ pid: +m[1], ppid: +m[2], age: +m[3], cmd: m[4] }));
  } catch { return []; }
}

function cmdStuck() {
  const now = Date.now(); let found = 0;
  const mine = new Set([process.pid]);
  for (const pool of ['local', 'cloud']) for (const t of readTickets(pool, { clean: false })) { // read only: stuck never deletes tickets
    if (t.child) mine.add(t.child); mine.add(t.pid);
    if (t.orphan) { found++; console.log(`ORPHAN   ${t.name}: the queue process (${t.pid}) died, the job (${t.child}) still holds the slot`); }
    else if (t.state === 'running' && t.started && (now - t.started) / 1000 > t.timeout * 1.2 + 30) { found++; console.log(`OVERDUE  ${t.name}: running ${((now - t.started) / 60000).toFixed(0)} min, limit ${t.timeout}s (pid ${t.child})`); }
  }
  const procs = listProcesses(); const parent = new Map(procs.map(p => [p.pid, p.ppid]));
  const inQueue = pid => { for (let p = pid, i = 0; p && i < 40; p = parent.get(p), i++) if (mine.has(p)) return true; return false; };
  // Match the executable name only (not the whole command line), so shells that merely mention "ffmpeg" are ignored.
  const pattern = new RegExp(process.env.RQ_WATCH || '^(ffmpeg|whisper[\\w.-]*|chrome-headless-shell|headless_shell)(\\.exe)?$', 'i');
  const exeOf = cmd => path.basename((cmd.match(/^"([^"]+)"|^(\S+)/) || []).slice(1).find(Boolean) || '');
  const watched = p => pattern.test(exeOf(p.cmd)) || (/^(chrome|chromium|msedge)(\.exe)?$/i.test(exeOf(p.cmd)) && /--headless/.test(p.cmd) && !/--type=/.test(p.cmd));
  const minAge = num(process.env.RQ_STUCK_MIN, 20, { min: 0.01 }) * 60;
  for (const p of procs) if (watched(p) && p.age >= minAge && !inQueue(p.pid)) { found++; console.log(`OUTSIDE-QUEUE pid ${p.pid} running ${(p.age / 60).toFixed(0)} min: ${redact(p.cmd).replace(/\s+/g, ' ').slice(0, 140)}`); }
  if (!found) console.log('nothing stuck');
  else console.log('\nThis command only lists. If you are the coordinator and confirmed the job is dead: RQ_COORDINATOR=1 node render-queue.mjs kill <pid>. Otherwise report the pid to the coordinator.');
  return 0;
}

function cmdKill(args) {
  if (process.env.RQ_COORDINATOR !== '1') { console.error('kill is for the coordinator only (set RQ_COORDINATOR=1 after confirming the job is stuck). Workers: run `stuck` and report the pid.'); return 4; }
  if (!args.length) { console.error('usage: render-queue.mjs kill <pid...>'); return 2; }
  const unsafe = args.filter(a => safePid(a) === null);
  if (unsafe.length) { console.error(`refused: ${unsafe.join(', ')} is not a safe pid (must be an integer above 1 and not this process). Nothing was killed.`); return 2; }
  for (const p of args) { killTree(+p); console.log('killed', p); log(`manual kill ${p}`); }
  return 0;
}

// ---- Cloud overflow ----
const cloudEnabled = () => !!process.env.RQ_CLOUD_CMD && num(process.env.RQ_CLOUD_CAP_USD, 0, { min: 0 }) > 0 && process.env.RQ_CLOUD !== '0';

async function cmdCloudSpend(args) {
  const { flags } = parseArgs(args);
  if (flags.add !== undefined) {
    const usd = Number(flags.add); if (!Number.isFinite(usd)) { console.error('--add needs a number of USD'); return 2; }
    await withLock('ledger', () => fs.appendFileSync(LEDGER, JSON.stringify({ id: `adjust-${Date.now()}`, month: monthKey(), usd, status: 'adjust', note: String(flags.note || '').slice(0, 120) }) + '\n'));
    console.log(`added ${usd} USD to ${monthKey()}`);
  }
  console.log(`${monthKey()}: spent ${spentInMonth(readLines(LEDGER), monthKey()).toFixed(2)} USD, cap ${num(process.env.RQ_CLOUD_CAP_USD, 0, { min: 0 })} USD. Ledger: ${LEDGER}`);
  return 0;
}

async function cmdFinal(args) {
  const { flags, rest } = parseArgs(args);
  const minutes = num(flags.minutes, 1, { min: 0.05 });
  const perMin = num(process.env.RQ_CLOUD_USD_PER_MIN, 0.1, { min: 0.0001 });
  const cap = num(process.env.RQ_CLOUD_CAP_USD, 0, { min: 0 });
  const inside = process.env.RQ_INSIDE === '1';
  const month = monthKey(); // fixed once: the reservation and its settlement must land in the same month, even across midnight on the 1st
  const preview = !!flags.preview || flags.lane === 'express'; // an express job is a preview by definition: never billed to the cloud
  const tickets = readTickets('local');
  const estimateUsd = reserveCost(minutes, perMin);
  const spent = spentInMonth(readLines(LEDGER), month);
  let d = decideDestination({ cloudOn: cloudEnabled() && !inside, capUsd: cap, preview, localWaitMin: estimateWaitMin(tickets, estimateMinOf, SLOTS), queued: tickets.length, spent, estimateUsd,
    minWaitMin: num(process.env.RQ_CLOUD_MIN_WAIT_MIN, 3, { min: 0 }), minQueued: num(process.env.RQ_CLOUD_MIN_QUEUED, 2, { min: 1 }) });
  if (inside && cloudEnabled()) d = { dest: 'local', reason: 'already inside a queued job' };
  if (flags['dry-run']) { console.log(JSON.stringify({ ...d, estimateUsd: +estimateUsd.toFixed(4), spent: +spent.toFixed(4), cap })); return 0; }
  console.error(`[render-queue] final render destination: ${d.dest.toUpperCase()} (${d.reason})`);
  const name = flags.name === true || !flags.name ? 'final render' : flags.name;
  const localEnv = {};
  if (d.dest === 'cloud') {
    const jobId = `cloud-${Date.now()}-${process.pid}`;
    const reserved = await withLock('ledger', () => { // re-check the cap under the lock: two parallel finals must not both fit in the last dollar
      const now = spentInMonth(readLines(LEDGER), month);
      if (now + estimateUsd > cap) return false;
      fs.appendFileSync(LEDGER, JSON.stringify({ id: jobId, month, usd: +estimateUsd.toFixed(4), status: 'reserved', name }) + '\n');
      return true;
    });
    if (reserved) {
      const costFile = path.join(DIR, `${jobId}.cost`);
      log(`${name} | destination=cloud | ${d.reason} | reserved ${estimateUsd.toFixed(2)} USD`);
      const code = await runJob({ pool: 'cloud', name: `cloud ${name}`, cmd: process.env.RQ_CLOUD_CMD, shell: true, timeout: flags.timeout, retries: 1, env: { RQ_CLOUD_MINUTES: String(minutes), RQ_CLOUD_COST_FILE: costFile } });
      let actual = null; try { const txt = fs.readFileSync(costFile, 'utf8').trim(); fs.unlinkSync(costFile); if (txt !== '') actual = Number(txt); } catch {} // empty file = no real cost, keep the reservation
      if (actual !== null && Number.isFinite(actual) && actual >= 0) await withLock('ledger', () => fs.appendFileSync(LEDGER, JSON.stringify({ id: jobId, month, usd: actual, status: 'settled', name }) + '\n'));
      if (code === 0) return 0;
      log(`${name} | cloud failed (exit ${code}): falling back to local`); console.error(`[render-queue] cloud failed (exit ${code})${rest.length ? ': running locally' : ''}`);
      localEnv.RQ_CLOUD_FAILED = '1'; // the local command can read this and skip its own cloud attempt (no double billing)
      if (!rest.length) return code || 1;
    } else console.error('[render-queue] monthly cap would be exceeded (checked under lock): running locally');
  }
  if (!rest.length) { console.error('no local command after --'); return 2; }
  const [cmd, ...cargs] = rest;
  return runJob({ cmd, args: cargs, name, lane: flags.lane, timeout: flags.timeout, idle: flags.idle, env: localEnv });
}

// ---- Entry point (only when executed, so lib users can import listProcesses) ----
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const [action, ...rest] = process.argv.slice(2);
  const table = { run: cmdRun, wait: cmdWait, status: cmdStatus, stuck: cmdStuck, kill: cmdKill, final: cmdFinal, 'cloud-spend': cmdCloudSpend };
  if (!table[action]) { console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 21).map(l => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(action ? 2 : 0); }
  const code = await table[action](rest);
  process.exit(typeof code === 'number' ? code : 0);
}
