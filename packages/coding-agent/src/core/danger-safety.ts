/** Hard guard for extremely dangerous commands that still need explicit user approval in Full Auto. */

let runtimeDangerGuardEnabled = false;

/** Enable the catastrophic-command guard for this process without relying on inherited env. */
export function setDangerGuardEnabled(enabled: boolean): void {
	runtimeDangerGuardEnabled = enabled;
}

/** Whether catastrophic commands should be blocked in this process. */
export function isDangerGuardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return runtimeDangerGuardEnabled || env.TON_DANGER_GUARD === "1";
}

function rmIsRecursiveForce(command: string): boolean {
	const re = /\brm\s+([^\n;&|]+)/g;
	for (let match = re.exec(command); match; match = re.exec(command)) {
		const args = (match[1] ?? "").trim().split(/\s+/).filter(Boolean);
		if (args.length === 0) continue;
		let recursive = false;
		let force = false;
		for (const arg of args) {
			if (arg === "--recursive") recursive = true;
			else if (arg === "--force") force = true;
			else if (arg.startsWith("--")) continue;
			else if (arg.startsWith("-") && arg.length > 1) {
				if (arg.includes("r") || arg.includes("R")) recursive = true;
				if (arg.includes("f")) force = true;
			}
		}
		if (recursive && force) return true;
		if (recursive) {
			for (const arg of args) {
				if (
					/^(?:\/|\/\*|~|~\/|\$HOME|\$\{HOME\}|\/etc|\/usr|\/var|\/home|\/root|\/boot|\/dev|\/bin|\/sbin|\/lib)(?:\/.*)?$/.test(
						arg,
					)
				) {
					return true;
				}
			}
		}
	}
	return false;
}

/** Return a human reason when a command is catastrophic enough to always need confirmation. */
export function checkCriticalDangerCommand(command: string): string | undefined {
	const text = String(command ?? "");
	if (!text.trim()) return undefined;
	if (rmIsRecursiveForce(text)) return "极其危险的操作：rm -rf / 递归强制删除";
	if (/\bmkfs(?:\.[A-Za-z0-9]+)?\b|\bwipefs\b|\bshred\b|\bfdisk\b|\bparted\b/i.test(text)) {
		return "极其危险的操作：磁盘格式化/分区/擦除";
	}
	if (/\bdd\b[^\n;&|]*\bof=\/dev\/|\bcat\s+\/dev\/(?:zero|urandom)\s*>\s*\/dev\//i.test(text)) {
		return "极其危险的操作：直接写设备";
	}
	if (/(?:^|[;&|(\n]\s*)(?:sudo\s+)?(?:shutdown|reboot|poweroff|halt)\b|\b(?:init|telinit)\s+[06]\b/i.test(text)) {
		return "极其危险的操作：关机或重启系统";
	}
	if (/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/i.test(text)) return "极其危险的操作：fork bomb";
	if (/\bkill\s+-9\s+-1\b|\bkillall5\b/i.test(text)) return "极其危险的操作：杀死所有进程";
	if (/\bch(?:mod|own)\s+[^\n;&|]*-[A-Za-z]*R[A-Za-z]*[^\n;&|]*\s\/(?:\s|$|;|\*)/i.test(text)) {
		return "极其危险的操作：递归修改根目录权限/属主";
	}
	if (/\bgit\s+push\b[^\n;&|]*(?:--force(?:-with-lease)?(?:\s|$)|(?:^|\s)-f(?:\s|$))/i.test(text)) {
		return "高危操作：git push --force";
	}
	if (/\bdrop\s+(?:database|schema)\b|\btruncate\s+table\b/i.test(text)) {
		return "极其危险的操作：删除或清空数据库对象";
	}
	if (/\bfind\s+\/(?:\s|\*)[^\n;&|]*-delete\b/i.test(text)) return "极其危险的操作：从根目录递归删除文件";
	return undefined;
}
