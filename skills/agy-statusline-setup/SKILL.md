---
name: agy-statusline-setup
description: >-
  Set up, enable, or uninstall the agy-statusline status line for Antigravity
  CLI. Use when the user asks to install agy-statusline, configure statusLine in
  settings.json, or restore their previous status line.
---

# AGY Statusline Setup

Configure Antigravity CLI (`agy`) to render the **agy-statusline** two-row status line below the prompt box.

## Prerequisites

- **Node.js ≥ 24** (required for direct `.ts` execution and `import.meta.main`).
- Zero external packages required (Node standard library only).

## Steps

### 1. Locate the setup script

From this skill directory, the setup script lives at:
`../../Antigravity/statusline/setup.ts` (for example `~/.gemini/config/plugins/agy-statusline/Antigravity/statusline/setup.ts`).

### 2. Run the installer

Make sure you invoke `setup.ts` with a **Node ≥ 24** binary (its absolute path is recorded in `settings.json` so `agy` works even if `PATH` later switches to an older Node):

```bash
node <plugin_root>/Antigravity/statusline/setup.ts --install
```

If `node` on `PATH` is older than 24, pass the full path to Node 24 (for example `~/.local/share/mise/installs/node/24/bin/node` or `~/.nvm/versions/node/v24.16.0/bin/node`).

The installer backs up any existing `statusLine` block in `~/.gemini/antigravity-cli/settings.json` to `~/.gemini/antigravity-cli/agy-statusline.backup.json` and writes the new `statusLine` configuration.

### 3. Verify

Smoke-test the status line script with a sample payload:

```bash
echo '{"cwd":"'"$PWD"'","model":{"display_name":"Gemini 4 Neon"}}' | node <plugin_root>/Antigravity/statusline/statusline.ts
```

### 4. Inform the user

Let the user know:
1. `agy-statusline` is now enabled in `~/.gemini/antigravity-cli/settings.json`.
2. In an already-open CLI session, run `/statusline` (or start a new `agy` session) to see the updated status line.

## Uninstalling

To restore the previous `statusLine` configuration (or remove `statusLine`):

```bash
node <plugin_root>/Antigravity/statusline/setup.ts --uninstall
```
