# agy-statusline

A two-row Antigravity CLI (`agy`) status line mirroring pi-zxy-ui's Starship footer (`~/code/agents/pi/pi-zxy-ui/src/footer`) and cc-statusline (`~/code/agents/claude/statusline`). Replaces the built-in status line (`stack_with_default: false`) so mode, model, effort, workspace state, context usage, cache hit rate and quota stay in one cohesive layout. Zero dependencies; Node ≥ 24 runs the `.ts` file directly. Out of scope: per-run TPS, cumulative output tokens, and session cost (`cost.total_usd`).

## Features

```text
  antigravity  main [!2 ?1]  24.16.0                       [████▌░░░░░░░] 37.5% · 75k/200k
  Gemini 4 Neon ·  xhigh · auto · 1 subagent · 2 tasks      88.6% |  87% 3h 20m · 95% 2d
```

- Row one: cwd basename (`~` for `$HOME`), git branch with status counts (staged, modified, untracked, stashed, conflicted, renamed, deleted, ahead/behind, detached HEAD) and in-progress operation (`REBASING 2/5`, `MERGING`, …), project runtime with version (13 versioned ecosystems), and right-aligned context bar (12-cell eighth-block fill, percentage, tokens / window).
- Row two: model and effort level anchored on the left (matching Pi's footer; in Orchestrator mode this renders as `Orchestrator (<planner> → <executor>)`, reading the configured executor from `~/.gemini/antigravity-cli/settings.json` and falling back to `Hydrogen` when unset), followed by optional Vim mode (`NORMAL`, `INSERT`, `VISUAL`, `V-LINE`), agent cycle mode (`auto`, `plan`, `accept-edits`, `best-of-n`), optional `sandbox` flag, and active subagent / background task counts (hidden when zero); right-aligned latest-request cache hit rate (hidden until the conversation's first cache read, then shows genuine 0% misses), and active-model remaining quota: 5-hour percentage and weekly percentage, each with its reset countdown (`reset_in_seconds`, falling back to `reset_time`) when present.
- As the terminal narrows, each row sheds on one priority scale matching `pi-zxy-ui/STYLE.md` §3.11: row one drops runtime, compacts context bar → percentage, drops git and cwd (keeping percentage); row two drops stats from the right (`quota`, `cache hit`), then `tasks`, `subagents`, `sandbox`, `mode`, `vim`, and `effort`, leaving the model name last (truncated with `…` only if bare model overflows).
- Git is probed every run with `git --no-optional-locks status --porcelain=v2 --branch --show-stash` (never takes `index.lock`), walking up from cwd while skipping any `.git` at `$HOME`; failed probes (1 s timeout) retain the last good status. Runtime versions are cached per cwd for 10 minutes, and per-conversation cache-read flags are persisted in `$TMPDIR/agy-statusline/`.

## Usage

In `~/.gemini/antigravity-cli/settings.json`:

```json
"statusLine": {
	"type": "command",
	"command": "/Users/zxy/.nvm/versions/node/v24.16.0/bin/node /Users/zxy/code/agents/antigravity/statusline/statusline.ts",
	"padding": 0,
	"enabled": true,
	"stack_with_default": false
}
```

Or enable it directly from the `agy` prompt with:

```text
/statusline /Users/zxy/.nvm/versions/node/v24.16.0/bin/node /Users/zxy/code/agents/antigravity/statusline/statusline.ts
```

The command names the Node 24 binary instead of `node` from `PATH`: an `agy` session started from a shell after `nvm use 20` / `22` would otherwise invoke an older Node, which cannot run `.ts` files (or, on 22.18+, loads them with `import.meta.main === undefined` so `main` never runs). Update the path when nvm drops that version.

Note that setting `stack_with_default: false` replaces `agy`'s built-in status line, including transient keybinding hints such as `? for shortcuts`; transient error flashes and the prompt-top working timer / step checklist remain owned by `agy`.

## Install

Nothing to install beyond Node ≥ 24 (named by path in the command above) and a Nerd Font in the terminal. UU Remote's terminal draws with the system monospace font, which has none; its sessions export `UUYC_IN_MUX`, and there both rows drop the glyphs and show text alone.

## Development

```bash
cd ~/code/agents/antigravity/statusline
npm test   # node --test: unit checks plus end-to-end runs in temp git repos
```

Preview without `agy`: `COLUMNS=120 node statusline.ts < sample.json`, where `sample.json` is an `agy` `StatusLineData` payload (or include `"terminal_width": 120` in the JSON).

## Compatibility

- Verified against Antigravity CLI **1.5.17** (`StatusLineData` fields `model`, `workspace`, `context_window`, `current_usage`, `quota`, `cycle_mode`, `sandbox`, `vim`, `subagents`, `task_count`, `terminal_width`); missing fields drop their segments cleanly.
- `agy` executes the command via `sh -c` with a 300 ms throttle and 5 s timeout, strips trailing newlines, splits on `\n`, and renders each line verbatim without dimming, trimming, padding or truncation. Each row budgets `terminal_width - 2` cells (falling back to `COLUMNS`, then `120`) with a leading space to align with `agy`'s built-in status line, uses 16-colour SGR closed with SGR 39, and truncates any over-wide final segment with `…`.
- Non-zero exits discard stdout and increment `agy`'s failure counter (auto-disabling after 30 consecutive failures), so runtime errors exit `0` and print `statusline error: …`.
