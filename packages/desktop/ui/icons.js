// Shared inline icon set. No DOM side effects at module load; only icon() touches the document.

export const SVG_NS = "http://www.w3.org/2000/svg";
const ICONS = {
	code: [
		["path", { d: "M9 7.5 4 12l5 4.5" }],
		["path", { d: "M15 7.5 20 12l-5 4.5" }],
	],
	draft: [
		["path", { d: "M4.5 6.5h15v11h-15z" }],
		["path", { d: "M5.2 7.3 12 12.6l6.8-5.3" }],
	],
	check: [
		["path", { d: "M12 3.2a8.8 8.8 0 1 0 0 17.6 8.8 8.8 0 0 0 0-17.6z" }],
		["path", { d: "M8.3 12.3l2.6 2.6 4.8-5.3" }],
	],
	checks: [
		["path", { d: "m3 12.5 4 4 7.5-8" }],
		["path", { d: "m10.5 12.5 4 4 7.5-8" }],
	],
	clock: [
		["path", { d: "M12 3.2a8.8 8.8 0 1 0 0 17.6 8.8 8.8 0 0 0 0-17.6z" }],
		["path", { d: "M12 7.4V12l3 1.9" }],
	],
	warn: [
		["path", { d: "M12 4.3 20.6 19.7H3.4z" }],
		["path", { d: "M12 9.8v4.2" }],
		["path", { d: "M12 16.9v.1" }],
	],
	fail: [
		["path", { d: "M12 3.2a8.8 8.8 0 1 0 0 17.6 8.8 8.8 0 0 0 0-17.6z" }],
		["path", { d: "m9.3 9.3 5.4 5.4" }],
		["path", { d: "m14.7 9.3-5.4 5.4" }],
	],
	bolt: [["path", { d: "M13.2 2.6 5.1 13.4h5L11 21.4l8.1-10.8h-5z" }]],
	shield: [
		["path", { d: "M12 3l7 3v5c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" }],
		["path", { d: "M9 11.5l2 2 4-4.5" }],
	],
	copy: [
		["rect", { x: 9, y: 9, width: 10, height: 10, rx: 2.2 }],
		["path", { d: "M15 5.6H6.6A1.6 1.6 0 0 0 5 7.2v8.4" }],
	],
	chevron: [["path", { d: "m9.5 6.8 5.2 5.2-5.2 5.2" }]],
	sparkles: [
		["path", { d: "M10.8 4.6 12.4 9l4.4 1.6-4.4 1.6-1.6 4.4-1.6-4.4L4.8 10.6 9.2 9z" }],
		["path", { d: "M17.6 15l.8 2.1 2.1.8-2.1.8-.8 2.1-.8-2.1-2.1-.8 2.1-.8z" }],
	],
	message: [
		["path", { d: "M12 4.2c4.2 0 7.6 2.8 7.6 6.3s-3.4 6.3-7.6 6.3c-.9 0-1.7-.1-2.5-.3l-3.6 1.7.9-3.1C4.9 13.9 4.4 12.3 4.4 10.5c0-3.5 3.4-6.3 7.6-6.3z" }],
	],
	heart: [
		["path", { d: "M12 20.3 4.7 13.2a4.7 4.7 0 0 1 6.6-6.7l.7.7.7-.7a4.7 4.7 0 0 1 6.6 6.7z" }],
	],
	reply: [
		["path", { d: "M9 7 4 12l5 5" }],
		["path", { d: "M4 12h9a6 6 0 0 1 6 6" }],
	],
	send: [
		["path", { d: "M20.5 3.5 3.5 10.7l7 3 3 7z" }],
		["path", { d: "m10.5 13.7 5.6-5.6" }],
	],
	"arrow-up": [
		["path", { d: "M12 19V5" }],
		["path", { d: "m6 11 6-6 6 6" }],
	],
	bug: [
		["path", { d: "M12 7.6a4 4 0 0 1 4 4v1.6a4 4 0 0 1-8 0v-1.6a4 4 0 0 1 4-4z" }],
		["path", { d: "M9.4 6.4 7.8 4.7M14.6 6.4l1.6-1.7" }],
		["path", { d: "M4.4 10.9h2M17.6 10.9h2M4.8 15.5h1.9M17.3 15.5h1.9M6.2 19.1h1.6M16.2 19.1h1.6" }],
	],
	book: [
		[
			"path",
			{
				d: "M5 5.6c1.7-.9 3.5-1.2 5.2-.9.9.1 1.5.5 1.8.9.3-.4.9-.8 1.8-.9 1.7-.3 3.5 0 5.2.9v12.9c-1.7-.9-3.5-1.2-5.2-.9-.9.1-1.5.5-1.8.9-.3-.4-.9-.8-1.8-.9-1.7-.3-3.5 0-5.2.9z",
			},
		],
		["path", { d: "M12 5.6v12.8" }],
	],
	note: [
		["path", { d: "M6.4 4.4h11.2a1.4 1.4 0 0 1 1.4 1.4v12.4a1.4 1.4 0 0 1-1.4 1.4H6.4A1.4 1.4 0 0 1 5 18.2V5.8a1.4 1.4 0 0 1 1.4-1.4z" }],
		["path", { d: "M8.6 9.2h6.8M8.6 12.6h6.8M8.6 16h4.2" }],
	],
	inbox: [
		["rect", { x: 4.6, y: 4.6, width: 14.8, height: 14.8, rx: 2.4 }],
		["path", { d: "M4.9 12.7h3.5l1.6 2.2h4l1.6-2.2h3.5" }],
	],
	grid: [
		["rect", { x: 4.5, y: 4.5, width: 6, height: 6, rx: 1.6 }],
		["rect", { x: 13.5, y: 4.5, width: 6, height: 6, rx: 1.6 }],
		["rect", { x: 4.5, y: 13.5, width: 6, height: 6, rx: 1.6 }],
		["rect", { x: 13.5, y: 13.5, width: 6, height: 6, rx: 1.6 }],
	],
	list: [
		["path", { d: "M8.6 6.4h10.8M8.6 12h10.8M8.6 17.6h10.8" }],
		["path", { d: "M4.6 6.4h.1M4.6 12h.1M4.6 17.6h.1" }],
	],
	moon: [["path", { d: "M19.4 13.6A7.8 7.8 0 0 1 10.4 4.6a7.8 7.8 0 1 0 9 9z" }]],
	pulse: [["path", { d: "M3.6 12.2h3.6l2.4-5.8 4 11.2 2.4-5.4h4.4" }]],
	chart: [["path", { d: "M5 19.4v-6.2M10.3 19.4V6.6M15.6 19.4v-4M20.9 19.4V9" }]],
	plus: [["path", { d: "M12 5v14M5 12h14" }]],
	paperclip: [
		[
			"path",
			{
				d: "M20.2 11.6 12 19.8a5.2 5.2 0 0 1-7.4-7.4l8.5-8.5a3.5 3.5 0 0 1 5 5l-8.4 8.4a1.8 1.8 0 0 1-2.6-2.6l7.4-7.4",
			},
		],
	],
	sliders: [
		["path", { d: "M4.6 7.4h5.2M13.8 7.4h5.6" }],
		["circle", { cx: 11.8, cy: 7.4, r: 2 }],
		["path", { d: "M4.6 16.6h5.2M13.8 16.6h5.6" }],
		["circle", { cx: 11.8, cy: 16.6, r: 2 }],
	],
	play: [["path", { d: "M8.6 5.8v12.4l9.6-6.2z" }]],
	stop: [["rect", { x: 7, y: 7, width: 10, height: 10, rx: 2.2 }]],
	language: [
		["path", { d: "m5 8 6 6" }],
		["path", { d: "m4 14 6-6 2-3" }],
		["path", { d: "M2 5h12" }],
		["path", { d: "M7 2h1" }],
		["path", { d: "m22 22-5-10-5 10" }],
		["path", { d: "M14 18h6" }],
	],
	refresh: [
		["path", { d: "M20 12a8 8 0 1 1-2.4-5.7" }],
		["path", { d: "M20 4.5V10h-5.5" }],
	],
	save: [
		["path", { d: "M5 4.5h11l3 3V19.5H5z" }],
		["path", { d: "M8.5 4.5v5h7v-5" }],
		["path", { d: "M8 19.5v-6h8v6" }],
	],
	trash: [
		["path", { d: "M4 7h16" }],
		["path", { d: "M9 7V5h6v2" }],
		["path", { d: "M7 7l1 13h8l1-13" }],
	],
	pencil: [
		["path", { d: "M4 20l4.5-1L19 8.5 15.5 5 5 15.5z" }],
		["path", { d: "M13.5 7 17 10.5" }],
	],
	power: [
		["path", { d: "M12 3v9" }],
		["path", { d: "M6.3 6.4a8 8 0 1 0 11.4 0" }],
	],
	undo: [
		["path", { d: "M9 6 4 11l5 5" }],
		["path", { d: "M4 11h9a6 6 0 0 1 0 12" }],
	],
	x: [
		["path", { d: "M6 6l12 12" }],
		["path", { d: "M18 6 6 18" }],
	],
	search: [
		["circle", { cx: 10.8, cy: 10.8, r: 6.3 }],
		["path", { d: "m15.5 15.5 4.2 4.2" }],
	],
};

/** Any source's card glyph: ton's own system items, the native knowledge base, then the stream. */
export const STREAM_ICON = {
	system: "bolt",
	wechat: "message",
	tasks: "note",
	mail: "draft",
	email: "draft",
	bug: "bug",
	task: "note",
	todo: "check",
	notes: "book",
};

export function sourceIcon(item) {
	if (item.server === "ton") return "bolt";
	if (item.server === "ton-kb") return "book";
	return STREAM_ICON[item.stream] ?? "inbox";
}

/** Inline monoline icon (Apple SF Symbols style); no external assets, no build step. */
export function icon(name, size = 16) {
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", size);
	svg.setAttribute("height", size);
	svg.setAttribute("fill", "none");
	svg.setAttribute("stroke", "currentColor");
	svg.setAttribute("stroke-width", "1.7");
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("stroke-linejoin", "round");
	svg.setAttribute("aria-hidden", "true");
	svg.classList.add("icon");
	for (const [tag, attributes] of ICONS[name] ?? []) {
		const node = document.createElementNS(SVG_NS, tag);
		for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
		svg.append(node);
	}
	return svg;
}

