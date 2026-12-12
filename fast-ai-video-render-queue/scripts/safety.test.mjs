// Safety tests: unsafe pids, half-written tickets, cmd.exe quoting, finished-job lookup, express as preview.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safePid, winQuote, winCommandLine, redact } from './lib.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'render-queue.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rq-safety-'));
const baseEnv = dir => ({ ...process.env, RQ_DIR: dir, RQ_RAM_FLOOR_GB: '0', RQ_SLOTS: '1', RQ_INSIDE: '', RQ_COORDINATOR: '', RQ_CLOUD_CMD: '', RQ_CLOUD_CAP_USD: '' });
const cli = (dir, args, extra = {}, opts = {}) => spawnSync(process.execPath, [CLI, ...args], { env: { ...baseEnv(dir), ...extra }, encoding: 'utf8', ...opts });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- 1. unsafe pids ----
test('safePid refuses 0, 1, negatives, non-numbers and our own pid', () => {
  for (const bad of [0, 1, -1, '0', '1', '-5', '12a', '', 1.5, NaN, undefined, process.pid]) assert.equal(safePid(bad), null, String(bad));
  assert.equal(safePid(1234), 1234);
  assert.equal(safePid('4321'), 4321);
});

test('kill refuses 0, 1, negative and malformed pids, and kills nothing', () => {
  const dir = tmp();
  for (const bad of ['0', '1', '-1', 'abc']) {
    const r = cli(dir, ['kill', bad], { RQ_COORDINATOR: '1' });
    assert.equal(r.status, 2, `kill ${bad} should be refused`);
    assert.match(r.stderr, /not a safe pid/);
  }
  const mixed = cli(dir, ['kill', '999999', '0'], { RQ_COORDINATOR: '1' });
  assert.equal(mixed.status, 2); assert.doesNotMatch(mixed.stdout, /killed/); // one bad pid refuses the whole call
});

test('kill really stops a safe pid', async () => {
  const dir = tmp();
  const victim = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], { stdio: 'ignore' });
  const closed = new Promise(ok => victim.on('close', ok));
  const r = cli(dir, ['kill', String(victim.pid)], { RQ_COORDINATOR: '1' });
  assert.equal(r.status, 0);
  await Promise.race([closed, sleep(5000).then(() => { victim.kill(); throw new Error('victim still alive'); })]);
});

// ---- 2. half-written tickets keep their slot ----
test('an unreadable young ticket holds the slot; an old one is removed', async () => {
  const dir = tmp(), q = path.join(dir, 'queue-local'); fs.mkdirSync(q, { recursive: true });
  const broken = path.join(q, '0000000000001-1-half.json');
  fs.writeFileSync(broken, '{"name":"half writt');           // not valid JSON, mtime = now
  const marker = path.join(dir, 'ran.txt');
  const job = spawn(process.execPath, [CLI, 'run', '--name', 'after', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`], { env: baseEnv(dir), stdio: 'ignore' });
  const closed = new Promise(ok => job.on('close', ok));
  await sleep(2500);
  assert.equal(fs.existsSync(marker), false, 'job started although a half-written ticket held the slot');
  const old = new Date(Date.now() - 5 * 60000); fs.utimesSync(broken, old, old);   // now it is stale garbage
  assert.equal(await closed, 0);
  assert.equal(fs.existsSync(marker), true);
  assert.equal(fs.existsSync(broken), false, 'stale unreadable ticket should have been removed');
});

test('stuck does not delete tickets (read only)', () => {
  const dir = tmp(), q = path.join(dir, 'queue-local'); fs.mkdirSync(q, { recursive: true });
  const dead = path.join(q, '0000000000001-1-dead.json');
  fs.writeFileSync(dead, JSON.stringify({ name: 'dead', lane: 'normal', arrived: Date.now(), pid: 2147483000, state: 'running', timeout: 60 }));
  cli(dir, ['stuck']);
  assert.equal(fs.existsSync(dead), true);
  cli(dir, ['status']);                                       // status may clean
  assert.equal(fs.existsSync(dead), false);
});

// ---- 3. cmd.exe quoting ----
test('winQuote keeps plain arguments and quotes risky ones', () => {
  assert.equal(winQuote('out.mp4'), 'out.mp4');
  assert.equal(winQuote('C:\\video\\in-1.mp4'), 'C:\\video\\in-1.mp4');
  assert.equal(winQuote('a b'), '"a b"');
  assert.equal(winQuote('x&y'), '"x&y"');
  assert.equal(winQuote('a|b>c'), '"a|b>c"');
  assert.equal(winQuote('say "hi"'), '"say ""hi"""');
  assert.equal(winQuote(''), '""');
  assert.equal(winQuote('C:\\my folder\\'), '"C:\\my folder\\\\"');   // trailing backslash doubled before the closing quote
  assert.equal(winQuote('x\\"y'), '"x\\\\""y"');                      // backslash before an inner quote doubled
  assert.equal(winCommandLine('npm', ['run', 'build all', '--flag=1']), 'npm run "build all" --flag=1');
});

test('a .cmd file receives arguments with spaces, &, > and quotes intact (Windows)', { skip: process.platform !== 'win32' }, () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'w.js'), "require('fs').writeFileSync(process.env.RQ_OUT, JSON.stringify(process.argv.slice(2)))");
  fs.writeFileSync(path.join(dir, 'echo.cmd'), '@echo off\r\n"%RQ_NODE%" "%~dp0w.js" %*\r\n');
  const out = path.join(dir, 'args.json');
  const args = ['a b&c', 'x>y', 'p|q', 'say "hi"', 'plain.mp4', 'C:\\my folder\\', 'x\\"y', 'next'];
  const r = cli(dir, ['run', '--name', 'cmdtest', '--', path.join(dir, 'echo.cmd'), ...args], { RQ_NODE: process.execPath, RQ_OUT: out }, { cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), args);
  assert.equal(fs.existsSync(path.join(dir, 'y')), false, '"x>y" was interpreted as a redirect');
});

// ---- 7. wait on a finished job ----
test('wait finds a finished job by id, queue pid, child pid or name; damaged result files are skipped', () => {
  const dir = tmp();
  assert.equal(cli(dir, ['run', '--name', 'finished-job', '--', process.execPath, '-e', 'process.exit(6)']).status, 6);
  const done = path.join(dir, 'done');
  fs.writeFileSync(path.join(done, '0000-damaged.json'), '{"nam');            // must not break the lookup
  const rec = JSON.parse(fs.readFileSync(path.join(done, fs.readdirSync(done).find(f => !f.includes('damaged'))), 'utf8'));
  assert.ok(rec.id && rec.pid && rec.child, 'done record should carry id, pid and child');
  for (const key of [rec.id, String(rec.pid), String(rec.child), 'finished-job']) assert.equal(cli(dir, ['wait', key, '--cap', '0.1']).status, 6, `wait ${key}`);
  assert.equal(cli(dir, ['wait', 'nothing-like-this']).status, 99);
});

// ---- 8. redact ----
test('redact covers Bearer, URL credentials, AIza, AKIA and github_pat_', () => {
  const secrets = ['abc.DEF-123_xyz', 'hunter2', 'AIzaSyA1234567890123456789012', 'AKIAABCDEFGHIJKLMNOP', 'github_pat_11ABCDEFG_xyz123456'];
  const line = `curl -H "Authorization: Bearer ${secrets[0]}" https://bob:${secrets[1]}@host/x ${secrets[2]} ${secrets[3]} ${secrets[4]} out.mp4`;
  const out = redact(line);
  for (const s of secrets) assert.ok(!out.includes(s), `${s} leaked: ${out}`);
  assert.match(out, /Bearer \*\*\*/); assert.match(out, /https:\/\/\*\*\*@host\/x/);
  assert.ok(out.endsWith('out.mp4'));
  assert.equal(redact('ssh://git@host/repo.git'), 'ssh://git@host/repo.git');   // user without password is not a secret
});

// ---- 11. express is a preview ----
test('final --lane express never goes to the cloud', () => {
  const dir = tmp();
  const cloud = { RQ_CLOUD_CMD: 'echo cloud', RQ_CLOUD_CAP_USD: '10', RQ_CLOUD_MIN_QUEUED: '1', RQ_CLOUD_MIN_WAIT_MIN: '0' };
  const dry = extra => JSON.parse(cli(dir, ['final', '--minutes', '2', '--dry-run', ...extra], cloud).stdout);
  assert.equal(dry([]).dest, 'cloud');
  assert.equal(dry(['--lane', 'express']).dest, 'local');
});
