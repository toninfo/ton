/**
 * 记忆与任务扩展：注册 memory_* / task_* agent 工具。
 * 读写真源在用户磁盘（或配置的 GitHub 仓库），索引型记忆搜索由 MCP server/kb 提供。
 */

import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { createMemoryToolDefinitions } from "./tools.ts";

export interface MemoryExtensionOptions {
	/** 预留：测试可注入 agentDir；工具内部目前使用 getAgentDir()。 */
	agentDir?: string;
}

export function createMemoryExtension(_options: MemoryExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		for (const tool of createMemoryToolDefinitions()) {
			pi.registerTool(tool);
		}
	};
}

export default createMemoryExtension();
