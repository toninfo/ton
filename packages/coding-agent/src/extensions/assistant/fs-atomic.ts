/** Atomic config writes: temp file in the same directory, 0600, then rename. */

import { chmodSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function atomicWriteFile(path: string, content: string, mode = 0o600): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.tmp-${process.pid}`;
	writeFileSync(temp, content, { mode });
	try {
		chmodSync(temp, mode);
	} catch {
		// Windows ignores POSIX modes; the file contents still land atomically.
	}
	renameSync(temp, path);
}

/** Rename an oversized append-only log to `<path>.1` so reads and disk usage stay bounded. */
export function rotateFileIfLarge(path: string, maxBytes: number): void {
	try {
		const info = statSync(path);
		if (!info.isFile() || info.size < maxBytes) return;
		const archive = `${path}.1`;
		try {
			unlinkSync(archive);
		} catch {
			// No previous archive.
		}
		renameSync(path, archive);
		try {
			chmodSync(archive, 0o600);
		} catch {
			// Windows ignores POSIX modes.
		}
	} catch {
		// Missing or unreadable log.
	}
}
