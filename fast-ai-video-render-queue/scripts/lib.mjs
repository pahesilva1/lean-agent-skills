// Pure logic for render-queue.mjs: ranking, limits, cloud decision, spend ledger.
// No file or process access here, so everything is unit-testable.

export const LANES = ['express', 'normal', 'batch'];

export function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Automatic limit for a job type: factor x median of past successful durations (seconds).
// Needs at least 3 samples; never below `min`. Returns null when there is not enough history.
export function autoLimit(durations, { min = 300, factor = 10 } = {}) {
  if (durations.length < 3) return null;
  return Math.max(min, median(durations) * factor);
}

// Lane level after anti-starvation promotion (0 = served first).
// A ticket that waited >= promote[lane] minutes moves up one level.
export function level(ticket, now, promote = { batch: 45, normal: 45 }) {
  const base = Math.max(0, LANES.indexOf(ticket.lane));
  const waitedMin = (now - ticket.arrived) / 60000;
  const limit = promote[ticket.lane];
  return limit != null && waitedMin >= limit ? Math.max(0, base - 1) : base;
}

// Who may start now? Returns the id of the waiting ticket that should take a free slot, or null.
// Running tickets are never interrupted. Ties: first come, first served.
export function pickNext(tickets, slots, now, promote) {
  const running = tickets.filter(t => t.state === 'running').length;
  if (running >= slots) return null;
  const waiting = tickets.filter(t => t.state === 'waiting');
  if (!waiting.length) return null;
  waiting.sort((a, b) => level(a, now, promote) - level(b, now, promote) || a.arrived - b.arrived);
  return waiting[0].id;
}

// Rough local wait in minutes: sum of estimated durations of everything running or waiting, divided by slots.
export function estimateWaitMin(tickets, estimateMin, slots = 1) {
  const total = tickets.reduce((sum, t) => sum + estimateMin(t), 0);
  return total / Math.max(1, slots);
}

// ---- Cloud overflow ----

export const monthKey = (d = new Date()) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

// What to reserve before a cloud job starts: estimate x safety factor, never below a floor.
export function reserveCost(minutes, usdPerMin, { factor = 1.5, floor = 0.05 } = {}) {
  return Math.max(minutes * usdPerMin * factor, floor);
}

// Ledger lines: { id, month, usd, status }. The last line of each id wins, so a job can be
// reserved first and settled later with the real cost.
export function spentInMonth(lines, month) {
  const last = new Map();
  for (const l of lines) if (l && l.month === month) last.set(l.id, +l.usd || 0);
  let total = 0;
  for (const v of last.values()) total += v;
  return total;
}

export function decideDestination({ cloudOn, capUsd, preview, localWaitMin, queued, spent, estimateUsd, minWaitMin = 3, minQueued = 2 }) {
  if (!cloudOn) return { dest: 'local', reason: 'cloud off (no command or no monthly cap configured)' };
  if (preview) return { dest: 'local', reason: 'previews and stills always stay local' };
  if (spent + estimateUsd > capUsd) return { dest: 'local', reason: `monthly cap would be exceeded (spent ${spent.toFixed(2)} + ${estimateUsd.toFixed(2)} > ${capUsd})` };
  if (localWaitMin >= minWaitMin) return { dest: 'cloud', reason: `local wait ~${localWaitMin.toFixed(1)} min >= ${minWaitMin}` };
  if (queued >= minQueued) return { dest: 'cloud', reason: `${queued} jobs already queued >= ${minQueued}` };
  return { dest: 'local', reason: 'local queue is short' };
}

// ---- Misc ----

// Mask obvious secrets in a command line before it is stored in a ticket or printed.
export function redact(text) {
  return String(text)
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s\/:@]+:[^\s\/@]+@/gi, '$1***@')   // credentials inside a URL
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer ***')
    .replace(/((?:--?)?[\w-]*(?:key|token|secret|password|passwd)[\w-]*[=\s:]+)(\S+)/gi, '$1***')
    .replace(/\b(?:sk|pk|ghp|gho|xox[bap])[-_][A-Za-z0-9_-]{8,}/g, '***')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{10,}/g, '***')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '***')
    .replace(/\bAKIA[0-9A-Z]{12,}/g, '***');
}

// A pid that is safe to signal: an integer above 1 that is not this process.
// (0 and negative numbers address whole process groups on POSIX, 1 is init.)
export function safePid(value, self = process.pid) {
  const n = typeof value === 'number' ? value : (/^\d+$/.test(String(value)) ? Number(value) : NaN);
  return Number.isSafeInteger(n) && n > 1 && n !== self ? n : null;
}

// Windows only: npm, npx and .cmd/.bat files need cmd.exe, which re-parses the command line.
// Quote every argument that has anything beyond plain characters: wrap in double quotes and double the inner ones.
// "%VAR%" is still expanded by cmd.exe inside quotes and "!" by delayed expansion: keep those out of arguments.
export function winQuote(arg) {
  const a = String(arg);
  if (a !== '' && /^[A-Za-z0-9_.,:=\/\\@+-]+$/.test(a)) return a;
  // Backslashes are literal unless they come right before a quote (MSVCRT rules): double the runs before an inner quote and before the closing one.
  return '"' + a.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1') + '"';
}
export const winCommandLine = (cmd, args = []) => [cmd, ...args].map(winQuote).join(' ');

const BOOLEAN_FLAGS = new Set(['preview', 'dry-run']);

// Split argv into flags (before `--`) and the command (after `--`). Flags: --name value, --flag.
export function parseArgs(argv) {
  const cut = argv.indexOf('--');
  const head = cut < 0 ? argv : argv.slice(0, cut);
  const rest = cut < 0 ? [] : argv.slice(cut + 1);
  const flags = {}; const positional = [];
  for (let i = 0; i < head.length; i++) {
    const a = head[i];
    if (a.startsWith('--')) {
      const next = head[i + 1];
      if (BOOLEAN_FLAGS.has(a.slice(2)) || next === undefined || next.startsWith('--')) flags[a.slice(2)] = true;
      else { flags[a.slice(2)] = next; i++; }
    } else positional.push(a);
  }
  return { flags, positional, rest };
}

// A positive number from an env/flag value, or the default. Garbage never becomes NaN.
export function num(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  const n = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
