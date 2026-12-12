# Lean agent skills

Two skills (`SKILL.md` files with working scripts) for people who run AI agents, video renders and long chat sessions on their own machine. Both work with any agent that can read a `SKILL.md` and run a shell command (Claude Code, Codex, Cursor, Gemini CLI and similar).

| Skill | What it solves |
|---|---|
| [fast-ai-video-render-queue](fast-ai-video-render-queue/SKILL.md) | Several agents rendering at once freeze the laptop and slow everything down. One shared queue runs one heavy job at a time, sends overflow final renders to a cloud machine under a monthly spend cap, and finds stuck renders so the coordinator can stop them. |
| [cut-agent-context-cost](cut-agent-context-cost/SKILL.md) | A long agent session re-reads its whole history on every message (we measured about 640k tokens each). Measure the context, save a state file of at most 60 lines, restart with fresh context, and the same chat re-read about 62k instead: roughly 10x less. |

## Install

With the `skills` CLI:
```
npx skills add pahesilva1/lean-agent-skills --skill fast-ai-video-render-queue
npx skills add pahesilva1/lean-agent-skills --skill cut-agent-context-cost
```
Or copy a skill folder into your agent's skills folder (for Claude Code, `~/.claude/skills/<name>/`). The scripts need only Node 18 or newer. There are no dependencies to install.

## Try it in one minute
```
node fast-ai-video-render-queue/scripts/render-queue.mjs run --name hello -- node -e "console.log('rendered')"
node fast-ai-video-render-queue/scripts/render-queue.mjs status
node cut-agent-context-cost/scripts/context-size.mjs 60          # lists recent agent sessions and their context size
```

## Tests
```
npm test        # about 20 seconds; runs short child processes in temporary folders, spends nothing
```
The cloud example (`fast-ai-video-render-queue/examples/modal_parallel_encode.py`) is a template that the tests do not cover, because running it bills your cloud account. Try it yourself on a short clip first.

## Honest limits
- The queue protects one machine. It is not a distributed scheduler.
- The cloud overflow needs a command you provide. The cap is enforced by this tool's own ledger, so reconcile it with your provider's billing page.
- `context-size.mjs` reads Claude Code style transcripts. Other tools need their own parser or `--root` pointing at compatible files.

## License
MIT, see [LICENSE](LICENSE).
