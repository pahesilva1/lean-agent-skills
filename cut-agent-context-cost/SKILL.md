---
name: cut-agent-context-cost
description: Cut the token cost of long agent sessions by about 10x. Measure how many tokens the session re-reads on every message, and when it passes a limit save a short state file (60 lines max) and restart the session with fresh context, without losing the thread. Use at the end of each task in any long-running agent chat, or when usage limits drain fast.
---

# Cut agent context cost

Every message you send re-reads the whole conversation. A session that has been running for hours drags hundreds of thousands of tokens into each reply, even for a one-line answer. In one measured case a long-running coordinator chat re-read about 640k tokens per message. After saving a 60-line state file and restarting with fresh context it re-read about 62k and carried on correctly. Another chat went from about 190k to 66k. Your numbers will differ, but the shape is the same: the cost is the history, and a good summary is far smaller than the history.

The loop is: **measure, save state, restart, resume.**

## When to use
- At the end of every task or batch in a chat that lives for hours or days (coordinators, project chats). Never in the middle of writing files.
- When usage limits drain faster than the work justifies.
- Not for short one-off helper agents: they end before the context grows.

## 1. Measure
Put a unique marker in the command, new every time (for example the date and time):
```
node scripts/context-size.mjs --me S-1207-1930 --limit 150
```
- It finds your own session transcript because the harness records the command line, then reads the size of the context on the last reply (fresh input + cache reads + cache writes).
- Prints `OK: 62k <= 150k` (exit 0) or `RESTART: 640k > 150k` (exit 10). Exit 3 = transcript not found (not flushed yet: run it again, or check `--root`).
- Transcripts are read from `~/.claude/projects` by default. Another harness: `--root <folder with *.jsonl transcripts>` or `CONTEXT_ROOT`. The format it expects is one JSON object per line with `message.usage` token counts, as Claude Code writes.
- `node scripts/context-size.mjs 30` (no `--me`) lists every session active in the last 30 minutes with its size, which is how a coordinator audits all its chats.
- 150k is a good default. For a chat where a human talks to you directly, a higher limit (for example 250k) is fine, because every restart costs them a little.

## 2. Save the state (only if the answer was RESTART)
Copy `templates/state-template.md` to a stable folder (not a temp or scratch folder, those disappear) and fill it in, 60 lines at most:
- the role of this session,
- tasks in progress and helper agents running, with what each returns and where,
- what is waiting on a human, and what was already proposed,
- next steps in order, concrete enough to start without asking,
- rules of the day that are not in the project instructions or a skill (otherwise only the file path),
- key file paths. A script that lives in a scratch folder is copied to a stable folder first.

Then check it:
```
node scripts/check-state.mjs path/to/state.md
```
It fails if the file is over 60 lines, misses a section, or contains something that looks like a secret. Never write secrets in the state file: write where they are stored.

## 3. Restart with fresh context
Pick the first option your setup supports:
1. **The tool lets an agent message its own thread with a fresh context.** Send that message to yourself with this text, then end your turn with one line ("state saved, restarting"):
   > You are the <name> chat (<role>). This session was restarted by the context rule. Read <state file> and your project notes, then continue with the first item under Next steps. Do not report the restart.
2. **No self-restart.** Tell the human to run the tool's "clear" or "new session" command and paste the same text.
3. **A coordinator is watching.** Send it "restart <chat>: state saved at <path>" and let it do option 1 or 2.

Helpers that are running at that moment can keep running. Their results arrive in the same chat, and the state file says what to do with them.

## 4. Resume and verify
In the fresh session: read the state file and the notes it points to, run the measure command again (expect a small number), and continue. If something the old session knew is missing, add it to the state file for the next restart. Do not rebuild the old context by re-reading everything.

## Rules
1. Measure at natural pauses: end of a task or batch.
2. One restart message, one state file. Do not stack summaries on top of summaries.
3. The state file is a handoff, not a log. Facts that are in the repository stay there, with a path.
4. Switching model or effort level in a long session re-reads the whole history without cache. If you want to change them, do it right after a restart, when the context is small.
5. If the send-to-self step fails, the state file is already saved, so the work is not lost. Fall back to option 2 or 3.

## Verify the scripts
```
node --test scripts/context.test.mjs      # a few seconds, uses temporary fixture transcripts only
```
