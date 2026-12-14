// Guards the Tauri IPC boundary: every literal `invoke("...")` in the desktop UI must exist in
// `generate_handler![...]`, and every `ton("...")` / `schedule("...")` subcommand must be allowed
// by the Rust allowlists. This catches a renamed command or a typo that only fails at runtime.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const rust = join(root, "packages", "desktop", "src-tauri", "src");
const ui = join(root, "packages", "desktop", "ui");

function walk(dir) {
	const files = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) {
			if (name === "node_modules") continue;
			files.push(...walk(path));
		} else if (name.endsWith(".js")) {
			files.push(path);
		}
	}
	return files;
}

function literals(text, pattern) {
	return [...text.matchAll(pattern)].map((match) => match[1]);
}

const main = readFileSync(join(rust, "main.rs"), "utf8");
const handlersBlock = main.match(/generate_handler!\[([\s\S]*?)\]/)?.[1] ?? "";
const handlers = new Set(literals(handlersBlock, /\bipc::([a-z0-9_]+)/g));
if (handlers.size === 0) throw new Error("no ipc commands found in generate_handler!");

const tonSource = readFileSync(join(rust, "ton.rs"), "utf8");
function allowlist(name) {
	const block = tonSource.match(new RegExp(`pub const ${name}: &\\[&str\\] = &\\[([\\s\\S]*?)\\];`))?.[1] ?? "";
	return new Set(literals(block, /"([a-z0-9_-]+)"/g));
}
const tonAllowed = allowlist("ALLOWED");
const scheduleAllowed = allowlist("SCHEDULE_ALLOWED");
if (tonAllowed.size === 0 || scheduleAllowed.size === 0) throw new Error("desktop allowlists are missing");

const invoked = new Set();
const tonCommands = new Set();
const scheduleCommands = new Set();
for (const file of walk(ui)) {
	const text = readFileSync(file, "utf8");
	for (const command of literals(text, /\binvoke\(\s*["']([a-z0-9_]+)["']/g)) invoked.add(command);
	for (const command of literals(text, /\bton\(\s*["']([a-z0-9_-]+)["']/g)) tonCommands.add(command);
	for (const command of literals(text, /\bschedule\(\s*["']([a-z0-9_-]+)["']/g)) scheduleCommands.add(command);
}

const errors = [];
for (const command of [...invoked].sort()) {
	if (!handlers.has(command)) errors.push(`invoke("${command}") is not in generate_handler!`);
}
for (const command of [...tonCommands].sort()) {
	if (command === "ton") continue;
	if (!tonAllowed.has(command)) errors.push(`ton("${command}") is not in ALLOWED`);
}
for (const command of [...scheduleCommands].sort()) {
	if (!scheduleAllowed.has(command)) errors.push(`schedule("${command}") is not in SCHEDULE_ALLOWED`);
}

if (errors.length > 0) {
	for (const error of errors) console.error(`desktop-ipc: ${error}`);
	process.exit(1);
}
console.log(
	`desktop-ipc: ${invoked.size} invoke commands, ${tonCommands.size} ton commands and ${scheduleCommands.size} schedule commands are registered`,
);
