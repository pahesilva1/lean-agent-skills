import test from 'node:test';
import assert from 'node:assert/strict';
import { median, autoLimit, level, pickNext, estimateWaitMin, monthKey, reserveCost, spentInMonth, decideDestination, redact, parseArgs, num } from './lib.mjs';

const T = (id, lane, arrived, state = 'waiting') => ({ id, lane, arrived, state });
const NOW = 10_000_000;

test('median', () => { assert.equal(median([]), 0); assert.equal(median([3, 1, 2]), 2); assert.equal(median([1, 2, 3, 4]), 2.5); });

test('autoLimit needs 3 samples and respects the floor', () => {
  assert.equal(autoLimit([10, 20]), null);
  assert.equal(autoLimit([10, 20, 30]), 300);            // 10 x 20 = 200 < floor 300
  assert.equal(autoLimit([100, 100, 100]), 1000);
  assert.equal(autoLimit([100, 100, 100], { min: 50, factor: 3 }), 300);
});

test('pickNext: lanes first, then arrival order', () => {
  const t = [T('a', 'batch', NOW - 1000), T('b', 'normal', NOW - 500), T('c', 'express', NOW - 100)];
  assert.equal(pickNext(t, 1, NOW), 'c');
  assert.equal(pickNext([T('a', 'normal', NOW - 2), T('b', 'normal', NOW - 1)], 1, NOW), 'a');
});

test('pickNext: never interrupts, respects slots', () => {
  const t = [T('r', 'batch', NOW - 9, 'running'), T('w', 'express', NOW)];
  assert.equal(pickNext(t, 1, NOW), null);
  assert.equal(pickNext(t, 2, NOW), 'w');
  assert.equal(pickNext([], 1, NOW), null);
});

test('promotion: a batch job that waited long enough beats a fresh normal one, never an express one', () => {
  const old = T('old', 'batch', NOW - 46 * 60000);
  assert.equal(level(old, NOW), 1);
  assert.equal(pickNext([old, T('fresh', 'normal', NOW - 1000)], 1, NOW), 'old');   // same level 1, arrived first
  assert.equal(pickNext([old, T('ex', 'express', NOW)], 1, NOW), 'ex');
});

test('estimateWaitMin divides by slots', () => {
  assert.equal(estimateWaitMin([{}, {}], () => 4, 1), 8);
  assert.equal(estimateWaitMin([{}, {}], () => 4, 2), 4);
});

test('reserveCost has a floor', () => { assert.ok(Math.abs(reserveCost(1, 0.1) - 0.15) < 1e-9); assert.equal(reserveCost(0.01, 0.1), 0.05); });

test('spentInMonth: last line of each id wins, other months ignored', () => {
  const lines = [{ id: 'a', month: '2026-12', usd: 1 }, { id: 'a', month: '2026-12', usd: 0.4 }, { id: 'b', month: '2026-12', usd: 2 }, { id: 'c', month: '2026-11', usd: 99 }];
  assert.equal(spentInMonth(lines, '2026-12'), 2.4);
  assert.equal(monthKey(new Date(Date.UTC(2026, 11, 31))), '2026-12');
});

test('decideDestination', () => {
  const base = { cloudOn: true, capUsd: 20, preview: false, localWaitMin: 0, queued: 0, spent: 0, estimateUsd: 0.5 };
  assert.equal(decideDestination({ ...base }).dest, 'local');                               // short queue
  assert.equal(decideDestination({ ...base, localWaitMin: 5 }).dest, 'cloud');
  assert.equal(decideDestination({ ...base, queued: 2 }).dest, 'cloud');
  assert.equal(decideDestination({ ...base, localWaitMin: 5, preview: true }).dest, 'local');
  assert.equal(decideDestination({ ...base, localWaitMin: 5, cloudOn: false }).dest, 'local');
  assert.equal(decideDestination({ ...base, localWaitMin: 5, spent: 19.8 }).dest, 'local');   // cap
  assert.equal(decideDestination({ ...base, localWaitMin: 5, spent: 19.5 }).dest, 'cloud');   // exactly at the cap still fits
});

test('redact hides secrets but keeps normal text', () => {
  assert.equal(redact('render --token abc123 out.mp4'), 'render --token *** out.mp4');
  assert.equal(redact('API_KEY=supersecret node x.js'), 'API_KEY=*** node x.js');
  assert.ok(!redact('curl -H sk-abcdefgh12345678').includes('abcdefgh'));
  assert.equal(redact('ffmpeg -i in.mp4 out.mp4'), 'ffmpeg -i in.mp4 out.mp4');
});

test('parseArgs splits flags and command at --', () => {
  const r = parseArgs(['--name', 'X', '--preview', 'pos', '--', 'ffmpeg', '--version']);
  assert.deepEqual(r.flags, { name: 'X', preview: true });
  assert.deepEqual(r.positional, ['pos']);
  assert.deepEqual(r.rest, ['ffmpeg', '--version']);
});

test('num never returns NaN', () => {
  assert.equal(num('abc', 5), 5); assert.equal(num(undefined, 5), 5); assert.equal(num('7', 5), 7);
  assert.equal(num('100', 5, { max: 10 }), 10); assert.equal(num('-3', 5, { min: 1 }), 1);
});
