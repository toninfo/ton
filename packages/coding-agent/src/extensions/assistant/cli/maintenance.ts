import { APP_NAME } from "../../../config.ts";
import { runMaintenance } from "../maintenance.ts";
import type { AssistantService } from "../service.ts";
import { parse } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

export function runMaintenanceCommand(rest: string[], service: AssistantService, out: CommandOutput): number {
	const parsed = parse(rest, { json: "flag", force: "flag" });
	const result = runMaintenance(service.store, new Date(), {
		force: parsed.values.has("force"),
	});
	out({ schema: 1, ok: true, ...result }, () =>
		result.ran
			? [
					`存储维护完成${result.vacuumed ? "（已 VACUUM）" : ""}`,
					`空闲页 ${result.freePages}/${result.totalPages} · 页大小 ${result.pageSize}`,
				].join("\n")
			: `跳过：${result.reason ?? "未到维护时间"}（${APP_NAME} assistant maintenance --force 可强制执行）`,
	);
	return 0;
}
