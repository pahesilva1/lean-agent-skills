---
name: fast-ai-video-render-queue
description: Render AI-generated video fast without freezing your laptop. One heavy job at a time across every agent and script, overflow of final renders to cloud GPUs or CPUs under a monthly spend cap, and detection of stuck renders. Use before any video render, ffmpeg encode, Whisper run or heavy build, or when the machine is slow or a render looks stuck.
---

# Fast AI video render queue

Several agents rendering at once (headless Chrome frames, ffmpeg, Whisper, builds) will freeze a laptop and make every render slower than running them one after another. This skill gives all of them one shared queue, a cloud escape hatch for the final render, and a way to find and stop renders that hang.

The tool is `scripts/render-queue.mjs`: one file plus `lib.mjs`, no dependencies, Node 18+, Windows, macOS and Linux. All state lives in `RQ_DIR` (default `~/.render-queue`).

## When to use
- Before any render, video encode, transcription or heavy build.
- When the machine is slow, or someone says a render is stuck.
- When final renders pile up and you want the overflow to run in the cloud with a hard monthly cost cap.

## Rules for every agent on the machine
1. **Every heavy job goes through the queue.** Never start two in parallel, not even "one per language".
2. **Previews, frame checks and contact sheets use `--lane express`.** Batches of many videos use `--lane batch`. Everything else is `normal`. When unsure, pass nothing.
3. **Render the full video only when it is finished.** Review with frames or a short range. Re-render only the part that changed.
4. **A script that renders calls the queue itself** (see "Use it from a script"), and closes its browser and ffmpeg even on error.
5. **Stuck jobs: only the coordinator stops them.** Workers run `stuck`, then report the pid to the coordinator. The coordinator confirms the job is really dead (CPU idle, output unchanged, result already on disk), runs `kill`, redoes only what is needed, and notes it.

## Commands
```
Q="node path/to/scripts/render-queue.mjs"
$Q run --name "ep12 render" --lane normal --timeout 1800 -- <command> [args]
$Q wait "ep12 render" --cap 30        # blocks until it ends, then returns its exit code once
$Q status                             # running, waiting, orphans, cloud spend
$Q stuck                              # read-only: overdue, orphaned, or heavy processes outside the queue
RQ_COORDINATOR=1 $Q kill <pid>        # coordinator only
```
- Defaults: 1 slot, 30 min timeout, 2 attempts. A timeout or idle kill returns exit code 124 and retries once (not in `express`).
- `--idle 180` also stops a job that prints nothing and changes no `--watch <file>` for 3 minutes. It is off by default because some tools are legitimately silent.
- After 3 successful runs of the same job type (first word of `--name`) the timeout becomes 10x their median duration (never below `RQ_MIN_LIMIT`, never above `--timeout`). A job that normally takes 2 minutes is stopped at 20, not 30.
- `wait` exit codes: the job's own code; 98 = cap reached (the job keeps running); 99 = not found; 3 = it vanished without a result.
- Lanes: the slot goes to `express`, then `normal`, then `batch`. Nobody running is interrupted. A job that waited `RQ_PROMOTE_MIN` minutes (default 45) moves up one lane, so batches never starve.
- The slot is held back while free RAM is under `RQ_RAM_FLOOR_GB`, for at most `RQ_RAM_WAIT_MAX` seconds. The floor is on by default only on Windows (1 GB). On macOS and Linux it is off (0), because `os.freemem()` there reports low numbers while plenty of memory is reclaimable and would stall jobs for no reason. Set `RQ_RAM_FLOOR_GB=2` to opt in.
- Jobs run at below-normal priority, with `RQ_THREADS` (cores minus 2) in their environment. On Windows, `RQ_CORES=n` also pins the job to n cores.

## Use it from a script
Do not wrap a script that already calls the queue inside another `run`. Inside a queued job the queue runs the command directly (`RQ_INSIDE=1`), so nesting never deadlocks, but the outer job then holds the slot for everything inside it, including a cloud render you wanted to overflow.

Shell: `node render-queue.mjs run --name "x" -- ffmpeg -i in.mp4 -c:v libx264 -crf 20 out.mp4`

Node:
```js
import { spawnSync } from 'node:child_process';
const r = spawnSync('node', ['scripts/render-queue.mjs', 'run', '--name', 'chapter3', '--', 'node', 'render.mjs'], { stdio: 'inherit' });
process.exit(r.status);
```

## Overflow of the final render to the cloud
Local is the default. The overflow is off until you set both a command and a cap:
```
export RQ_CLOUD_CMD='<command that renders in the cloud, run through a shell>'
export RQ_CLOUD_CAP_USD=20                 # hard monthly cap, checked under a lock before every cloud job
export RQ_CLOUD_USD_PER_MIN=0.10           # your measured cost per minute of finished video
$Q final --minutes 2.5 --name "ep12 final" -- <the same render, run locally>
$Q final --minutes 2.5 --dry-run           # prints the decision and the numbers, spends nothing
```
1. `final` goes to the cloud only if the local wait is at least `RQ_CLOUD_MIN_WAIT_MIN` (default 3) or at least `RQ_CLOUD_MIN_QUEUED` (default 2) jobs are queued, and this month's spend plus the estimate still fits under the cap.
2. The estimate is minutes x cost per minute x 1.5, reserved in `cloud-spend.jsonl` before the job starts. Parallel finals cannot both fit into the last dollar.
3. The cloud command receives `RQ_CLOUD_MINUTES` and `RQ_CLOUD_COST_FILE`. If it writes the real cost into that file, the reservation is replaced by the real number. If it fails, the reservation stays (it may have billed) and the local command runs, with `RQ_CLOUD_FAILED=1` set so your script does not try the cloud twice.
4. Previews, stills and frame checks never go to the cloud: pass `--preview` (or `--lane express`, which counts as a preview) to `final`. Inside a queued job the cloud is not used.
5. Once a month compare `$Q cloud-spend` with your provider's billing page and correct with `$Q cloud-spend --add <usd> --note "billing"` (negative numbers work).
6. `examples/modal_parallel_encode.py` is a starting point for the cloud command: it splits an encode into slices that run in parallel on Modal containers. It is a template. Test it on a 10 second clip first.

## Finding stuck renders
`$Q stuck` reports three things, and changes nothing:
- `ORPHAN`: the queue process died but its job still runs and holds the slot (the slot frees when the job ends).
- `OVERDUE`: running well past its timeout.
- `OUTSIDE-QUEUE`: ffmpeg, Whisper or headless Chrome older than `RQ_STUCK_MIN` minutes (default 20) that no queued job owns. Change what counts with `RQ_WATCH` (a regex on the executable name).

## Verify the install
```
npm test        # from the repository root, about 20 s: node --test on each test file, only short local jobs
```

## Limits you should know
- **Windows, `npm`/`npx`/`.cmd`/`.bat`:** these run through `cmd.exe`, so the queue quotes every argument that contains a space, `&`, `|`, `>`, `<`, `^` or a quote (inner quotes are doubled). Two things cmd.exe still does inside quotes: it expands `%NAME%`, and with delayed expansion enabled it expands `!`. Keep `%` and `!` out of arguments for those commands, or call `node` directly on the script instead of going through `npm`.
- **Kill is guarded:** `kill` accepts only integer pids above 1 that are not the queue process itself, and refuses the whole call if one pid is unsafe.
- **Half-written tickets:** a ticket file that cannot be parsed and is younger than 60 s counts as a running job (it keeps its slot); an older one is deleted.
- Priority and the core limit are inherited by child processes, but a browser can reset its own helpers to normal priority. If that matters, run `RQ_CORES` or an OS-level limit as well.
- The lock is a directory (`mkdir` is atomic) and a lock older than 15 s is treated as abandoned. Do not put `RQ_DIR` on a network share.
- Process names for `stuck` come from `ps` (macOS, Linux) or PowerShell CIM (Windows). On a locked-down machine the list may be empty, and then only queue state is reported.
