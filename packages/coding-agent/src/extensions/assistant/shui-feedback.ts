/** Detect user corrections and schedule a detached feedback micro-review. */

import { spawn } from "node:child_process";
import { tonCommand } from "../../utils/ton-command.ts";

const FEEDBACK_RE =
	/啥好了|什么好了|不合理|不对(?:啊|吧|呀|。|！|!|$)|别老|不要这样|怎么又|又错|没收到|不是这样|重新(?:查|看|做)|你(?:弄|搞)错|确认啊|^\s*[?？]+\s*$|为什么.*(?:没|不)/;

export function detectUserFeedback(text: string): boolean {
	return FEEDBACK_RE.test(text.trim());
}

/** Spawn a detached feedback micro-review so chat replies are never delayed. */
export function spawnDetachedMicroReview(agentDir: string, feedback: string, reply = ""): void {
	if (process.env.VITEST) return;
	const text = feedback.trim().slice(0, 1000);
	if (!text) return;
	const [command, ...prefix] = tonCommand();
	const child = spawn(
		command,
		[
			...prefix,
			"assistant",
			"self",
			"micro-review",
			"--text",
			text,
			...(reply.trim() ? ["--reply", reply.trim().slice(0, 1000)] : []),
		],
		{
			cwd: agentDir,
			stdio: "ignore",
			detached: process.platform !== "win32",
			windowsHide: true,
			env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
		},
	);
	child.on("error", () => {});
	child.unref();
}
