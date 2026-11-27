import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
	cellWidth,
	formatDuration,
	layoutRow,
	parseGitStatus,
	renderBar,
	renderLines,
	sanitizeDisplay,
	selectQuotaBuckets,
	shortModelName,
	truncateCell,
	type StatusInput,
} from "./statusline.ts";

// UU Remote sessions export UUYC_IN_MUX, which drops the Nerd glyphs; the tests
// start without it and the one that needs it sets it.
delete process.env.UUYC_IN_MUX;

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const SCRIPT = join(import.meta.dirname, "statusline.ts");

test("parseGitStatus counts porcelain v2 entries and headers", () => {
	const status = parseGitStatus(
		[
			"# branch.oid 0123456789abcdef",
			"# branch.head main",
			"# branch.ab +2 -1",
			"# stash 3",
			"1 .M N... 100644 100644 100644 h h a.ts",
			"1 M. N... 100644 100644 100644 h h b.ts",
			"1 MM N... 100644 100644 100644 h h c.ts",
			"1 .D N... 100644 100644 000000 h h d.ts",
			"2 R. N... 100644 100644 100644 h h R100 e.ts\tf.ts",
			"u UU N... 100644 100644 100644 100644 h h h g.ts",
			"? h.ts",
			"? i.ts",
		].join("\n"),
	);
	assert.deepEqual(status, {
		branch: "main",
		ahead: 2,
		behind: 1,
		stashed: 3,
		modified: 2,
		staged: 2,
		deleted: 1,
		renamed: 1,
		conflicted: 1,
		untracked: 2,
	});
	const detached = parseGitStatus("# branch.oid 0123456789abcdef\n# branch.head (detached)\n");
	assert.equal(detached.branch, undefined);
	assert.equal(detached.detachedOid, "0123456789abcdef");
});

test("cellWidth skips SGR codes and counts CJK as two cells", () => {
	assert.equal(cellWidth("\x1b[36m中文ab\x1b[39m"), 6);
});

test("truncateCell cuts wide and ANSI text cleanly within maxWidth", () => {
	assert.equal(strip(truncateCell("\x1b[36mGemini 4 Neon\x1b[39m", 8)), "Gemini …");
	assert.equal(cellWidth(truncateCell("\x1b[36m中文测试项目\x1b[39m", 7)), 7);
	assert.equal(strip(truncateCell("中文测试项目", 6)), "中文…");
	assert.equal(truncateCell("abc", 1), "…");
	// Non-SGR CSI sequences must not swallow subsequent text up to the next `m`.
	assert.ok(truncateCell("\x1b[2Khello world item", 10).includes("hello"), "must not eat text until `m`");
});

test("sanitizeDisplay strips CSI/OSC escapes and control characters", () => {
	assert.equal(sanitizeDisplay("dir\x1b]52;c;YWJj\x07\nline2\t\x1b[31mred\x1b[0m"), "dir line2 red");
	const [l1, l2] = renderLines(
		{
			model: { id: "gemini-4-neon", display_name: "Evil\x1b]0;pwn\x07\nModel" },
			cycle_mode: "auto\nfake",
		},
		{ cwd: "/tmp/proj\x1b[2J\ninject", git: { ...GIT, state: "REBASING\n1/2" } },
		140,
	);
	assert.ok(!l1.includes("\n") && !l2.includes("\n"), "no injected newlines");
	assert.ok(!l1.includes("\x1b[2J") && !l2.includes("\x1b]0;"), "no injected terminal escapes");
	assert.ok(strip(l1).includes("REBASING 1/2"), l1);
});

test("renderBar is always cells + 2 wide and tracks eighths", () => {
	assert.equal(strip(renderBar(50)), "[██████░░░░░░]");
	assert.equal(strip(renderBar(37.5)), "[████▌░░░░░░░]");
	for (const pct of [0, 1, 33.3, 99.9, 100, 140]) assert.equal(cellWidth(renderBar(pct)), 14);
});

test("formatDuration scales across seconds, minutes, hours, and days", () => {
	assert.equal(formatDuration(42_000), "42s");
	assert.equal(formatDuration(125_000), "2m");
	assert.equal(formatDuration(7_200_000), "2h");
	assert.equal(formatDuration(7_500_000), "2h 5m");
	assert.equal(formatDuration(90_000_000), "1d 1h");
	assert.equal(formatDuration(172_800_000), "2d");
});

test("layoutRow right-aligns, compacts/drops in priority order, and truncates over-wide last segment", () => {
	const segs = [
		{ text: "long-path-xxxxx", compact: { text: "path", priority: 0 }, priority: 2 },
		{ text: "git", priority: 1 },
		{ text: "CONTEXT-BAR", compact: { text: "CTX", priority: 3 }, priority: 4, right: true },
	];
	assert.equal(layoutRow(segs, 40), `long-path-xxxxx git${" ".repeat(10)}CONTEXT-BAR`);
	assert.equal(layoutRow(segs, 25), `path git${" ".repeat(6)}CONTEXT-BAR`);
	assert.equal(layoutRow(segs, 15), "CONTEXT-BAR");
	assert.equal(layoutRow(segs, 7), "CTX");
	// Too narrow even for the final segment: truncated rather than wrapping agy's bar.
	assert.equal(strip(layoutRow(segs, 2)), "C…");
	// A compact form wider than its text is skipped, not swapped in.
	const wider = [
		{ text: "a…", compact: { text: "abcdef", priority: 0 }, priority: 2 },
		{ text: "git", priority: 1 },
	];
	assert.equal(layoutRow(wider, 4), "a…");
});

test("selectQuotaBuckets matches active model family and separates 5h and weekly windows", () => {
	const quota = {
		"gemini-5h": { remaining_fraction: 0.87, reset_in_seconds: 1200 },
		"gemini-weekly": { remaining_fraction: 0.92, reset_in_seconds: 86400 },
		"claude-5h": { remaining_fraction: 0.15, reset_in_seconds: 600 },
	};
	assert.deepEqual(selectQuotaBuckets({ model: { id: "gemini-4-neon-xhigh", display_name: "Gemini 4 Neon" }, quota }), {
		primary: { bucket: "gemini-5h", fraction: 0.87, resetInSeconds: 1200 },
		weekly: { bucket: "gemini-weekly", fraction: 0.92, resetInSeconds: 86400 },
	});
	// More specific tier beats broader family, and foreign sibling tier is excluded.
	assert.equal(
		selectQuotaBuckets({
			model: { id: "gemini-2.5-flash", display_name: "Gemini 2.5 Flash" },
			quota: {
				"gemini-pro-5h": { remaining_fraction: 0.1 },
				"gemini-5h": { remaining_fraction: 0.5 },
				"gemini-flash-5h": { remaining_fraction: 0.95 },
			},
		})?.primary?.bucket,
		"gemini-flash-5h",
	);
	// Weekly-only bucket populates `weekly` without a `primary`.
	assert.deepEqual(
		selectQuotaBuckets({
			model: { id: "gemini-4-neon" },
			quota: { "gemini-weekly": { remaining_fraction: 0.65, reset_in_seconds: 86400 } },
		}),
		{ primary: undefined, weekly: { bucket: "gemini-weekly", fraction: 0.65, resetInSeconds: 86400 } },
	);
	// Disabled or negative buckets are skipped.
	assert.equal(
		selectQuotaBuckets({
			model: { id: "gemini-4-neon" },
			quota: {
				"gemini-5h": { remaining_fraction: 0.1, disabled: true },
				"gemini-weekly": { remaining_fraction: -1 },
			},
		}),
		undefined,
	);
	// Unrelated model family buckets are not misattributed.
	assert.equal(
		selectQuotaBuckets({
			model: { id: "gemini-4-neon" },
			quota: { "claude-5h": { remaining_fraction: 0.4 } },
		}),
		undefined,
	);
	// Non-Gemini models (e.g. Claude) read the shared `3p-*` buckets.
	assert.deepEqual(
		selectQuotaBuckets({
			model: { id: "Claude Sonnet 5.5 (Medium)", display_name: "Claude Sonnet 5.5 (Medium)" },
			quota: {
				"3p-5h": { remaining_fraction: 0.5, reset_in_seconds: 100 },
				"3p-weekly": { remaining_fraction: 0.7, reset_in_seconds: 200 },
				"gemini-5h": { remaining_fraction: 0.9 },
			},
		}),
		{
			primary: { bucket: "3p-5h", fraction: 0.5, resetInSeconds: 100 },
			weekly: { bucket: "3p-weekly", fraction: 0.7, resetInSeconds: 200 },
		},
	);
	// Generic pool buckets apply to any model.
	assert.equal(
		selectQuotaBuckets({
			model: { id: "gemini-4-neon" },
			quota: { default: { remaining_fraction: 0.64 } },
		})?.primary?.bucket,
		"default",
	);
});

const SAMPLE: StatusInput = {
	model: { id: "gemini-4-neon-xhigh", display_name: "Gemini 4 Neon (XHigh)", effort: "xhigh" },
	cycle_mode: "auto",
	vim: { mode: "NORMAL" },
	sandbox: { enabled: true },
	subagents: [
		{ name: "research-1", status: "running" },
		{ name: "research-2", status: "completed" },
	],
	task_count: 2,
	context_window: {
		context_window_size: 200_000,
		total_input_tokens: 75_000,
		total_output_tokens: 1900,
		used_percentage: 37.5,
		current_usage: { input_tokens: 1000, output_tokens: 400, cache_creation_input_tokens: 0, cache_read_input_tokens: 9000 },
	},
	quota: {
		"gemini-5h": { remaining_fraction: 0.87, reset_in_seconds: 1200 },
		"gemini-weekly": { remaining_fraction: 0.95, reset_in_seconds: 86400 },
		"claude-5h": { remaining_fraction: 0.1, reset_in_seconds: 600 },
	},
};

const GIT = parseGitStatus("# branch.head main\n1 .M N... 1 1 1 h h a.ts\n1 .M N... 1 1 1 h h b.ts\n");
const PROBES = { cwd: "/tmp/proj", git: GIT, runtime: { name: "nodejs", symbol: "N", version: "24.16.0" }, seenCacheRead: true };

test("renderLines draws all segments across two rows when there is room", () => {
	const [raw1, raw2] = renderLines(SAMPLE, PROBES, 140);
	const line1 = strip(raw1);
	const line2 = strip(raw2);
	for (const part of ["proj", "main", "!2", "N 24.16.0", "[████▌░░░░░░░]", "37.5%", "75k/200k"]) {
		assert.ok(line1.includes(part), `line1 lacks ${part}: ${line1}`);
	}
	assert.ok(!line1.includes("/tmp/proj"), line1);
	for (const part of ["Gemini 4 Neon", "xhigh", "NORMAL", "auto", "sandbox", "1 subagent", "2 tasks", "90.0%", "87% 20m · 95% 1d"]) {
		assert.ok(line2.includes(part), `line2 lacks ${part}: ${line2}`);
	}
	assert.ok(!line2.includes("1.9k"), line2);
	// Model + effort anchor the left of row two, matching Pi's footer.
	assert.ok(line2.indexOf("Gemini 4 Neon") < line2.indexOf("NORMAL") && line2.indexOf("NORMAL") < line2.indexOf("auto"), line2);
	// Duplicate effort suffix in display_name is stripped when effort is shown separately.
	assert.ok(!line2.includes("(XHigh)"), line2);
	// Completed subagents are excluded from the active count.
	assert.ok(!line2.includes("2 subagents"), line2);
	assert.equal(cellWidth(line1), 140);
	assert.equal(cellWidth(line2), 140);
});

test("line 1 sheds in the exact order shared with Pi's footer (STYLE.md §3.11)", () => {
	// runtime, context bar → percentage, git, cwd; percentage stays.
	const order = ["24.16.0", "75k/200k", "main", "proj", "37.5%"];
	for (let width = 8; width <= 140; width++) {
		const [raw1] = renderLines(SAMPLE, PROBES, width);
		const line1 = strip(raw1);
		assert.ok(cellWidth(line1) <= width, `${width}: line1 too wide: ${line1}`);
		const kept = order.map((part) => line1.includes(part));
		assert.ok(!kept.some((shown, i) => shown && kept.slice(i + 1).includes(false)), `${width}: line1 out of order: ${line1}`);
	}
});

test("line 2 drops stats from the right before left metadata, keeping the model name last", () => {
	// quota, cache hit, tasks, subagents, sandbox, mode, vim, effort, model.
	const order = ["87% 20m · 95% 1d", "90.0%", "2 tasks", "1 subagent", "sandbox", "auto", "NORMAL", "xhigh", "Gemini 4 Neon"];
	for (let width = 20; width <= 140; width++) {
		const [, raw2] = renderLines(SAMPLE, PROBES, width);
		const line2 = strip(raw2);
		assert.ok(cellWidth(line2) <= width, `${width}: line2 too wide: ${line2}`);
		const kept = order.map((part) => line2.includes(part));
		assert.ok(!kept.some((shown, i) => shown && kept.slice(i + 1).includes(false)), `${width}: line2 out of order: ${line2}`);
	}
	// Narrower than bare model name: truncates cleanly instead of overflowing.
	const [, veryNarrow] = renderLines(SAMPLE, PROBES, 10);
	assert.ok(cellWidth(veryNarrow) <= 10, veryNarrow);
	assert.ok(strip(veryNarrow).endsWith("…"), veryNarrow);
});

test("long cwd and branch are cut with the ellipsis Pi and Claude use", () => {
	const longBranch = { ...GIT, branch: "feature/very-long-branch-name" };
	const [raw1] = renderLines(SAMPLE, { cwd: "/tmp/aaa/bbb/ccc/ddd/eee/fff/project", git: longBranch }, 140);
	const wide = strip(raw1);
	assert.ok(wide.includes("feature/very-long-b… ") && wide.includes("project") && !wide.includes("/fff/"), wide);
	// At width 30, maxCwd is floor(30 * 0.4) = 12: long basename is truncated.
	const [rawNarrow] = renderLines({}, { cwd: "/tmp/x/averyverylongname" }, 30);
	assert.ok(strip(rawNarrow).includes("averyverylo…") && !strip(rawNarrow).includes("/tmp/"), rawNarrow);
	// Basename wider than maxCwd: the cut basename stays instead of widening.
	const [longBase] = renderLines(SAMPLE, { cwd: "/tmp/x/averyverylongname-project", git: GIT }, 40);
	assert.ok(strip(longBase).includes("averyverylongna…") && !strip(longBase).includes("-project") && strip(longBase).includes("main"), longBase);
});

test("UU Remote's terminal drops Nerd glyphs and their gaps on both rows", () => {
	process.env.UUYC_IN_MUX = "1";
	try {
		const [raw1, raw2] = renderLines(SAMPLE, PROBES, 140);
		const [l1, r1] = strip(raw1).split(/ {2,}/);
		const [l2, r2] = strip(raw2).split(/ {2,}/);
		assert.equal(l1, "proj main [!2] 24.16.0");
		assert.equal(r1, "[████▌░░░░░░░] 37.5% · 75k/200k");
		assert.equal(l2, "Gemini 4 Neon · xhigh · NORMAL · auto · sandbox · 1 subagent · 2 tasks");
		assert.equal(r2, "90.0% | 87% 20m · 95% 1d");
		// Without its icon a runtime with no version shows nothing.
		const [noVer] = renderLines(SAMPLE, { ...PROBES, runtime: { name: "nodejs", symbol: "N" } }, 140);
		assert.ok(strip(noVer).startsWith("proj main [!2]  "), noVer);
	} finally {
		delete process.env.UUYC_IN_MUX;
	}
});

test("cache hit hides before first cache read, then shows genuine 0% miss, and quota shows reset countdown", () => {
	const miss: StatusInput = {
		...SAMPLE,
		context_window: {
			...SAMPLE.context_window,
			current_usage: { input_tokens: 5000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
		},
		quota: { "gemini-5h": { remaining_fraction: 0, reset_in_seconds: 5400 } },
	};
	const [, warmup] = renderLines(miss, { cwd: "/tmp", seenCacheRead: false }, 140);
	assert.ok(!strip(warmup).includes("0.0%"), warmup);
	assert.ok(strip(warmup).includes("0% 1h 30m"), warmup);
	assert.ok(warmup.includes("\x1b[31m"), "0% quota renders in error red");

	const [, busted] = renderLines(miss, { cwd: "/tmp", seenCacheRead: true }, 140);
	assert.ok(strip(busted).includes("0.0%"), busted);

	// Falls back to ISO reset_time when reset_in_seconds is absent, and omits countdown when past/missing.
	const now = Date.parse("2026-11-26T10:00:00Z");
	const [, fromIso] = renderLines(
		{ ...SAMPLE, quota: { "gemini-5h": { remaining_fraction: 0.83, reset_time: "2026-11-26T13:20:00Z" } } },
		{ cwd: "/tmp" },
		140,
		now,
	);
	assert.ok(strip(fromIso).includes("83% 3h 20m"), fromIso);
	const [, elapsed] = renderLines(
		{ ...SAMPLE, quota: { "gemini-5h": { remaining_fraction: 0.83, reset_time: "2026-11-26T09:59:00Z" } } },
		{ cwd: "/tmp" },
		140,
		now,
	);
	assert.ok(strip(elapsed).endsWith("83%"), elapsed);

	// Weekly quota keeps its own threshold colour and also appends its reset duration.
	const [, lowWeekly] = renderLines(
		{
			...SAMPLE,
			quota: {
				"gemini-5h": { remaining_fraction: 0.85, reset_in_seconds: 3600 },
				"gemini-weekly": { remaining_fraction: 0.12, reset_in_seconds: 172_800 },
			},
		},
		{ cwd: "/tmp" },
		140,
		now,
	);
	assert.ok(strip(lowWeekly).endsWith("85% 1h · 12% 2d"), lowWeekly);
	assert.ok(lowWeekly.includes("\x1b[31m12%\x1b[39m"), "low weekly quota renders in error red");
});

test("empty Go non-omitempty strings fall back cleanly and unknown context_window_size hides 0.0% bar", () => {
	// agy marshals unset display_name / id as "" and unknown window as size 0 + used_percentage 0.
	const [l1, l2] = renderLines(
		{
			model: { id: "gemini-4-neon", display_name: "" },
			cycle_mode: "auto",
			context_window: { total_input_tokens: 50_000, context_window_size: 0, used_percentage: 0 },
		},
		{ cwd: "/tmp/proj" },
		120,
	);
	assert.ok(!strip(l1).includes("0.0%"), l1);
	assert.ok(strip(l2).includes("gemini-4-neon"), l2);

	// Both display_name and id empty: falls back to "no-model" without a stray leading separator.
	process.env.UUYC_IN_MUX = "1";
	try {
		const [, bare] = renderLines({ model: { id: "", display_name: "" }, cycle_mode: "auto" }, { cwd: "/tmp" }, 120);
		assert.equal(strip(bare), "no-model · auto");
	} finally {
		delete process.env.UUYC_IN_MUX;
	}

	// Partial payload with no context_window_size key at all still renders used_percentage.
	const [pctOnly] = renderLines({ context_window: { used_percentage: 42 } }, { cwd: "/tmp" }, 120);
	assert.ok(strip(pctOnly).includes("42.0%"), pctOnly);
});

function run(input: string, cwd: string, env: Record<string, string> = {}) {
	return spawnSync(process.execPath, [SCRIPT], {
		input,
		cwd,
		encoding: "utf8",
		env: { ...process.env, TMPDIR: mkdtempSync(join(tmpdir(), "agy-sl-cache-")), ...env },
	});
}

/** A temp repo with one empty commit, so state files can name a real HEAD. */
function initRepo(): string {
	const repo = mkdtempSync(join(tmpdir(), "agy-sl-repo-"));
	execFileSync("git", ["init", "-q", "-b", "trunk"], { cwd: repo });
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
	return repo;
}

test("script reads terminal_width, finds parent repo without $HOME .git, and aligns both rows", () => {
	const repo = initRepo();
	writeFileSync(join(repo, "new.txt"), "x");
	const sub = join(repo, "pkg");
	mkdirSync(sub);
	const input = JSON.stringify({ ...SAMPLE, terminal_width: 140, workspace: { current_dir: sub } });

	const inRepo = run(input, sub, { COLUMNS: "" });
	assert.equal(inRepo.status, 0, inRepo.stderr);
	const lines = strip(inRepo.stdout).trimEnd().split("\n");
	assert.equal(lines.length, 2);
	assert.ok(lines[0]!.startsWith(" ") && lines[1]!.startsWith(" "), "leading 1-cell margin");
	assert.ok(lines[0]!.includes("trunk") && lines[0]!.includes("?1"), lines[0]);
	assert.ok(lines[1]!.includes("Gemini 4 Neon") && lines[1]!.includes("87%"), lines[1]);
	// 1-cell left + 1-cell right margin => total width <= terminal_width - 1.
	assert.ok(cellWidth(lines[0]!) <= 139 && cellWidth(lines[1]!) <= 139, lines.join("\n"));

	const homeIsRepo = run(input, sub, { HOME: repo });
	assert.ok(!strip(homeIsRepo.stdout).includes("trunk"), homeIsRepo.stdout);

	// Empty workspace.current_dir falls back to top-level cwd instead of using "".
	const emptyWs = run(JSON.stringify({ ...SAMPLE, terminal_width: 140, workspace: { current_dir: "" }, cwd: sub }), tmpdir());
	assert.equal(emptyWs.status, 0, emptyWs.stderr);
	assert.ok(strip(emptyWs.stdout).includes("trunk"), emptyWs.stdout);
});

test("script labels in-progress merge and rebase states", () => {
	const repo = initRepo();
	const gitDir = join(repo, ".git");
	const input = JSON.stringify({ ...SAMPLE, terminal_width: 140, workspace: { current_dir: repo } });
	writeFileSync(join(gitDir, "MERGE_HEAD"), execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo }));
	assert.ok(strip(run(input, repo).stdout).includes("trunk MERGING"));

	mkdirSync(join(gitDir, "rebase-merge"));
	writeFileSync(join(gitDir, "rebase-merge", "msgnum"), "2\n");
	writeFileSync(join(gitDir, "rebase-merge", "end"), "5\n");
	const rebasing = strip(run(input, repo).stdout);
	assert.ok(rebasing.includes("REBASING 2/5") && !rebasing.includes("MERGING"), rebasing);
});

test("a failed git probe keeps the last good status", () => {
	const repo = initRepo();
	const input = JSON.stringify({ ...SAMPLE, terminal_width: 140, workspace: { current_dir: repo } });
	const env = { TMPDIR: mkdtempSync(join(tmpdir(), "agy-sl-cache-")) };
	assert.ok(strip(run(input, repo, env).stdout).includes("trunk"));
	const noGit = run(input, repo, { ...env, PATH: dirname(process.execPath) });
	assert.equal(noGit.status, 0, noGit.stderr);
	assert.match(noGit.stderr, /git status failed/);
	assert.ok(strip(noGit.stdout).includes("trunk"), noGit.stdout);
});

test("runtime version caches per cwd and re-probes once stale", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-sl-node-"));
	writeFileSync(join(dir, "package.json"), "{}");
	const input = JSON.stringify({ ...SAMPLE, terminal_width: 140, workspace: { current_dir: dir } });
	const env = { TMPDIR: mkdtempSync(join(tmpdir(), "agy-sl-cache-")) };
	assert.ok(strip(run(input, dir, env).stdout).includes(process.versions.node));

	const cacheDir = join(env.TMPDIR, "agy-statusline");
	const cacheFile = join(cacheDir, readdirSync(cacheDir).find((f) => f !== "cache-seen.json")!);
	const plantVersion = (at: number) => {
		const cache = JSON.parse(readFileSync(cacheFile, "utf8"));
		writeFileSync(cacheFile, JSON.stringify({ ...cache, runtime: { at, value: { ...cache.runtime.value, version: "0.0.1" } } }));
	};
	plantVersion(Date.now());
	assert.ok(strip(run(input, dir, env).stdout).includes("0.0.1"));
	plantVersion(0);
	assert.ok(strip(run(input, dir, env).stdout).includes(process.versions.node));
});

test("per-conversation cache-read gate persists across refreshes so mid-session 0% miss shows", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-sl-seen-"));
	const env = { TMPDIR: mkdtempSync(join(tmpdir(), "agy-sl-cache-")) };
	const base: StatusInput = {
		conversation_id: "conv-123",
		terminal_width: 140,
		workspace: { current_dir: dir },
		model: { id: "gemini-4-neon", display_name: "Gemini 4 Neon" },
		context_window: {
			context_window_size: 200_000,
			total_input_tokens: 10_000,
			total_output_tokens: 500,
			current_usage: { input_tokens: 10_000, output_tokens: 500, cache_read_input_tokens: 0 },
		},
	};
	// First turn (warm-up): hidden.
	assert.ok(!strip(run(JSON.stringify(base), dir, env).stdout).includes("0.0%"));
	// Second turn (cache hit): shown and recorded.
	const warm = { ...base, context_window: { ...base.context_window, current_usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 9000 } } };
	assert.ok(strip(run(JSON.stringify(warm), dir, env).stdout).includes("90.0%"));
	// Third turn (cache bust): now shows 0.0%.
	assert.ok(strip(run(JSON.stringify(base), dir, env).stdout).includes("0.0%"));
});

test("script exits 0 and prints the error on bad input so agy does not auto-disable", () => {
	const result = run("not json", tmpdir());
	assert.equal(result.status, 0);
	assert.match(result.stdout, /^ statusline error: /);
});

test("shortModelName simplifies display names and kebab-case model IDs", () => {
	assert.equal(shortModelName("Gemini 4 Neon (High)"), "Neon");
	assert.equal(shortModelName("gemini-4-neon-high"), "Neon");
	assert.equal(shortModelName("Gemini 4 Hydrogen (Medium)"), "Hydrogen");
	assert.equal(shortModelName("gemini-4-hydrogen"), "Hydrogen");
	assert.equal(shortModelName("Claude Sonnet 5.5 (Medium)"), "Sonnet 5.5");
	assert.equal(shortModelName("claude-sonnet-5-5-medium"), "Sonnet 5.5");
	assert.equal(shortModelName("Claude Opus 5.5 (High)"), "Opus 5.5");
	assert.equal(shortModelName("claude-opus-5-5@default"), "Opus 5.5");
	assert.equal(shortModelName("Gemini 3.8 Flash (High)"), "3.8 Flash");
	assert.equal(shortModelName("Hydrogen"), "Hydrogen");
});

test("renderLines formats Orchestrator mode with planner -> executor arrow", () => {
	const orchInput: StatusInput = {
		model: { id: "orchestrator-neon", display_name: "Orchestrator (Neon)", effort: "high" },
		cycle_mode: "auto",
	};
	const [, configured] = renderLines(
		orchInput,
		{ cwd: "/tmp", orchestrator: { planner: "Gemini 4 Neon (High)", executor: "Gemini 4 Hydrogen (Medium)" } },
		120,
	);
	assert.ok(strip(configured).includes("Orchestrator (Neon → Hydrogen)"), configured);

	const [, claudeExec] = renderLines(
		orchInput,
		{ cwd: "/tmp", orchestrator: { executor: "Claude Sonnet 5.5 (Medium)" } },
		120,
	);
	assert.ok(strip(claudeExec).includes("Orchestrator (Neon → Sonnet 5.5)"), claudeExec);

	const [, defaultExec] = renderLines(orchInput, { cwd: "/tmp", orchestrator: {} }, 120);
	assert.ok(strip(defaultExec).includes("Orchestrator (Neon → Hydrogen)"), defaultExec);

	const [, bareOrch] = renderLines(
		{ model: { id: "orchestrator", display_name: "Orchestrator" } },
		{ cwd: "/tmp", orchestrator: { planner: "Gemini 4 Carbon (High)", executor: "Gemini 4 Hydrogen (High)" } },
		120,
	);
	assert.ok(strip(bareOrch).includes("Orchestrator (Carbon → Hydrogen)"), bareOrch);

	const [, regular] = renderLines(
		{ model: { id: "gemini-4-neon", display_name: "Gemini 4 Neon" } },
		{ cwd: "/tmp", orchestrator: { planner: "Gemini 4 Neon (High)", executor: "Claude Sonnet 5.5 (Medium)" } },
		120,
	);
	assert.ok(strip(regular).includes("Gemini 4 Neon") && !strip(regular).includes("→"), regular);
});

test("script reads orchestrator executor from settings.json in Orchestrator mode", () => {
	const fakeHome = mkdtempSync(join(tmpdir(), "agy-sl-home-"));
	const settingsDir = join(fakeHome, ".gemini", "antigravity-cli");
	mkdirSync(settingsDir, { recursive: true });
	writeFileSync(
		join(settingsDir, "settings.json"),
		JSON.stringify({ orchestrator: { planner: "Gemini 4 Neon (High)", executor: "Claude Sonnet 5.5 (Medium)" } }),
	);
	const payload = JSON.stringify({
		terminal_width: 140,
		workspace: { current_dir: tmpdir() },
		model: { id: "orchestrator-neon", display_name: "Orchestrator (Neon)", effort: "high" },
	});
	const result = run(payload, tmpdir(), { HOME: fakeHome });
	assert.equal(result.status, 0, result.stderr);
	assert.ok(strip(result.stdout).includes("Orchestrator (Neon → Sonnet 5.5)"), result.stdout);
});
