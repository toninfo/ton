/**
 * Cleanup for the scoped CIFS/danger guard environment injected into external coding agents.
 *
 * Guard PATH shims (`ssh`/`grep`/`find`...), the `$SHELL` wrapper and `TON_DANGER_GUARD` only apply
 * to the agent's own shell commands. When a guarded agent starts a long-lived process (for example
 * a deploy script restarting the desktop, which then starts the collector daemon), inheriting the
 * shims breaks tools that spawn ssh (mirror rsync) and leaks the danger guard into unrelated work.
 * Strip them at process boundaries; each agent invocation adds them back explicitly.
 */

import { delimiter } from "node:path";

/** One-shot marker for a ton process that should run with the danger guard enabled. */
export const DANGER_GUARD_ONCE_ENV = "TON_DANGER_GUARD_ONCE";

const GUARD_ENV_KEYS = [
	"TON_DANGER_GUARD",
	"TON_DANGER_GUARD_ONCE",
	"SHUI_REAL_SHELL",
	"TON_GUARD_BIN",
	"TON_GUARD_SHELL",
] as const;

function normalizeEntry(value: string): string {
	return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function isGuardBinDir(dir: string, markers: readonly string[]): boolean {
	const normalized = normalizeEntry(dir);
	if (!normalized) return false;
	if (markers.some((marker) => normalizeEntry(marker) === normalized)) return true;
	return normalized.endsWith("/assistant/guards/bin");
}

function isGuardShell(shell: string, markers: readonly string[]): boolean {
	const normalized = normalizeEntry(shell);
	if (!normalized) return false;
	if (markers.some((marker) => normalizeEntry(marker) === normalized)) return true;
	return normalized.endsWith("/assistant/guards/shell/bash");
}

function pathKeyOf(env: NodeJS.ProcessEnv): string {
	return Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
}

/** Return a copy of `env` with guard PATH shims, shell wrapper and danger marker removed. */
export function stripGuardEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const next: NodeJS.ProcessEnv = { ...env };
	const binMarkers = [env.TON_GUARD_BIN ?? ""].filter(Boolean);
	const shellMarkers = [env.TON_GUARD_SHELL ?? ""].filter(Boolean);
	const pathKey = pathKeyOf(env);
	const pathValue = env[pathKey];
	if (typeof pathValue === "string" && pathValue.length > 0) {
		const kept = pathValue.split(delimiter).filter((entry) => !isGuardBinDir(entry, binMarkers));
		if (kept.length === 0) {
			kept.push(
				process.platform === "win32"
					? `${env.SystemRoot?.trim() || "C:\\Windows"}\\System32`
					: "/usr/local/bin:/usr/bin:/bin".split(":").join(delimiter),
			);
		}
		next[pathKey] = kept.join(delimiter);
	}
	const shell = env.SHELL;
	if (typeof shell === "string" && isGuardShell(shell, shellMarkers)) {
		const real = env.SHUI_REAL_SHELL?.trim();
		if (real && !isGuardShell(real, shellMarkers)) next.SHELL = real;
		else next.SHELL = process.platform === "win32" ? env.ComSpec?.trim() || "cmd.exe" : "/bin/bash";
	}
	for (const key of GUARD_ENV_KEYS) delete next[key];
	return next;
}

/** Strip guard env in place on `process.env`; returns true when anything changed. */
export function sanitizeGuardProcessEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	const clean = stripGuardEnv(env);
	let changed = false;
	for (const key of Object.keys(env)) {
		const next = clean[key];
		if (next === undefined) {
			delete env[key];
			changed = true;
		} else if (next !== env[key]) {
			env[key] = next;
			changed = true;
		}
	}
	for (const [key, value] of Object.entries(clean)) {
		if (env[key] === undefined && value !== undefined) {
			env[key] = value;
			changed = true;
		}
	}
	return changed;
}

/**
 * Clean env for a ton CLI process. Returns true when this run was explicitly marked with
 * `TON_DANGER_GUARD_ONCE=1` (a delegated ton work agent), so the caller can enable the danger
 * guard in-process without leaving marker env for child processes.
 */
export function sanitizeTonProcessEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	const dangerGuard = env[DANGER_GUARD_ONCE_ENV] === "1";
	sanitizeGuardProcessEnv(env);
	return dangerGuard;
}
