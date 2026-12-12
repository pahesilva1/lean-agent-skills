// Integration tests: real child processes, a throwaway RQ_DIR, short jobs (a few seconds in total).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'render-queue.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rq-test-'));
const baseEnv = dir => ({ ...process.env, RQ_DIR: dir, RQ_RAM_FLOOR_GB: '0', RQ_SLOTS: '1', RQ_INSIDE: '', RQ_COORDINATOR: '', RQ_CLOUD_CMD: '', RQ_CLOUD_CAP_USD: '' });
const cli = (dir, args, extra = {}) => spawnSync(process.execPath, [CLI, ...args], { env: { ...baseEnv(dir), ...extra }, encoding: 'utf8' });
const cliAsync = (dir, args, extra = {}) => new Promise(ok => { const p = spawn(process.execPath, [CLI, ...args], { env: { ...baseEnv(dir), ...extra }, stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d); p.on('close', code => ok({ code, out })); });
const sleepJob = (file, ms) => `require('fs').appendFileSync(${JSON.stringify(file)}, 'start ' + Date.now() + '\\n'); setTimeout(() => { require('fs').appendFileSync(${JSON.stringify(file)}, 'end ' + Date.now() + '\\n'); }, ${ms});`;

test('two jobs never overlap with one slot', async () => {
  const dir = tmp(), f1 = path.join(dir, 'a.txt'), f2 = path.join(dir, 'b.txt');
  const [r1, r2] = await Promise.all([
    cliAsync(dir, ['run', '--name', 'jobA', '--', process.execPath, '-e', sleepJob(f1, 1200)]),
    cliAsync(dir, ['run', '--name', 'jobB', '--', process.execPath, '-e', sleepJob(f2, 1200)]),
  ]);
  assert.equal(r1.code, 0); assert.equal(r2.code, 0);
  const t = f => Object.fromEntries(fs.readFileSync(f, 'utf8').trim().split('\n').map(l => l.split(' ')));
  const [a, b] = [t(f1), t(f2)];
  const aFirst = +a.start < +b.start;
  const [first, second] = aFirst ? [a, b] : [b, a];
  assert.ok(+second.start >= +first.end - 50, `second started (${second.start}) before the first ended (${first.end})`);
});

test('timeout stops the job with exit 124', () => {
  const dir = tmp();
  const t0 = Date.now();
  const r = cli(dir, ['run', '--name', 'slow', '--timeout', '1', '--retries', '1', '--', process.execPath, '-e', 'setTimeout(()=>{}, 30000)']);
  assert.equal(r.status, 124);
  assert.ok(Date.now() - t0 < 15000, 'job was not stopped in time');
});

test('idle watchdog stops a silent job', () => {
  const dir = tmp();
  const r = cli(dir, ['run', '--name', 'silent', '--idle', '3', '--retries', '1', '--', process.execPath, '-e', 'setTimeout(()=>{}, 30000)']);
  assert.equal(r.status, 124);
  assert.match(r.stderr, /IDLE/);
});

test('express lane has a cap and does not retry', () => {
  const dir = tmp();
  const r = cli(dir, ['run', '--lane', 'express', '--name', 'prev', '--timeout', '1', '--', process.execPath, '-e', 'setTimeout(()=>{}, 30000)']);
  assert.equal(r.status, 124);
});

test('job exit code passes through, and a bad lane is a usage error', () => {
  const dir = tmp();
  assert.equal(cli(dir, ['run', '--', process.execPath, '-e', 'process.exit(7)']).status, 7);
  assert.equal(cli(dir, ['run', '--lane', 'urgent', '--', process.execPath, '-e', '0']).status, 2);
  assert.equal(cli(dir, ['run']).status, 2);
});

test('wait returns the finished job code, 99 for unknown', async () => {
  const dir = tmp();
  const r = await cliAsync(dir, ['run', '--name', 'quick', '--', process.execPath, '-e', 'process.exit(5)']);
  assert.equal(r.code, 5);
  assert.equal(cli(dir, ['wait', 'quick', '--cap', '0.1']).status, 5);
  assert.equal(cli(dir, ['wait', 'does-not-exist']).status, 99);
});

test('kill is refused without RQ_COORDINATOR=1', () => {
  const dir = tmp();
  const r = cli(dir, ['kill', '999999']);
  assert.equal(r.status, 4);
  assert.match(r.stderr, /coordinator/);
  assert.equal(cli(dir, ['kill', '2147483000'], { RQ_COORDINATOR: '1' }).status, 0);   // a pid that cannot exist: tests never signal a real process
});

test('status and stuck run on an empty queue', () => {
  const dir = tmp();
  assert.equal(cli(dir, ['status']).status, 0);
  const s = cli(dir, ['stuck']);
  assert.equal(s.status, 0);
});

test('final: cloud off by default, previews stay local, cap blocks cloud', () => {
  const dir = tmp();
  const dry = (extra, args = []) => JSON.parse(cli(dir, ['final', '--minutes', '2', '--dry-run', ...args], extra).stdout);
  assert.equal(dry({}).dest, 'local');
  const cloud = { RQ_CLOUD_CMD: 'echo cloud', RQ_CLOUD_CAP_USD: '10', RQ_CLOUD_MIN_QUEUED: '1', RQ_CLOUD_MIN_WAIT_MIN: '0' };
  assert.equal(dry(cloud).dest, 'cloud');
  assert.equal(dry(cloud, ['--preview']).dest, 'local');
  fs.writeFileSync(path.join(dir, 'cloud-spend.jsonl'), JSON.stringify({ id: 'x', month: new Date().toISOString().slice(0, 7), usd: 9.95, status: 'adjust' }) + '\n');
  const capped = dry(cloud);
  assert.equal(capped.dest, 'local'); assert.match(capped.reason, /cap/);
});

test('final: cloud command runs, reserves spend, and the real cost from the cost file replaces the estimate', () => {
  const dir = tmp();
  const script = `require('fs').writeFileSync(process.env.RQ_CLOUD_COST_FILE, '0.07')`;
  const cmd = `"${process.execPath}" -e "${script}"`;
  const r = cli(dir, ['final', '--minutes', '2', '--', process.execPath, '-e', 'process.exit(9)'], { RQ_CLOUD_CMD: cmd, RQ_CLOUD_CAP_USD: '10', RQ_CLOUD_MIN_QUEUED: '1', RQ_CLOUD_MIN_WAIT_MIN: '0' });
  assert.equal(r.status, 0, r.stderr);             // the cloud path succeeded, the local command (exit 9) never ran
  const out = cli(dir, ['cloud-spend'], { RQ_CLOUD_CAP_USD: '10' }).stdout;
  assert.match(out, /spent 0\.07 USD/);
});

test('final: when the cloud command fails the local command runs', () => {
  const dir = tmp();
  const r = cli(dir, ['final', '--minutes', '1', '--', process.execPath, '-e', 'process.exit(0)'], { RQ_CLOUD_CMD: `"${process.execPath}" -e "process.exit(3)"`, RQ_CLOUD_CAP_USD: '10', RQ_CLOUD_MIN_QUEUED: '1', RQ_CLOUD_MIN_WAIT_MIN: '0' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /cloud failed/);
});

test('a job started inside a queued job runs directly (no self-deadlock)', () => {
  const dir = tmp();
  const inner = `const {spawnSync}=require('child_process');const r=spawnSync(process.execPath,[${JSON.stringify(CLI)},'run','--','${process.execPath.replace(/\\/g, '\\\\')}','-e','process.exit(0)'],{stdio:'inherit'});process.exit(r.status)`;
  const r = cli(dir, ['run', '--name', 'outer', '--timeout', '60', '--', process.execPath, '-e', inner]);
  assert.equal(r.status, 0, r.stderr);
});

test('stuck and status report an orphaned job', async () => {
  const dir = tmp();
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 12000)'], { stdio: 'ignore' });
  try {
    // an orphan: its queue process (pid 1 is never ours to signal, so use a pid that cannot be alive) is dead, the job is alive
    const q = path.join(dir, 'queue-local'); fs.mkdirSync(q, { recursive: true });
    fs.writeFileSync(path.join(q, '0000000000001-1-orph.json'), JSON.stringify({ name: 'render X', lane: 'normal', arrived: Date.now(), pid: 2147483000, child: sleeper.pid, state: 'running', started: Date.now(), timeout: 1800 }));
    await new Promise(r => setTimeout(r, 1500));
    const out = cli(dir, ['stuck'], { RQ_WATCH: '^node(\.exe)?$', RQ_STUCK_MIN: '0.01' }).stdout;
    assert.match(out, /ORPHAN\s+render X/);
    assert.match(cli(dir, ['status']).stdout, /ORPHAN/);
  } finally { sleeper.kill(); }
});
