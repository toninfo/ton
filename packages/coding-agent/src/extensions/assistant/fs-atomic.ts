/** Atomic config writes: temp file in the same directory, 0600, then rename. */

import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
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
