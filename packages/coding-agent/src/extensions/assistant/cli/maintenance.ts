import { APP_NAME } from "../../../config.ts";
import { runMaintenance } from "../maintenance.ts";
import type { AssistantService } from "../service.ts";
import { parse } from "./parse.ts";
import type { CommandOutput } from "./types.ts";

export function runMaintenanceCommand(rest: string[], service: AssistantService, out: CommandOutput): number {
	const parsed = parse(rest, { json: "flag", force: "flag", "large-days": "value" });
	const largeRaw = parsed.values.get("large-days");
	let largeDays: number | undefined;
	if (typeof largeRaw === "string") {
		const value = Number(largeRaw);
		if (!Number.isInteger(value) || value <= 0) {
			throw new Error("--large-days must be a positive integer");
		}
		largeDays = value;
	}
	const result = runMaintenance(service.store, new Date(), {
		force: parsed.values.has("force"),
		agentDir: service.agentDir,
		...(largeDays ? { momentLargeRetentionDays: largeDays } : {}),
	});
	const images = result.moment_images;
	const imageLine =
		images && images.orphan_removed + images.large_removed > 0
			? `图片清理：孤儿 ${images.orphan_removed} · 旧大图 ${images.large_removed} · ${Math.round(images.freed_bytes / 1024)} KB`
			: "";
	out({ schema: 1, ok: true, ...result }, () =>
		result.ran
			? [
					`存储维护完成${result.vacuumed ? "（已 VACUUM）" : ""}`,
					`空闲页 ${result.freePages}/${result.totalPages} · 页大小 ${result.pageSize}`,
					imageLine,
				]
					.filter(Boolean)
					.join("\n")
			: `跳过：${result.reason ?? "未到维护时间"}（${APP_NAME} assistant maintenance --force 可强制执行）`,
	);
	return 0;
}
