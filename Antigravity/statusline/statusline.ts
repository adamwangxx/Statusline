#!/usr/bin/env node
/**
 * Antigravity CLI (agy) two-row Starship status line matching pi-zxy-ui's
 * footer (~/code/agents/pi/pi-zxy-ui/src/footer) and cc-statusline
 * (~/code/agents/claude/statusline): cwd basename, git, runtime and the context
 * bar on row one; model with effort, vim mode, agent cycle mode, sandbox,
 * active subagents / tasks, latest-request cache hit rate and active-model
 * quota remaining on row two. Replaces the built-in status
 * line (`stack_with_default: false`).
 *
 * Antigravity CLI (1.5.17) spawns this via `sh -c` on store updates (throttled
 * to 300 ms, 5 s timeout) with StatusLineData JSON on stdin (carrying
 * `terminal_width`; COLUMNS is not injected). It strips trailing newlines,
 * splits on `\n`, and renders each line verbatim without dimming, trimming,
 * horizontal padding or truncation. Non-zero exits keep stale output and count
 * toward auto-disable after 30 consecutive failures. Each run is a fresh
 * process, so the runtime version probe is cached per cwd on disk, git keeps
 * its last good status across failed probes, and per-conversation cache-read
 * presence is tracked on disk so a genuine mid-session 0% miss still shows.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** The fields read from Antigravity CLI's StatusLineData JSON; all optional across versions. */
export interface StatusInput {
	cwd?: string;
	conversation_id?: string;
	workspace?: { current_dir?: string; project_dir?: string };
	model?: { id?: string; display_name?: string; effort?: string };
	context_window?: {
		/** Current context size (LastModelUsage.TotalContextTokens, or fallback last step input). */
		total_input_tokens?: number;
		/** Cumulative output tokens across the conversation. */
		total_output_tokens?: number;
		context_window_size?: number;
		used_percentage?: number;
		remaining_percentage?: number;
		current_usage?: {
			/** Non-cached prompt tokens of the latest request (exclusive of cache_read_input_tokens). */
			input_tokens?: number;
			output_tokens?: number;
			cache_creation_input_tokens?: number;
			cache_read_input_tokens?: number;
		} | null;
	};
	quota?: Record<
		string,
		{
			remaining_fraction?: number;
			remaining_amount?: number;
			reset_time?: string;
			reset_in_seconds?: number;
			disabled?: boolean;
		}
	>;
	cycle_mode?: string;
	sandbox?: { enabled?: boolean; allow_network?: boolean };
	subagents?: Array<{ name?: string; role?: string; model?: string; status?: string }>;
	task_count?: number;
	terminal_width?: number;
	vim?: { mode?: string };
}

// ── colours and glyphs ───────────────────────────────────────────────────────

// 16-colour SGR so the terminal palette picks the shades for light and dark.
const COLOR = { accent: 36, link: 34, success: 32, warning: 33, error: 31, muted: 90, text: 39 } as const;
type Color = keyof typeof COLOR;

// Close only the foreground (SGR 39) rather than full reset (SGR 0), matching cc-statusline.
const fg = (color: Color, text: string) => `\x1b[${COLOR[color]}m${text}\x1b[39m`;

// Nerd Font PUA codepoints (same as pi-zxy-ui / cc-statusline), \-escaped so transport cannot mangle them.
const GLYPHS = {
	cwd: "\uF07C",
	git: "\uF418",
	context: "\uF0C9",
	model: "\uF121",
	thinking: "\uF0EB",
	cacheHit: "\uF1C0",
	quota: "\uF0E4",
} as const;

// Many terminals advance one cell for a Nerd glyph that paints into the next;
// two spaces leave one visible cell of separation.
const AFTER_GLYPH = "  ";

// UU Remote's terminal draws with the system monospace font, which has no Nerd
// glyphs; its sessions export UUYC_IN_MUX, so the glyphs drop out there. Read
// on each call so a test can switch it.
const nerdFont = () => !process.env.UUYC_IN_MUX;

/** `glyph`, `gap`, then `text`; `text` alone where the font has no Nerd glyphs. */
const withGlyph = (glyph: string, text: string, gap = AFTER_GLYPH) => (nerdFont() ? `${glyph}${gap}${text}` : text);

// ── width & truncation ───────────────────────────────────────────────────────

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const SGR_AT_RE = /\x1b\[[0-9;]*m/y;
// Strip CSI/OSC escape sequences and replace control chars (including CR/LF/TAB) so untrusted
// paths, git metadata or error strings cannot inject terminal escapes or extra lines into agy.
const ESC_SEQ_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const CTRL_RE = /[\x00-\x1f\x7f]+/g;
// defer: shortcut=East Asian wide + common emoji ranges, combining marks count one cell; ceiling=rare scripts and ZWJ emoji mis-measure by a cell or two; upgrade=a branch or path in such a script misaligns the right side
const WIDE_RE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1F64F}\u{1F900}-\u{1F9FF}\u{20000}-\u{3FFFD}]/u;

// agy's RenderBuiltIn leaves 1 cell on each side (width - 2); RenderCustom adds
// no margin itself, so main() budgets EDGE_MARGIN = 2 and prefixes one space.
const EDGE_MARGIN = 2;

// Shared with Pi's footer and Claude Code so every cut reads the same.
const ELLIPSIS = "…";

export function sanitizeDisplay(text: string): string {
	return text.replace(ESC_SEQ_RE, "").replace(CTRL_RE, " ").trim();
}

export function cellWidth(text: string): number {
	let width = 0;
	for (const ch of text.replace(ANSI_RE, "")) width += WIDE_RE.test(ch) ? 2 : 1;
	return width;
}

/**
 * Truncate ANSI-styled text to at most `maxWidth` terminal cells, preserving
 * SGR sequences and appending `…`. Needed because agy's RenderCustom renders
 * output lines verbatim without truncating over-wide rows.
 */
export function truncateCell(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (cellWidth(text) <= maxWidth) return text;
	if (maxWidth === 1) return ELLIPSIS;
	const limit = maxWidth - 1;
	let out = "";
	let width = 0;
	let hasSgr = false;
	let i = 0;
	while (i < text.length) {
		if (text[i] === "\x1b") {
			SGR_AT_RE.lastIndex = i;
			const sgr = SGR_AT_RE.exec(text);
			if (sgr) {
				out += sgr[0];
				hasSgr = true;
				i += sgr[0].length;
				continue;
			}
		}
		const cp = text.codePointAt(i)!;
		const ch = String.fromCodePoint(cp);
		const w = WIDE_RE.test(ch) ? 2 : 1;
		if (width + w > limit) break;
		out += ch;
		width += w;
		i += ch.length;
	}
	return hasSgr ? `${out}\x1b[39m${fg("muted", ELLIPSIS)}` : `${out}${ELLIPSIS}`;
}

// ── row layout ───────────────────────────────────────────────────────────────

export interface Segment {
	text: string;
	/** Shed order as the row narrows: the lowest is dropped first. */
	priority: number;
	/** A narrower form, swapped in at its own place on the same scale. */
	compact?: { text: string; priority: number };
	right?: boolean;
}

const RIGHT_SEP = ` ${fg("muted", "|")} `;
const LINE2_LEFT_SEP = fg("muted", " · ");

function compose(items: readonly Segment[], leftSep: string, width?: number): string {
	const left = items.filter((s) => !s.right).map((s) => s.text).join(leftSep);
	const right = items.filter((s) => s.right).map((s) => s.text).join(RIGHT_SEP);
	if (!left || !right) return left || right;
	const pad = width === undefined ? 1 : Math.max(1, width - cellWidth(left) - cellWidth(right));
	return left + " ".repeat(pad) + right;
}

/**
 * Single priority scale for compacting and dropping (shared with pi-zxy-ui and
 * cc-statusline, STYLE.md §3.11): steps run in ascending priority order until
 * the row fits, skipping compact forms that are not narrower than the text.
 * The last surviving segment is never dropped; if it still overflows `width`,
 * truncateCell cuts it so agy never wraps the row.
 */
export function layoutRow(segments: readonly Segment[], width: number, leftSep = " "): string {
	const items = segments.filter((s) => s.text).map((s) => ({ ...s }));
	if (items.length === 0) return "";
	const steps = items
		.flatMap((item) => {
			const drop = {
				priority: item.priority,
				apply: () => {
					if (items.length > 1) items.splice(items.indexOf(item), 1);
				},
			};
			const { compact } = item;
			if (!compact) return [drop];
			const narrow = {
				priority: compact.priority,
				apply: () => {
					if (cellWidth(compact.text) < cellWidth(item.text)) item.text = compact.text;
				},
			};
			return [drop, narrow];
		})
		.sort((a, b) => a.priority - b.priority);
	for (const step of steps) {
		if (cellWidth(compose(items, leftSep)) <= width) break;
		step.apply();
	}
	return truncateCell(compose(items, leftSep, width), width);
}

// ── formatting ───────────────────────────────────────────────────────────────

function fmtTokens(n: number): string {
	if (n < 1000) return n.toString();
	if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	if (n < 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	return `${Math.round(n / 1_000_000)}M`;
}

export function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const totalMinutes = Math.floor(totalSeconds / 60);
	if (totalMinutes === 0) return `${totalSeconds}s`;
	if (totalMinutes < 60) return `${totalMinutes}m`;
	const totalHours = Math.floor(totalMinutes / 60);
	if (totalHours < 24) {
		const mins = totalMinutes % 60;
		return mins > 0 ? `${totalHours}h ${mins}m` : `${totalHours}h`;
	}
	const days = Math.floor(totalHours / 24);
	const hours = totalHours % 24;
	return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

function formatCwd(cwd: string): string {
	const rel = relative(homedir(), resolve(cwd));
	const insideHome = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	if (!insideHome) return cwd;
	return rel === "" ? "~" : `~${sep}${rel}`;
}

const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

function truncateName(name: string, maxLen: number): string {
	if (name.length <= maxLen) return name;
	if (maxLen <= 1) return ELLIPSIS.slice(0, maxLen);
	return `${name.slice(0, maxLen - 1)}${ELLIPSIS}`;
}

function stressColor(pct: number): Color {
	if (pct >= 90) return "error";
	if (pct >= 70) return "warning";
	return "accent";
}

// ── git ──────────────────────────────────────────────────────────────────────

const GIT_TIMEOUT_MS = 1000;

export interface GitStatus {
	branch?: string;
	detachedOid?: string;
	ahead: number;
	behind: number;
	staged: number;
	modified: number;
	untracked: number;
	stashed: number;
	conflicted: number;
	renamed: number;
	deleted: number;
	/** In-progress operation, e.g. `REBASING 2/5` or `MERGING`. */
	state?: string;
}

/** Parse `git status --porcelain=v2 --branch --show-stash` (one spawn for branch, ahead/behind, stash). */
export function parseGitStatus(stdout: string): GitStatus {
	const status: GitStatus = { ahead: 0, behind: 0, staged: 0, modified: 0, untracked: 0, stashed: 0, conflicted: 0, renamed: 0, deleted: 0 };
	let oid: string | undefined;
	let detached = false;
	for (const line of stdout.split("\n")) {
		if (line.startsWith("# ")) {
			const space = line.indexOf(" ", 2);
			const key = space === -1 ? line.slice(2) : line.slice(2, space);
			const value = space === -1 ? "" : line.slice(space + 1);
			if (key === "branch.oid") oid = value === "(initial)" ? undefined : value;
			else if (key === "branch.head") {
				if (value === "(detached)") detached = true;
				else status.branch = value;
			} else if (key === "branch.ab") {
				const ab = /^\+(\d+) -(\d+)$/.exec(value);
				if (ab) {
					status.ahead = Number(ab[1]);
					status.behind = Number(ab[2]);
				}
			} else if (key === "stash") status.stashed = Number.parseInt(value, 10) || 0;
			continue;
		}
		// `1 XY` changed, `2 XY` renamed/copied, `u XY` unmerged, `? path` untracked; `.` is an unchanged side.
		const kind = line[0];
		if (kind === "u") status.conflicted++;
		else if (kind === "?") status.untracked++;
		else if (kind === "1" || kind === "2") {
			const x = line[2];
			const y = line[3];
			if (x === "R") status.renamed++;
			else if (x === "D" || y === "D") status.deleted++;
			else {
				if (x !== ".") status.staged++;
				if (y === "M") status.modified++;
			}
		}
	}
	if (detached && oid) status.detachedOid = oid;
	return status;
}

/**
 * Walks up from cwd but never takes a `.git` at $HOME: a dotfiles repo there
 * would tag every directory below it (shared with pi-zxy-ui and cc-statusline).
 */
function findGitDir(cwd: string): string | undefined {
	const home = resolve(homedir());
	for (let dir = resolve(cwd); dir !== home; dir = dirname(dir)) {
		const dotGit = join(dir, ".git");
		if (existsSync(dotGit)) {
			try {
				if (statSync(dotGit).isDirectory()) return dotGit;
				// Worktrees and submodules: `.git` is a file holding `gitdir: <path>`.
				const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
				return match ? resolve(dir, match[1]!.trim()) : undefined;
			} catch {
				return undefined;
			}
		}
		if (dirname(dir) === dir) return undefined;
	}
	return undefined;
}

function readGitState(gitDir: string): string | undefined {
	const has = (name: string) => existsSync(join(gitDir, name));
	const rebaseDir = ["rebase-merge", "rebase-apply"].find((name) => has(name));
	if (rebaseDir) {
		try {
			const step = readFileSync(join(gitDir, rebaseDir, "msgnum"), "utf8").trim();
			const end = readFileSync(join(gitDir, rebaseDir, "end"), "utf8").trim();
			return `REBASING ${step}/${end}`;
		} catch {
			return "REBASING";
		}
	}
	if (has("MERGE_HEAD")) return "MERGING";
	if (has("CHERRY_PICK_HEAD")) return "CHERRY-PICKING";
	if (has("REVERT_HEAD")) return "REVERTING";
	if (has("BISECT_LOG")) return "BISECTING";
	return undefined;
}

/** `undefined` outside a repo, `null` when the probe failed (timeout, git missing). */
async function readGitStatus(cwd: string): Promise<GitStatus | null | undefined> {
	const gitDir = findGitDir(cwd);
	if (!gitDir) return undefined;
	try {
		// --no-optional-locks: plain `git status` may take index.lock and break a
		// concurrent `git add` / `commit` from the agent or the user.
		const { stdout } = await execFileAsync(
			"git",
			["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--show-stash"],
			{ cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
		);
		return { ...parseGitStatus(stdout), state: readGitState(gitDir) };
	} catch (err) {
		process.stderr.write(`statusline: git status failed: ${(err as Error).message}\n`);
		return null;
	}
}

// ── project runtime ──────────────────────────────────────────────────────────

const VERSION_TIMEOUT_MS = 2500;
const RUNTIME_TTL_MS = 10 * 60_000;

export interface RuntimeInfo {
	name: string;
	symbol: string;
	version?: string;
}

// Same 13 versioned runtimes as cc-statusline (subset of pi-zxy-ui's table); first match wins.
const RUNTIMES: readonly { name: string; symbol: string; files: readonly string[]; cmd: string; args: string[]; pattern: RegExp }[] = [
	{ name: "nodejs", symbol: "\uE718", files: ["package.json", ".nvmrc", ".node-version"], cmd: "node", args: ["--version"], pattern: /v(\d+\.\d+\.\d+)/ },
	{ name: "rust", symbol: "\uE7A8", files: ["Cargo.toml"], cmd: "rustc", args: ["--version"], pattern: /rustc\s+(\d+\.\d+\.\d+)/ },
	{ name: "go", symbol: "\uE626", files: ["go.mod"], cmd: "go", args: ["version"], pattern: /go(\d+\.\d+\.\d+)/ },
	{ name: "python", symbol: "\uE73C", files: ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile", ".python-version"], cmd: "python3", args: ["--version"], pattern: /Python\s+(\d+\.\d+\.\d+)/ },
	{ name: "ruby", symbol: "\uE739", files: ["Gemfile", ".ruby-version"], cmd: "ruby", args: ["--version"], pattern: /ruby\s+(\d+\.\d+\.\d+)/ },
	{ name: "java", symbol: "\uE256", files: ["pom.xml", "build.gradle", "build.gradle.kts", ".java-version"], cmd: "java", args: ["-version"], pattern: /version\s+"(\d+\.\d+[.\d]*)"/ },
	{ name: "swift", symbol: "\uE755", files: ["Package.swift"], cmd: "swift", args: ["--version"], pattern: /Swift\s+(\d+\.\d+)/ },
	{ name: "deno", symbol: "\uE7FB", files: ["deno.json", "deno.jsonc", "deno.lock"], cmd: "deno", args: ["--version"], pattern: /deno\s+(\d+\.\d+\.\d+)/ },
	{ name: "bun", symbol: "\uE6FB", files: ["bun.lock", "bun.lockb"], cmd: "bun", args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
	{ name: "php", symbol: "\uE73D", files: ["composer.json"], cmd: "php", args: ["--version"], pattern: /PHP\s+(\d+\.\d+\.\d+)/ },
	{ name: "elixir", symbol: "\uE62B", files: ["mix.exs"], cmd: "elixir", args: ["--version"], pattern: /Elixir\s+(\d+\.\d+\.\d+)/ },
	{ name: "dart", symbol: "\uE7C0", files: ["pubspec.yaml"], cmd: "dart", args: ["--version"], pattern: /Dart\s+SDK\s+version:\s+(\d+\.\d+\.\d+)/ },
	{ name: "zig", symbol: "\uE6A9", files: ["build.zig"], cmd: "zig", args: ["--version"], pattern: /(\d+\.\d+\.\d+)/ },
];

async function readRuntime(cwd: string): Promise<RuntimeInfo | null> {
	const def = RUNTIMES.find((r) => r.files.some((f) => existsSync(join(cwd, f))));
	if (!def) return null;
	try {
		const { stdout, stderr } = await execFileAsync(def.cmd, def.args, { cwd, timeout: VERSION_TIMEOUT_MS, maxBuffer: 64 * 1024 });
		// `java -version` prints to stderr.
		return { name: def.name, symbol: def.symbol, version: `${stdout}\n${stderr}`.match(def.pattern)?.[1] };
	} catch (err) {
		// Toolchain missing or slow: the icon alone still says what the project is.
		process.stderr.write(`statusline: ${def.cmd} version probe failed: ${(err as Error).message}\n`);
		return { name: def.name, symbol: def.symbol };
	}
}

// ── on-disk caches ───────────────────────────────────────────────────────────

interface CwdCache {
	runtime?: { at: number; value: RuntimeInfo | null };
	git?: GitStatus;
}

const CACHE_DIR_NAME = "agy-statusline";
const MAX_SEEN_CONVERSATIONS = 32;

function cacheDir(): string {
	return join(tmpdir(), CACHE_DIR_NAME);
}

function cwdCachePath(cwd: string): string {
	return join(cacheDir(), `${createHash("sha1").update(cwd).digest("hex").slice(0, 16)}.json`);
}

function seenCachePath(): string {
	return join(cacheDir(), "cache-seen.json");
}

function readJson<T>(path: string, fallback: T): T {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return fallback;
	}
}

function writeJsonAtomic(path: string, value: unknown): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		// Overlapping runs each write a whole file; rename keeps readers off a half-written one.
		const tmp = `${path}.${process.pid}`;
		writeFileSync(tmp, JSON.stringify(value));
		renameSync(tmp, path);
	} catch (err) {
		process.stderr.write(`statusline: cache write failed: ${(err as Error).message}\n`);
	}
}

function readOrchestratorSettings(
	settingsPath = join(homedir(), ".gemini", "antigravity-cli", "settings.json"),
): OrchestratorConfig | undefined {
	const parsed = readJson<{ orchestrator?: unknown }>(settingsPath, {});
	const orch = parsed.orchestrator;
	return orch && typeof orch === "object" && !Array.isArray(orch) ? (orch as OrchestratorConfig) : undefined;
}

/**
 * Tracks which conversations have seen at least one cache read, mirroring Pi's
 * session-level cacheRead gate so warm-up writes stay hidden while a genuine
 * mid-session 0% cache miss still renders as `0.0%`.
 */
function updateSeenCacheRead(conversationId: string | undefined, cacheReadTokens: number): boolean {
	if (!conversationId) return cacheReadTokens > 0;
	const path = seenCachePath();
	const raw = readJson<unknown>(path, []);
	const ids = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
	const alreadySeen = ids.includes(conversationId);
	if (cacheReadTokens > 0 && !alreadySeen) {
		const next = [...ids, conversationId].slice(-MAX_SEEN_CONVERSATIONS);
		writeJsonAtomic(path, next);
		return true;
	}
	return alreadySeen;
}

// ── segments ─────────────────────────────────────────────────────────────────

// Eighth-cell partial blocks, 1/8 through 7/8 of a cell.
const PARTIAL_CELLS = "▏▎▍▌▋▊▉";
const BAR_CELLS = 12;

/** Full blocks plus one partial cell track pct at ~1% resolution; always exactly `cells + 2` wide. */
export function renderBar(pct: number, cells = BAR_CELLS): string {
	const exact = (Math.max(0, Math.min(100, pct)) / 100) * cells;
	const full = Math.floor(exact);
	const eighth = Math.round((exact - full) * 8);
	const filled = Math.min(cells, eighth === 8 ? full + 1 : full);
	const partial = eighth > 0 && eighth < 8 && filled < cells ? PARTIAL_CELLS[eighth - 1]! : "";
	const empty = cells - filled - (partial ? 1 : 0);
	return fg("muted", "[") + fg(stressColor(pct), "█".repeat(filled) + partial) + fg("muted", `${"░".repeat(empty)}]`);
}

function contextSegment(input: StatusInput): Segment | undefined {
	const cw = input.context_window;
	if (!cw) return undefined;
	const rawSize = cw.context_window_size;
	const size = typeof rawSize === "number" && Number.isFinite(rawSize) ? rawSize : 0;
	const usedPct = typeof cw.used_percentage === "number" && Number.isFinite(cw.used_percentage) ? cw.used_percentage : undefined;
	// agy serializes context_window_size: 0 alongside used_percentage: 0 when the window
	// is unknown; hide the bar there rather than showing a misleading 0.0%.
	if (size <= 0 && (rawSize !== undefined || usedPct === undefined)) return undefined;
	const tokens = cw.total_input_tokens ?? 0;
	const pct = usedPct ?? (tokens / size) * 100;
	const color = stressColor(pct);
	const head = withGlyph(fg(color, GLYPHS.context), "");
	const pctText = fg(color, `${pct.toFixed(1)}%`);
	const counts = size > 0 ? ` ${fg("muted", "·")} ${fmtTokens(tokens)}${fg("muted", "/")}${fmtTokens(size)}` : "";
	return {
		text: `${head}${renderBar(pct)} ${pctText}${counts}`,
		compact: { text: `${head}${pctText}`, priority: 3 },
		priority: 6,
		right: true,
	};
}

function gitSegment(git: GitStatus): string {
	const parts: string[] = [];
	const rawBranch = sanitizeDisplay(git.branch ?? "");
	const rawOid = sanitizeDisplay(git.detachedOid ?? "");
	if (rawBranch) {
		const branch = rawBranch.length > 20 ? `${rawBranch.slice(0, 19)}${ELLIPSIS}` : rawBranch;
		parts.push(fg("link", withGlyph(GLYPHS.git, branch, " ")));
	} else if (rawOid) {
		parts.push(`${fg("warning", withGlyph(GLYPHS.git, "HEAD", " "))} ${fg("muted", rawOid.slice(0, 7))}`);
	}
	const marks: string[] = [];
	// Always show the count — `!1` not `!`, so 1 vs 100 is distinguishable.
	const add = (count: number, glyph: string, color: Color) => {
		if (count > 0) marks.push(fg(color, `${glyph}${count}`));
	};
	add(git.conflicted, "=", "error");
	add(git.deleted, "✘", "error");
	add(git.modified, "!", "warning");
	add(git.renamed, "»", "warning");
	add(git.staged, "+", "success");
	add(git.untracked, "?", "muted");
	add(git.stashed, "$", "muted");
	if (git.ahead > 0 && git.behind > 0) marks.push(fg("warning", `⇕${git.ahead}/${git.behind}`));
	else if (git.ahead > 0) marks.push(fg("success", `↑${git.ahead}`));
	else if (git.behind > 0) marks.push(fg("warning", `↓${git.behind}`));
	if (marks.length > 0) parts.push(`${fg("muted", "[")}${marks.join(" ")}${fg("muted", "]")}`);
	const state = sanitizeDisplay(git.state ?? "");
	if (state) parts.push(fg("warning", state));
	return parts.join(" ");
}

function runtimeSegment(runtime: RuntimeInfo | null | undefined): string {
	if (!runtime) return "";
	const symbol = fg("success", runtime.symbol);
	const version = sanitizeDisplay(runtime.version ?? "");
	if (!version) return nerdFont() ? symbol : "";
	return withGlyph(symbol, fg("muted", version), " ");
}

const EFFORT_COLOR: Record<string, Color> = { low: "success", medium: "link", high: "accent", xhigh: "warning", max: "error" };
const MODE_COLOR: Record<string, Color> = { auto: "success", plan: "warning", "accept-edits": "accent", "best-of-n": "link" };
const VIM_COLOR: Record<string, Color> = { NORMAL: "link", INSERT: "success", VISUAL: "warning", "V-LINE": "warning" };

function vimSegment(input: StatusInput): string {
	const mode = sanitizeDisplay(input.vim?.mode ?? "");
	if (!mode) return "";
	const key = mode.toUpperCase();
	return fg(VIM_COLOR[key] ?? "muted", key);
}

function modeSegment(input: StatusInput): string {
	const mode = sanitizeDisplay(input.cycle_mode ?? "");
	if (!mode) return "";
	return fg(MODE_COLOR[mode.toLowerCase()] ?? "muted", mode);
}

export function shortModelName(raw: string): string {
	let s = sanitizeDisplay(raw).trim();
	if (!s) return "";
	while (/\s*\([^)]*\)$/.test(s)) s = s.replace(/\s*\([^)]*\)$/, "").trim();
	if (!s.includes(" ") && s.includes("-")) {
		s = s.replace(/@.*$/, "");
		s = s.replace(/-(?:extra-low|low|medium|high|xhigh|max|thinking)$/i, "");
		s = s.replace(/^(?:gemini-4-|gemini-|claude-)/i, "");
		s = s.replace(/(\d)-(\d)/g, "$1.$2");
		return s
			.split("-")
			.filter(Boolean)
			.map((tok) => (/^[a-z]/i.test(tok) && tok !== tok.toUpperCase() ? tok[0]!.toUpperCase() + tok.slice(1) : tok))
			.join(" ");
	}
	return s.replace(/^(?:gemini\s+4\s+|gemini\s+|claude\s+)/i, "").trim();
}

function cleanModelName(raw: string, effort: string | undefined): string {
	let name = raw.replace(/\s*\([^)]*context\)$/i, "").trim();
	// If display_name still carries the effort in parens (e.g. "Gemini 4 Argon (Medium)"),
	// drop it when `model.effort` renders it separately so effort never shows twice.
	if (effort) {
		const suffix = new RegExp(`\\s*\\(${effort.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s+thinking)?\\)$`, "i");
		name = name.replace(suffix, "").trim();
	}
	return name || raw;
}

function modelColor(raw: string): Color {
	const s = raw.toLowerCase();
	if (s.includes("gemini")) return "link";
	if (s.includes("claude")) return "warning";
	if (s.includes("gpt")) return "success";
	return "accent";
}

const ORCHESTRATOR_RE = /^Orchestrator(?:\s*\(([^)]+)\))?$/i;

function formatOrchestratorName(name: string, orchestrator?: OrchestratorConfig): string {
	const match = ORCHESTRATOR_RE.exec(name);
	if (!match) return name;
	const planner = sanitizeDisplay(match[1] ?? "").trim() || shortModelName(orchestrator?.planner ?? "");
	const executor = shortModelName(orchestrator?.executor ?? "") || (orchestrator !== undefined ? "Hydrogen" : "");
	if (planner && executor) return `Orchestrator (${planner} → ${executor})`;
	if (planner) return `Orchestrator (${planner})`;
	return name;
}

function modelSegment(input: StatusInput, withEffort = true, orchestrator?: OrchestratorConfig): string {
	const rawEffort = sanitizeDisplay(input.model?.effort ?? "").toLowerCase();
	const effort = rawEffort && rawEffort !== "off" ? rawEffort : undefined;
	// Go's StatusLineModelInfo marshals unset display_name / id as "" (no omitempty), so fall back on empty strings.
	const rawName = sanitizeDisplay(input.model?.display_name ?? "") || sanitizeDisplay(input.model?.id ?? "") || "no-model";
	const name = formatOrchestratorName(cleanModelName(rawName, effort), orchestrator);
	let text = withGlyph(fg("link", GLYPHS.model), fg(modelColor(`${rawName} ${input.model?.id ?? ""}`), name));
	if (effort && withEffort) {
		text += `${fg("muted", " · ")}${fg(EFFORT_COLOR[effort] ?? "link", withGlyph(GLYPHS.thinking, effort))}`;
	}
	return text;
}

function sandboxSegment(input: StatusInput): string {
	return input.sandbox?.enabled ? fg("muted", "sandbox") : "";
}

const FINISHED_SUBAGENT_STATUSES = new Set(["completed", "failed", "canceled", "cancelled"]);

function subagentsSegment(input: StatusInput): string {
	const active = input.subagents?.filter((s) => !FINISHED_SUBAGENT_STATUSES.has((s.status ?? "").toLowerCase())).length ?? 0;
	if (active <= 0) return "";
	return fg("muted", `${active} ${active === 1 ? "subagent" : "subagents"}`);
}

function tasksSegment(input: StatusInput): string {
	const count = input.task_count ?? 0;
	if (count <= 0) return "";
	return fg("muted", `${count} ${count === 1 ? "task" : "tasks"}`);
}

/**
 * Latest request's cache hit rate, matching pi-zxy-ui and cc-statusline: hidden
 * until the session's first cache read so warm-up writes stay quiet, while a
 * mid-session 0% miss renders in error red.
 */
function cacheSegment(input: StatusInput, seenCacheRead: boolean): string {
	const u = input.context_window?.current_usage;
	if (!u) return "";
	const read = u.cache_read_input_tokens ?? 0;
	if (!seenCacheRead && read <= 0) return "";
	const total = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + read;
	if (total <= 0) return "";
	const pct = (read / total) * 100;
	let color: Color = "success";
	if (pct < 30) color = "error";
	else if (pct < 70) color = "warning";
	return fg(color, withGlyph(GLYPHS.cacheHit, `${pct.toFixed(1)}%`));
}

// Window and generic pool tokens ignored when matching a quota bucket key to the active model.
const QUOTA_WINDOW_RE = /^(?:\d+(?:s|m|h|hr|d|day|w)|hourly|daily|weekly|week|monthly|short|long|default|global|all|pool|quota|limit|bucket)$/;
const WEEKLY_KEY_RE = /(?:^|[^a-z0-9])(?:weekly|week|7d|7day|1w)(?:$|[^a-z0-9])/i;
const MODEL_NOISE_RE = /^(?:model|models|preview|latest|context|thinking|low|medium|high|xhigh|max)$/;

export interface SelectedQuota {
	bucket: string;
	fraction: number;
	resetInSeconds?: number;
}

export interface SelectedQuotaPair {
	/** Short-window (e.g. 5h) or sole non-weekly bucket; rendered with reset countdown. */
	primary?: SelectedQuota;
	/** Weekly bucket (e.g. `gemini-weekly`); rendered as percentage only without reset countdown. */
	weekly?: SelectedQuota;
}

function resolveResetSeconds(bucket: { reset_in_seconds?: number; reset_time?: string }, now: number): number | undefined {
	if (typeof bucket.reset_in_seconds === "number" && Number.isFinite(bucket.reset_in_seconds) && bucket.reset_in_seconds > 0) {
		return bucket.reset_in_seconds;
	}
	if (bucket.reset_time) {
		const ms = Date.parse(bucket.reset_time) - now;
		if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
	}
	return undefined;
}

/**
 * Resolves the active model's matching non-disabled quota buckets into a short-
 * window (`primary`, e.g. `gemini-5h`) and optional `weekly` (`gemini-weekly`)
 * slot. Within each slot the tightest remaining fraction wins (tie-breaking on
 * shortest reset window).
 */
export function selectQuotaBuckets(input: StatusInput, now = Date.now()): SelectedQuotaPair | undefined {
	const entries = Object.entries(input.quota ?? {}).filter(
		([, b]) => b && !b.disabled && typeof b.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction) && b.remaining_fraction >= 0,
	);
	if (entries.length === 0) return undefined;

	const id = (input.model?.id ?? "").trim().toLowerCase();
	const display = (input.model?.display_name ?? "").trim().toLowerCase();

	const pickTightest = (list: typeof entries): SelectedQuota => {
		const sorted = [...list].sort(([, a], [, b]) => {
			const diff = a.remaining_fraction! - b.remaining_fraction!;
			if (diff !== 0) return diff;
			const ra = resolveResetSeconds(a, now) ?? Number.POSITIVE_INFINITY;
			const rb = resolveResetSeconds(b, now) ?? Number.POSITIVE_INFINITY;
			return ra - rb;
		});
		const [bucket, best] = sorted[0]!;
		return {
			bucket,
			fraction: Math.max(0, Math.min(1, best.remaining_fraction!)),
			resetInSeconds: resolveResetSeconds(best, now),
		};
	};

	const splitWindows = (list: typeof entries): SelectedQuotaPair => {
		const weeklyList = list.filter(([k]) => WEEKLY_KEY_RE.test(k));
		const shortList = list.filter(([k]) => !WEEKLY_KEY_RE.test(k));
		return {
			primary: shortList.length > 0 ? pickTightest(shortList) : undefined,
			weekly: weeklyList.length > 0 ? pickTightest(weeklyList) : undefined,
		};
	};

	// agy buckets third-party models (Claude, GPT-OSS, …) under shared `3p-*` keys rather than a
	// per-family name, so a non-Gemini model would match nothing by tokens; route it to them.
	if (!`${id} ${display}`.includes("gemini")) {
		const thirdParty = entries.filter(([k]) => /^3p(?:$|[^a-z0-9])/i.test(k));
		if (thirdParty.length > 0) return splitWindows(thirdParty);
	}
	const exact = entries.filter(([key]) => {
		const k = key.toLowerCase();
		return (id && k === id) || (display && k === display);
	});
	if (exact.length > 0) return splitWindows(exact);

	const tokenize = (text: string, ignore: RegExp) =>
		text
			.toLowerCase()
			.split(/[^a-z0-9]+/)
			.filter((t) => t.length >= 2 && !ignore.test(t));

	const modelTokens = new Set(tokenize(`${id} ${display}`, MODEL_NOISE_RE));
	if (modelTokens.size > 0) {
		const scored = entries.map((entry) => {
			const keyTokens = tokenize(entry[0], QUOTA_WINDOW_RE);
			let matched = 0;
			let unmatched = 0;
			for (const tok of keyTokens) {
				if (modelTokens.has(tok)) matched++;
				else unmatched++;
			}
			return { entry, matched, unmatched, isGeneric: keyTokens.length === 0 };
		});
		const clean = scored.filter((s) => s.matched > 0 && s.unmatched === 0);
		if (clean.length > 0) {
			const maxMatched = Math.max(...clean.map((s) => s.matched));
			return splitWindows(clean.filter((s) => s.matched === maxMatched).map((s) => s.entry));
		}
		const generic = scored.filter((s) => s.isGeneric);
		if (generic.length > 0) return splitWindows(generic.map((s) => s.entry));
		// Only buckets clearly named for other model families remain: stay quiet rather than mislead.
		return undefined;
	}

	return splitWindows(entries);
}

function quotaColor(pct: number): Color {
	if (pct < 20) return "error";
	if (pct < 50) return "warning";
	return "success";
}

function quotaSegment(input: StatusInput, now: number): string {
	const selected = selectQuotaBuckets(input, now);
	if (!selected) return "";
	const { primary, weekly } = selected;
	const primaryPct = primary ? Math.round(primary.fraction * 100) : undefined;
	const weeklyPct = weekly ? Math.round(weekly.fraction * 100) : undefined;
	const leadPct = primaryPct ?? weeklyPct;
	if (leadPct === undefined) return "";
	const formatQuota = (bucket: SelectedQuota | undefined, pct: number | undefined): string | undefined => {
		if (!bucket || pct === undefined) return undefined;
		const pctText = fg(quotaColor(pct), `${pct}%`);
		return bucket.resetInSeconds
			? `${pctText} ${fg("muted", formatDuration(bucket.resetInSeconds * 1000))}`
			: pctText;
	};
	const parts = [formatQuota(primary, primaryPct), formatQuota(weekly, weeklyPct)].filter((p): p is string => Boolean(p));
	return withGlyph(fg(quotaColor(leadPct), GLYPHS.quota), parts.join(fg("muted", " · ")));
}

export interface OrchestratorConfig {
	planner?: string;
	executor?: string;
}

export interface Probes {
	cwd: string;
	git?: GitStatus;
	runtime?: RuntimeInfo | null;
	/** True once this conversation has recorded at least one cache read. */
	seenCacheRead?: boolean;
	orchestrator?: OrchestratorConfig;
}

export function renderLines(input: StatusInput, probes: Probes, width: number, now = Date.now()): [string, string] {
	const cwd = sanitizeDisplay(basename(formatCwd(probes.cwd))) || "~";
	const maxCwd = Math.min(30, Math.max(10, Math.floor(width * 0.4)));
	const cwdHead = withGlyph(fg("link", GLYPHS.cwd), "");
	const context = contextSegment(input);

	// Line 1 shed order (pi-zxy-ui/STYLE.md §3.11):
	// runtime (2), context bar → percentage (3), git (4), cwd (5); percentage stays (6).
	const line1 = layoutRow(
		[
			{
				text: `${cwdHead}${fg("accent", truncateName(cwd, maxCwd))}`,
				priority: 5,
			},
			{ text: probes.git ? gitSegment(probes.git) : "", priority: 4 },
			{ text: runtimeSegment(probes.runtime), priority: 2 },
			...(context ? [context] : []),
		],
		width,
		" ",
	);

	const fullModel = modelSegment(input, true, probes.orchestrator);
	const bareModel = modelSegment(input, false, probes.orchestrator);
	const seenCacheRead = probes.seenCacheRead ?? (input.context_window?.current_usage?.cache_read_input_tokens ?? 0) > 0;

	// Line 2 shed order (aligned with pi-zxy-ui line 2: model anchored on the left):
	// stats drop from the right (quota 1, cache hit 2), then trailing
	// statuses from the right (tasks 4, subagents 5, sandbox 6, mode 7, vim 8),
	// then effort (9); bare model stays (10).
	const line2 = layoutRow(
		[
			{
				text: fullModel,
				compact: bareModel !== fullModel ? { text: bareModel, priority: 9 } : undefined,
				priority: 10,
			},
			{ text: vimSegment(input), priority: 8 },
			{ text: modeSegment(input), priority: 7 },
			{ text: sandboxSegment(input), priority: 6 },
			{ text: subagentsSegment(input), priority: 5 },
			{ text: tasksSegment(input), priority: 4 },
			{ text: cacheSegment(input, seenCacheRead), priority: 2, right: true },
			{ text: quotaSegment(input, now), priority: 1, right: true },
		],
		width,
		LINE2_LEFT_SEP,
	);

	return [line1, line2];
}

// ── entry ────────────────────────────────────────────────────────────────────

function resolveWidth(input: StatusInput): number {
	for (const candidate of [input.terminal_width, Number(process.env.COLUMNS)]) {
		if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
			return Math.max(1, Math.floor(candidate) - EDGE_MARGIN);
		}
	}
	return 120 - EDGE_MARGIN;
}

async function main(): Promise<void> {
	let raw = "";
	for await (const chunk of process.stdin) raw += chunk;
	const input = JSON.parse(raw) as StatusInput;
	// Go's StatusLineWorkspace / StatusLineData marshal unset paths as "" (no omitempty).
	const cwd = input.workspace?.current_dir?.trim() || input.cwd?.trim() || process.cwd();
	const width = resolveWidth(input);

	const path = cwdCachePath(cwd);
	const cache = readJson<CwdCache>(path, {});
	const cachedRuntime = cache.runtime;
	const freshRuntime = cachedRuntime && Date.now() - cachedRuntime.at < RUNTIME_TTL_MS ? cachedRuntime : undefined;
	const [git, runtime] = await Promise.all([readGitStatus(cwd), freshRuntime ? freshRuntime.value : readRuntime(cwd)]);
	const next: CwdCache = {
		runtime: freshRuntime ?? { at: Date.now(), value: runtime },
		git: git === null ? cache.git : git,
	};
	if (JSON.stringify(next) !== JSON.stringify(cache)) writeJsonAtomic(path, next);

	const seenCacheRead = updateSeenCacheRead(
		input.conversation_id,
		input.context_window?.current_usage?.cache_read_input_tokens ?? 0,
	);
	const rawModel = input.model?.display_name || input.model?.id || "";
	const orchestrator = /^Orchestrator\b/i.test(rawModel.trim()) ? (readOrchestratorSettings() ?? {}) : undefined;

	const [line1, line2] = renderLines(input, { cwd, git: next.git, runtime, seenCacheRead, orchestrator }, width);
	// Prefix one space so both rows align with agy's built-in status line padding.
	process.stdout.write(` ${line1}\n ${line2}\n`);
}

if (import.meta.main) {
	main().catch((err: unknown) => {
		// agy discards output on non-zero exit and disables the status line after
		// 30 consecutive failures, so exit 0 with the error shown in the bar.
		const message = sanitizeDisplay(err instanceof Error ? err.message : String(err)) || "unknown error";
		process.stderr.write(`statusline: ${message}\n`);
		process.stdout.write(` statusline error: ${message}\n`);
	});
}
