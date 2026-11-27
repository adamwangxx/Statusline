<div align="center">

# AGY Statusline

**A two-row status line plugin for Google Antigravity CLI (`agy`), mirroring [`pi-zxy-ui`](https://github.com/nicepkg/pi-zxy-ui)'s Starship footer and `cc-statusline`**

[![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-339933.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-40A02B.svg)](#architecture)
[![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Plugin-4285F4.svg)](#installation)

</div>

---

## Why AGY Statusline?

`agy-statusline` replaces the built-in Antigravity CLI status line (`stack_with_default: false`) with a compact, two-row terminal layout that keeps workspace state, model/mode metadata, context usage, cache hit rate, and quota in one cohesive view:

- **Zero external dependencies** — Pure Node.js standard library (`Node >= 24`, direct `.ts` execution with type stripping and `import.meta.main`). No `npm install`, no build step.
- **Two-row Starship-aligned layout** — Row 1 shows workspace `cwd` basename, `--no-optional-locks` git branch/status/operation state, cached project runtime (13 ecosystems), and a right-aligned 12-cell eighth-block context bar. Row 2 anchors model + effort (or `Orchestrator (<planner> → <executor>)`) on the left alongside Vim, cycle mode, sandbox, active subagents, and background tasks, with session-gated cache hit rate and 5h/weekly remaining quota on the right.
- **Responsive narrow-screen shedding** — Gracefully compacts and sheds segments in priority order as `terminal_width` shrinks, truncating any over-wide final segment with `…` to avoid line wrapping.
- **Terminal & theme friendly** — Uses 16-color SGR closed with SGR 39 so it adapts automatically to light and dark terminal themes, and strips Nerd Font glyphs automatically in UU Remote (`UUYC_IN_MUX`).
- **Native Antigravity Plugin** — Ships with `plugin.json`, the `agy-statusline-setup` guided skill, and a zero-dependency `setup.ts` installer/uninstaller.

---

## Layout Preview

```text
  Statusline  main [!2 ?1]  24.16.0                       [████▌░░░░░░░] 37.5% · 75k/200k
  Gemini 4 Neon ·  xhigh · auto · 1 subagent · 2 tasks      88.6% |  87% 3h 20m · 95% 2d
```

### Row 1 (Workspace & Context)

- **CWD**: Basename of the current working directory (`~` for `$HOME`).
- **Git**: Branch name (or detached `HEAD` short OID), status counts (`=` conflicted, `✘` deleted, `!` modified, `»` renamed, `+` staged, `?` untracked, `↑` ahead / `↓` behind / `⇕` diverged), and in-progress operation (`REBASING 2/5`, `MERGING`, `CHERRY-PICKING`, etc.).
- **Runtime**: Detected project runtime version across 13 ecosystems (cached per `cwd` for 10 minutes).
- **Context**: 12-cell eighth-block progress bar, percentage, and `used/window` token counts.

### Row 2 (Session, Cache & Quota)

- **Model & Effort**: Color-coded by model family (`gemini`, `claude`, `gpt`, others) with reasoning effort level. In `Orchestrator` mode, reads `"orchestrator"` from `~/.gemini/antigravity-cli/settings.json` (defaulting executor to `Hydrogen`) and renders `Orchestrator (<planner> → <executor>)`.
- **Session Metadata**: Optional Vim mode (`NORMAL`, `INSERT`, `VISUAL`, `V-LINE`), cycle mode (`auto`, `plan`, `accept-edits`, `best-of-n`), `sandbox` indicator, and active subagent / background task counts.
- **Cache Hit Rate**: Latest-request cache hit rate (hidden until the conversation's first cache read, then displays genuine `0.0%` misses).
- **Quota**: Remaining 5-hour and weekly quota percentages for the active model family (including `3p-*` third-party buckets), with reset countdowns when available.

---

## Installation

### Option 1: Install as an Antigravity Plugin (Recommended)

```bash
agy plugin install https://github.com/adamwangxx/Statusline
```

Then ask Antigravity inside `agy`:

> Set up and enable the `agy-statusline` status line

Or run the setup script directly with Node ≥ 24:

```bash
node ~/.gemini/config/plugins/agy-statusline/Antigravity/statusline/setup.ts --install
```

### Option 2: Clone from GitHub

```bash
git clone https://github.com/adamwangxx/Statusline.git
node Statusline/Antigravity/statusline/setup.ts --install
```

> **Note:** Any existing `statusLine` block in `~/.gemini/antigravity-cli/settings.json` is automatically backed up to `~/.gemini/antigravity-cli/agy-statusline.backup.json` and restored cleanly when you run `setup.ts --uninstall`.

### Option 3: Manual Configuration

In `~/.gemini/antigravity-cli/settings.json`:

```json
"statusLine": {
  "type": "command",
  "command": "/path/to/node24 /path/to/Statusline/Antigravity/statusline/statusline.ts",
  "padding": 0,
  "enabled": true,
  "stack_with_default": false
}
```

> **Why an absolute Node 24 path?** If an `agy` session is launched from a shell running `nvm use 20` or `22`, `node` on `PATH` will be too old for direct `.ts` execution and `import.meta.main`. Using the absolute Node ≥ 24 binary path avoids this.

---

## Architecture

```text
Antigravity CLI ──(stdin JSON)──▶ Antigravity/statusline/statusline.ts ──▶ stdout (2-row ANSI)
                                         │
                                         ├── reads ~/.gemini/antigravity-cli/settings.json (orchestrator)
                                         ├── probes git (--no-optional-locks status --porcelain=v2 --branch)
                                         ├── caches runtime & git state in $TMPDIR/agy-statusline/
                                         └── tracks per-conversation cache-read state
```

---

## Development & Testing

```bash
# Run unit and end-to-end tests (24 tests, zero external deps)
cd Antigravity/statusline && npm test

# Validate Antigravity plugin manifest & skills strictly
agy plugin validate . --strict

# Preview rendering with sample JSON payload
echo '{"cwd":"'"$PWD"'","terminal_width":120,"model":{"display_name":"Gemini 4 Neon","effort":"xhigh"}}' \
  | node Antigravity/statusline/statusline.ts
```

For package-specific engineering constraints and `agy` runner details, see [Antigravity/AGENTS.md](Antigravity/AGENTS.md) and [Antigravity/statusline/README.md](Antigravity/statusline/README.md).

---

## Compatibility

- Verified against **Antigravity CLI 1.5.17** (`StatusLineData` fields: `model`, `workspace`, `context_window`, `current_usage`, `quota`, `cycle_mode`, `sandbox`, `vim`, `subagents`, `task_count`, `terminal_width`).
- Always exits `0` (printing `statusline error: …` on unexpected failures) so `agy` never auto-disables the status line.
