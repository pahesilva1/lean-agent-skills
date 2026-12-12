import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { usageTokens, scanTranscript, decide } from './context-size.mjs';
import { checkState } from './check-state.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIZE = path.join(HERE, 'context-size.mjs');
const CHECK = path.join(HERE, 'check-state.mjs');

const reply = (inp, read, write, extra = {}) => JSON.stringify({ message: { model: 'some-model', usage: { input_tokens: inp, cache_read_input_tokens: read, cache_creation_input_tokens: write }, content: 'x' }, ...extra });
const user = text => JSON.stringify({ message: { role: 'user', content: text } });
function transcriptDir(sessions) { // sessions: { 'name.jsonl': [lines] }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-test-'));
  fs.mkdirSync(path.join(root, 'proj'));
  for (const [n, lines] of Object.entries(sessions)) fs.writeFileSync(path.join(root, 'proj', n), lines.join('\n') + '\n');
  return root;
}
const run = (script, args, env = {}) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

test('usageTokens adds fresh input, cache reads and cache writes', () => {
  assert.equal(usageTokens({ input_tokens: 10, cache_read_input_tokens: 600000, cache_creation_input_tokens: 5 }), 600015);
  assert.equal(usageTokens(undefined), 0);
});

test('scanTranscript ignores synthetic and malformed lines, finds the marker', () => {
  const text = [reply(1, 1000, 0), 'not json', JSON.stringify({ message: { model: '<synthetic>', usage: { input_tokens: 99999 } } }), user('run context-size --me MARK-1'), reply(2, 2000, 0)].join('\n');
  const s = scanTranscript(text, 'MARK-1');
  assert.deepEqual(s.sizes, [1001, 2002]);
  assert.equal(s.hasMarker, true);
  assert.equal(scanTranscript(text, 'OTHER').hasMarker, false);
});

test('decide rounds to thousands and restarts only above the limit', () => {
  assert.deepEqual(decide(150000, 150), { k: 150, limitK: 150, restart: false });
  assert.equal(decide(151000, 150).restart, true);
});

test('--me answers RESTART (exit 10) above the limit and OK (exit 0) below it', () => {
  const root = transcriptDir({ 'aaaaaaaa-big.jsonl': [reply(1, 200000, 0), user('node context-size.mjs --me BIG-1'), reply(1, 640000, 0)], 'bbbbbbbb-small.jsonl': [reply(1, 40000, 0), user('node context-size.mjs --me SMALL-1'), reply(1, 62000, 0)] });
  const big = run(SIZE, ['--me', 'BIG-1', '--root', root]);
  assert.equal(big.status, 10); assert.match(big.stdout, /RESTART: 640k > 150k/);
  const small = run(SIZE, ['--me', 'SMALL-1', '--root', root]);
  assert.equal(small.status, 0); assert.match(small.stdout, /OK: 62k <= 150k/);
  assert.equal(run(SIZE, ['--me', 'SMALL-1', '--root', root, '--limit', '50']).status, 10);   // a lower limit flips it
});

test('--me with an unknown marker exits 3, a missing folder or bad limit exits 2', () => {
  const root = transcriptDir({ 'a.jsonl': [reply(1, 1000, 0)] });
  assert.equal(run(SIZE, ['--me', 'NOPE-1', '--root', root]).status, 3);
  assert.equal(run(SIZE, ['--me', 'x', '--root', path.join(root, 'missing')]).status, 2);
  assert.equal(run(SIZE, ['--me', 'x', '--root', root, '--limit', 'abc']).status, 2);
  assert.equal(run(SIZE, ['--me']).status, 2);
});

test('--json output and listing mode', () => {
  const root = transcriptDir({ 'cccccccc-x.jsonl': [reply(1, 1000, 0), user('--me J-1'), reply(1, 3000, 0)] });
  const j = JSON.parse(run(SIZE, ['--me', 'J-1', '--root', root, '--json']).stdout);
  assert.equal(j.verdict, 'OK'); assert.equal(j.context_k, 3); assert.equal(j.turns, 2);
  const list = run(SIZE, ['--root', root]).stdout;
  assert.match(list, /cccccccc turns 2/);
});

test('checkState: the shipped template passes; long, incomplete or secret-bearing files fail', () => {
  const template = fs.readFileSync(path.join(HERE, '..', 'templates', 'state-template.md'), 'utf8');
  assert.deepEqual(checkState(template), []);
  assert.match(checkState(template + '\nx\n'.repeat(60)).join(' '), /limit is 60/);
  assert.match(checkState('# only a title').join('\n'), /missing section/);
  assert.match(checkState(template + '\napi_key = abcdefghijklmnop1234\n').join(' '), /looks like a secret/);
  assert.match(checkState(template + '\nsk-abcdefghijklmnopqrstuv\n').join(' '), /looks like a secret/);
});

test('check-state CLI exit codes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-test-'));
  const good = path.join(dir, 'good.md'); fs.copyFileSync(path.join(HERE, '..', 'templates', 'state-template.md'), good);
  assert.equal(run(CHECK, [good]).status, 0);
  assert.equal(run(CHECK, [path.join(dir, 'missing.md')]).status, 1);
  assert.equal(run(CHECK, []).status, 2);
});

test('--me followed by another option has no marker (exit 2), and --limit never becomes the minutes window', () => {
  const root = transcriptDir({ 'dddddddd-old.jsonl': [reply(1, 5000, 0)] });
  const old = new Date(Date.now() - 100 * 60000); fs.utimesSync(path.join(root, 'proj', 'dddddddd-old.jsonl'), old, old);   // 100 minutes old
  assert.equal(run(SIZE, ['--me', '--limit', '150', '--root', root]).status, 2);
  // listing mode: default window is 15 minutes. Before the fix "--limit 200" was read as "200 minutes" and listed this old session.
  assert.equal(run(SIZE, ['--root', root, '--limit', '200']).stdout.trim(), '');
  assert.match(run(SIZE, ['120', '--root', root]).stdout, /dddddddd turns 1/);        // a positional number still sets the window
  assert.equal(run(SIZE, ['--root', root, '--me', '--json']).status, 2);              // "--json" is not a marker either
});

test('checkState: paths and references are not secrets, real values still are', () => {
  const template = fs.readFileSync(path.join(HERE, '..', 'templates', 'state-template.md'), 'utf8');
  for (const ok of ['api_key: ~/.config/service/key.txt', 'token = $SERVICE_TOKEN', 'password: ./secrets/pw.txt', 'secret=/run/secrets/db_password', 'token: %SERVICE_TOKEN%', 'api_key = C:/keys/service.txt', 'token: ${SERVICE_TOKEN}'])
    assert.deepEqual(checkState(template + '\n' + ok + '\n', 80), [], ok);
  for (const bad of ['api_key = abcdefghijklmnop1234', 'password: hunter2hunter2', 'token: ghp_abcdefghijklmnopqrstuvwxyz0123', 'AKIAABCDEFGHIJKLMNOP', 'github_pat_11ABCDEFG_xyz123456'])
    assert.match(checkState(template + '\n' + bad + '\n', 80).join(' '), /looks like a secret/, bad);
});
