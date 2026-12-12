#!/usr/bin/env node
// context-size: how many tokens does an agent session re-read on every message?
// Reads Claude Code session transcripts (*.jsonl). Zero dependencies, Node 18+.
//
//   node context-size.mjs [minutes=15]                      list sessions active in the last N minutes
//   node context-size.mjs --me <unique-marker> [--limit 150]   measure THIS session and answer OK or RESTART
//
// How --me works: the marker is a unique string you put in the command line (for example --me S-1207-1930).
// The harness records your command in the session transcript, so the script finds the one transcript
// that contains the marker. Use a new marker each time, otherwise an old session can match.
//
// Options: --root <dir>   transcripts folder (default: $CONTEXT_ROOT or ~/.claude/projects)
//          --limit <k>    restart threshold in thousands of tokens (default 150, or $CONTEXT_LIMIT_K)
//          --json         machine-readable output
// Exit codes (with --me): 0 = OK, 10 = RESTART, 3 = session not found, 2 = usage error.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Tokens the model had to read for one reply: fresh input + cache reads + cache writes.
export function usageTokens(usage) {
  if (!usage) return 0;
  return (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
}

// Parse a transcript (text of a .jsonl file). Returns the context size after each model reply.
export function scanTranscript(text, marker) {
  const sizes = []; let hasMarker = false;
  for (const line of text.split('\n')) {
    if (!line) continue;
    if (marker && line.includes(marker)) hasMarker = true;
    let row; try { row = JSON.parse(line); } catch { continue; }
    const m = row.message;
    if (m && m.usage && m.model && m.model !== '<synthetic>') sizes.push(usageTokens(m.usage));
  }
  return { sizes, hasMarker };
}

export function decide(tokens, limitK) {
  const k = Math.round(tokens / 1000);
  return { k, limitK, restart: k > limitK };
}

export function findTranscripts(root, minutes, now = Date.now()) {
  const out = [];
  const walk = dir => {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl')) { const mt = fs.statSync(p).mtimeMs; if (now - mt < minutes * 60000) out.push({ file: p, mtime: mt }); }
    }
  };
  walk(root);
  return out;
}

function main(argv) {
  // A value that starts with "--" is the next option, not a value: "--me --limit 150" has no marker.
  const opt = n => { const i = argv.indexOf(n); const v = i >= 0 ? argv[i + 1] : undefined; return v === undefined || v.startsWith('--') ? undefined : v; };
  const WITH_VALUE = new Set(['--me', '--root', '--limit']);
  const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && WITH_VALUE.has(argv[i - 1])));
  const marker = opt('--me');
  const root = opt('--root') || process.env.CONTEXT_ROOT || path.join(os.homedir(), '.claude', 'projects');
  const limitK = Number(opt('--limit') || process.env.CONTEXT_LIMIT_K || 150);
  const asJson = argv.includes('--json');
  if (!Number.isFinite(limitK) || limitK <= 0) { console.error('--limit must be a positive number (thousands of tokens)'); return 2; }
  if (argv.includes('--me') && !marker) { console.error('--me needs a unique marker'); return 2; }
  if (!fs.existsSync(root)) { console.error(`transcripts folder not found: ${root} (use --root or CONTEXT_ROOT)`); return 2; }

  const minutes = marker ? 24 * 60 : (Number(positional.find(a => /^\d+$/.test(a))) || 15); // minutes: positional argument only, never the value of --limit
  const files = findTranscripts(root, minutes).sort((a, b) => b.mtime - a.mtime);
  const short = f => path.basename(f).slice(0, 8);
  const lastOf = s => s.sizes[s.sizes.length - 1] || 0;

  if (!marker) {
    for (const { file } of files) {
      const s = scanTranscript(fs.readFileSync(file, 'utf8'));
      if (!s.sizes.length) continue;
      const row = { session: short(file), turns: s.sizes.length, last3_k: s.sizes.slice(-3).map(x => Math.round(x / 1000)) };
      console.log(asJson ? JSON.stringify(row) : `${row.session} turns ${row.turns} context, last 3 replies: ${row.last3_k.map(x => x + 'k').join(' ')}`);
    }
    return 0;
  }

  for (const { file } of files) { // newest first: the first transcript that holds the marker is this session
    const s = scanTranscript(fs.readFileSync(file, 'utf8'), marker);
    if (!s.hasMarker || !s.sizes.length) continue;
    const d = decide(lastOf(s), limitK);
    const verdict = d.restart ? 'RESTART' : 'OK';
    if (asJson) console.log(JSON.stringify({ session: short(file), turns: s.sizes.length, context_k: d.k, limit_k: limitK, verdict }));
    else console.log(`${short(file)} turns ${s.sizes.length} context last 3: ${s.sizes.slice(-3).map(x => Math.round(x / 1000) + 'k').join(' ')}\n${verdict}: ${d.k}k ${d.restart ? '>' : '<='} ${limitK}k`);
    return d.restart ? 10 : 0;
  }
  console.error('Session with that marker not found. The transcript may not be flushed yet: run the command again. Check --root and that the marker is new and unique.');
  return 3;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) process.exit(main(process.argv.slice(2)));
