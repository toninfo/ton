/** `ton assistant chat`: direct conversation with Shui and background task execution. */

import { homedir } from "node:os";
import { chatHistory, clearChat, runChatTask, sendChatMessage } from "../chat.ts";
import type { AssistantService } from "../service.ts";
import { parse, parseNow, parsePositiveInt, text } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

export async function runChatCommand(rest: string[], service: AssistantService, out: CommandOutput): Promise<number> {
	const parsed = parse(rest, {
		json: "flag",
		limit: "value",
		id: "value",
		text: "value",
		now: "value",
	});
	const [action = "history"] = parsed.positionals;
	const name = service.settings.assistantName || "Shui";
	if (action === "history") {
		const limit = parsePositiveInt(parsed, "limit", 100);
		const history = chatHistory(service.agentDir, { limit, now: parseNow(parsed) });
		out(history, () =>
			history.messages.length === 0
				? "还没有对话"
				: history.messages
						.slice(-20)
						.map((message) => `${message.author === "user" ? "对方" : name}：${message.text}`)
						.join("\n"),
		);
		return 0;
	}
	if (action === "send") {
		const message = text(parsed, "text")?.trim();
		if (!message) throw new Error("--text 不能为空");
		const result = await sendChatMessage({
			agentDir: service.agentDir,
			cwd: homedir(),
			text: message,
			now: parseNow(parsed),
			triageModel: service.settings.triageModel,
		});
		out(
			{ schema: 1, ...result },
			() => `${name}：${result.reply.text}${result.task ? `\n[后台任务 ${result.task.executor} 已开始]` : ""}`,
		);
		return 0;
	}
	if (action === "clear") {
		const result = clearChat(service.agentDir);
		out({ schema: 1, ...result }, () => "已清空对话");
		return 0;
	}
	if (action === "run-task") {
		const id = text(parsed, "id")?.trim();
		if (!id) throw new Error("--id 不能为空");
		const result = await runChatTask({
			agentDir: service.agentDir,
			id,
			...(parsed.has("now") ? { now: parseNow(parsed) } : {}),
		});
		out({ schema: 1, ...result }, () => result.text);
		return result.ok ? 0 : 1;
	}
	throw new Error(`unknown chat action "${action}"`);
}
