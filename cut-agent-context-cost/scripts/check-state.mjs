#!/usr/bin/env node
// check-state: validate a restart state file before you restart.
//   node check-state.mjs <state-file> [--max-lines 60]
// Fails (exit 1) when the file is missing, longer than the limit, lacks a required section,
// or contains something that looks like a secret. Exit 2 = usage error.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED = ['## Role', '## In progress', '## Waiting on a human', '## Next steps', '## Key files'];
const SECRET_SHAPE = /\b(sk|pk|ghp|gho|xox[bap])[-_][A-Za-z0-9_-]{16,}|\bgithub_pat_[A-Za-z0-9_]{10,}|\bAKIA[0-9A-Z]{12,}|\bAIza[0-9A-Za-z_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const ASSIGNED = /\b(api[_-]?key|secret|password|token)\s*[:=]\s*(\S{8,})/gi;
// A value that is a path or a reference ("~/.config/x", "/run/secrets/x", "./pw.txt", "$MY_TOKEN", "%TOKEN%", "C:\x") says where the secret lives, which is what the state file should say.
const REFERENCE = /^["'`]?(~[\/\\]|\.{1,2}[\/\\]|[\/\\]|\$\{?\w|%\w+%|[A-Za-z]:[\/\\])/;

export function looksSecret(line) {
  if (SECRET_SHAPE.test(line)) return true;
  for (const m of line.matchAll(ASSIGNED)) if (!REFERENCE.test(m[2])) return true;
  return false;
}

export function checkState(text, maxLines = 60) {
  const problems = [];
  const lines = text.replace(/\n$/, '').split('\n');
  if (lines.length > maxLines) problems.push(`${lines.length} lines, limit is ${maxLines}: summarize, link to files instead of pasting`);
  for (const h of REQUIRED) if (!text.includes(h)) problems.push(`missing section "${h}"`);
  lines.forEach((l, i) => { if (looksSecret(l)) problems.push(`line ${i + 1} looks like a secret: remove it and reference where it is stored`); });
  return problems;
}

function main(argv) {
  const file = argv.find(a => !a.startsWith('--') && !/^\d+$/.test(a));
  const i = argv.indexOf('--max-lines'); const max = i >= 0 ? Number(argv[i + 1]) : 60;
  if (!file || !Number.isFinite(max) || max < 1) { console.error('usage: check-state.mjs <state-file> [--max-lines 60]'); return 2; }
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch { console.error(`cannot read ${file}`); return 1; }
  const problems = checkState(text, max);
  if (problems.length) { for (const p of problems) console.error('- ' + p); return 1; }
  console.log(`state ok (${text.split('\n').length} lines)`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) process.exit(main(process.argv.slice(2)));
