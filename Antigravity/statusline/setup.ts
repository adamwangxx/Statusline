#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const SETTINGS_DIR = join(homedir(), ".gemini", "antigravity-cli");
const SETTINGS_PATH = join(SETTINGS_DIR, "settings.json");
const BACKUP_PATH = join(SETTINGS_DIR, "agy-statusline.backup.json");
const STATUSLINE_PATH = join(import.meta.dirname, "statusline.ts");

function readJsonObject(path: string): Record<string, unknown> {
	if (!existsSync(path)) return {};
	const raw = readFileSync(path, "utf8").trim();
	if (!raw) return {};
	const parsed: unknown = JSON.parse(raw);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`Expected JSON object in ${path}`);
	}
	return parsed as Record<string, unknown>;
}

function writeJsonAtomic(path: string, data: Record<string, unknown>): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	renameSync(tmp, path);
}

function install(): void {
	const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
	if (major < 24) {
		throw new Error(`Node >= 24 is required (current: ${process.versions.node})`);
	}
	if (!existsSync(STATUSLINE_PATH)) {
		throw new Error(`Cannot find statusline.ts at ${STATUSLINE_PATH}`);
	}

	const settings = readJsonObject(SETTINGS_PATH);
	const prev = settings.statusLine as Record<string, unknown> | undefined;
	const isAlreadySelf =
		typeof prev?.command === "string" && prev.command.includes(STATUSLINE_PATH);

	if (prev && !isAlreadySelf && !existsSync(BACKUP_PATH)) {
		writeJsonAtomic(BACKUP_PATH, { statusLine: prev });
	}

	settings.statusLine = {
		type: "command",
		command: `${process.execPath} ${STATUSLINE_PATH}`,
		padding: 0,
		enabled: true,
		stack_with_default: false,
	};

	writeJsonAtomic(SETTINGS_PATH, settings);
	process.stdout.write(`Installed agy-statusline into ${SETTINGS_PATH}\n`);
	process.stdout.write(`Command: ${(settings.statusLine as Record<string, unknown>).command}\n`);
}

function uninstall(): void {
	const settings = readJsonObject(SETTINGS_PATH);
	if (existsSync(BACKUP_PATH)) {
		const backup = readJsonObject(BACKUP_PATH);
		if ("statusLine" in backup) {
			settings.statusLine = backup.statusLine;
		} else {
			delete settings.statusLine;
		}
		unlinkSync(BACKUP_PATH);
		process.stdout.write(`Restored previous statusLine from ${BACKUP_PATH}\n`);
	} else {
		delete settings.statusLine;
		process.stdout.write(`Removed statusLine from ${SETTINGS_PATH}\n`);
	}
	writeJsonAtomic(SETTINGS_PATH, settings);
}

if (import.meta.main) {
	const arg = process.argv[2] ?? "--install";
	if (arg === "--install") {
		install();
	} else if (arg === "--uninstall") {
		uninstall();
	} else if (arg === "-h" || arg === "--help") {
		process.stdout.write("Usage: node setup.ts [--install | --uninstall]\n");
	} else {
		process.stderr.write(`Unknown option: ${arg}\nUsage: node setup.ts [--install | --uninstall]\n`);
		process.exitCode = 1;
	}
}
