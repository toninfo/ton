import { CliArgs } from "../../cli.ts";
import { parseTime } from "../../time.ts";
import { AssistantError } from "../service.ts";
import { HELP_HINT } from "./help.ts";

type Spec = Record<string, "flag" | "value" | "multi">;

export function parse(args: string[], spec: Spec): CliArgs {
	return new CliArgs(args, spec, `\n${HELP_HINT}`);
}

export function text(parsed: CliArgs, name: string): string | undefined {
	const value = parsed.values.get(name);
	return typeof value === "string" ? value : undefined;
}

export function parseNow(parsed: CliArgs): Date {
	const raw = text(parsed, "now");
	if (raw === undefined) return new Date();
	const date = parseTime(raw);
	if (!date) throw new AssistantError(`invalid --now "${raw}"`);
	return date;
}

export function parsePositiveInt(parsed: CliArgs, name: string, fallback: number): number {
	const raw = text(parsed, name);
	if (raw === undefined) return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value <= 0) throw new AssistantError(`--${name} must be a positive integer`);
	return value;
}

export function parseOffset(parsed: CliArgs): number {
	const raw = text(parsed, "offset");
	if (raw === undefined) return 0;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 0) throw new AssistantError("--offset must be a non-negative integer");
	return value;
}
