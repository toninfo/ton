/** 本地时区的 YYYY-MM-DD，与归档索引里的 `day` 保持同一口径。 */
export function dayString(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** `maxAgeDays` 天前的本地日期；0 表示不限制。 */
export function cutoffDay(maxAgeDays: number, now: Date): string {
	if (maxAgeDays <= 0) return "";
	return dayString(new Date(now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000));
}
