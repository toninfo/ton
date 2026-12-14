/** What ton can do for an item without a click. `none` means only report it. */

import { isDraftCandidate } from "../draft.ts";
import { MEMORY_SERVER } from "../sources/memory.ts";
import type { ItemRow } from "../types.ts";
import { isRecord } from "../util.ts";
import { parsePayload } from "../view.ts";

export function autoKindOf(item: ItemRow): "agent" | "draft" | "none" {
	const payload = parsePayload(item);
	// Triage can persist `draft` for an item that has neither a conversation nor an email.
	// Attempting it can only fail, so treat it as a plain card instead of spending a draft.
	if (item.auto_kind === "draft" && !isDraftCandidate(payload)) return "none";
	if (item.auto_kind === "agent" || item.auto_kind === "draft") return item.auto_kind;
	// A task explicitly tagged `auto-publish` is an instruction to act, not an advisory card.
	if (item.server === MEMORY_SERVER && payload.allow_publish === true) return "agent";
	// Zentao (including R&D stories) is delegated to the coding agent; it decides what it can do.
	if (payload.origin === "zentao" || payload.origin === "github-actions") return "agent";
	const doc = isRecord(payload.doc) ? payload.doc : undefined;
	const mailWorthAnswering =
		doc !== undefined && doc.automated !== true && (item.urgency === "P0" || item.urgency === "P1");
	if (item.suggested === "draft_reply" && (isRecord(payload.reply) || mailWorthAnswering)) return "draft";
	return "none";
}
