// Bubble page: renders a batch of cards, runs the buttons through `ton assistant ack/act`, and
// closes itself after one minute without a response (hover/move/click/key/focus/input). Closing
// does not touch the notification mark: the item stays in the inbox and keeps its reminder cooldown,
// instead of being re-notified on every poll.

import {
	assistantAvatarSrc,
	copyText,
	el,
	errorText,
	invoke,
	listen,
	refreshGeneratedPortrait,
	relativeTime,
	ton,
} from "./common.js";
import { initI18n } from "./i18n.js";

const TOAST_MS = 3000;
const CLOSE_MS = 180;
/** How often an open bubble rechecks the items it is showing. */
const STATE_POLL_MS = 5000;
/** The breathing bubble: a small body in the sheet's own body strip, carrying the same tail.
 * Mirrors `MINI_SPAN`/`MINI_DEPTH`/`MINI_RADIUS` in position.rs. */
const MINI_SPAN = 80;
/** The deepest the body gets; it pulses 16 px shallower, so the window's cut always covers it. */
const MINI_DEPTH = 72;
const MINI_RADIUS = 12;
/** One breath in ms, the clock the CSS keyframes on the light inside the body run on too. */
const BREATH_MS = 2800;
/** Mini body → sheet, in ms. */
const GROW_MS = 460;

const cardsEl = document.getElementById("cards");
const cardsNavEl = document.getElementById("cards-nav");
const cardsPrevEl = document.getElementById("cards-prev");
const cardsNextEl = document.getElementById("cards-next");
const cardsNavLabelEl = document.getElementById("cards-nav-label");
initI18n();
const bubbleEl = document.getElementById("bubble");
const miniEl = document.getElementById("mini");
const toastEl = document.getElementById("toast");
const silhouetteEl = document.getElementById("silhouette");
const edgeEl = document.getElementById("edge");

// Instant bubble tooltips: convert button title attributes into data-tip and show a panel-like
// tooltip inside the sheet instead of waiting for a native browser tooltip.
const tipEl = document.createElement("div");
tipEl.className = "bubble-tooltip";
tipEl.hidden = true;
document.body.append(tipEl);

function adoptTip(node) {
	if (!(node instanceof HTMLElement) || node.tagName !== "BUTTON") return;
	const title = node.getAttribute("title");
	if (!title) return;
	node.dataset.tip = title;
	node.removeAttribute("title");
}

function adoptTips(root) {
	if (root instanceof HTMLElement) adoptTip(root);
	if (root?.querySelectorAll) {
		for (const button of root.querySelectorAll("button[title]")) adoptTip(button);
	}
}

function positionTip(target) {
	const text = target.getAttribute("data-tip");
	if (!text) return;
	tipEl.textContent = text;
	tipEl.hidden = false;
	const rect = target.getBoundingClientRect();
	const width = tipEl.offsetWidth || 80;
	const height = tipEl.offsetHeight || 24;
	const margin = 4;
	const gap = 8;
	const viewportW = window.innerWidth || 360;
	const viewportH = window.innerHeight || 240;
	let left = rect.left + rect.width / 2 - width / 2;
	left = Math.max(margin, Math.min(left, viewportW - width - margin));
	const above = rect.top;
	const below = viewportH - rect.bottom;
	let top;
	if (above >= height + gap || above >= below) top = rect.top - height - gap;
	else top = rect.bottom + gap;
	top = Math.max(margin, Math.min(top, viewportH - height - margin));
	tipEl.style.left = `${Math.round(left)}px`;
	tipEl.style.top = `${Math.round(top)}px`;
	tipEl.dataset.side = top < rect.top ? "top" : "bottom";
}

function hideTip() {
	tipEl.hidden = true;
}

document.addEventListener("pointerover", (event) => {
	const target = event.target?.closest?.("[data-tip]");
	if (target) positionTip(target);
});
document.addEventListener("pointerout", (event) => {
	const target = event.target?.closest?.("[data-tip]");
	if (!target) return;
	if (event.relatedTarget instanceof Node && target.contains(event.relatedTarget)) return;
	hideTip();
});
document.addEventListener("focusin", (event) => {
	const target = event.target?.closest?.("[data-tip]");
	if (target) positionTip(target);
});
document.addEventListener("focusout", (event) => {
	const target = event.target?.closest?.("[data-tip]");
	if (!target) return;
	if (event.relatedTarget instanceof Node && target.contains(event.relatedTarget)) return;
	hideTip();
});
document.addEventListener("pointerdown", hideTip, true);
document.addEventListener("click", hideTip, true);
window.addEventListener("scroll", hideTip, true);
window.addEventListener("resize", hideTip);
window.addEventListener("blur", hideTip);
const tipObserver = new MutationObserver((mutations) => {
	for (const mutation of mutations) {
		if (mutation.type === "attributes" && mutation.attributeName === "title") adoptTip(mutation.target);
		else if (mutation.type === "childList") {
			for (const node of mutation.addedNodes) adoptTips(node);
		}
	}
});
tipObserver.observe(document.body, {
	subtree: true,
	childList: true,
	attributes: true,
	attributeFilter: ["title"],
});
adoptTips(document.body);

// The bubble outline: a rounded body with a small curved tail on the side that faces the screen
// edge. The X11 window is cut to the same outline (position.rs / platform.rs), so these constants
// and the curve must match the Rust side, which also means every pixel inside the cut is painted:
// an unpainted pixel in a shaped window shows the compositor's black.
const TAIL = 30;
const TAIL_WIDTH = 54;
const RADIUS = 30;
/** Radius of the tail's round tip: the tail ends in a cap, not a point. */
const TAIL_CAP = 9;
/** How far the flanks run inwards along the body edge before they lift, so the base has no kink. */
const TAIL_FLARE = 10;
/** Vertical reach of the flank's second control point above the cap start. */
const TAIL_SHOULDER = 12;

/**
 * `d` for one bubble outline, `inset` px inside the window. `body` is the sheet's body
 * (`center` and `span` along the side facing the screen edge, `depth` away from it, corner
 * `radius`) and `tail` the tail's centre on that same axis; the tail always spans the fixed `TAIL`
 * strip from the body out to the screen edge. Generated in "tail on top" coordinates and then
 * mirrored onto the real edge, so there is one geometry to keep in sync with Rust.
 *
 * The mini bubble and the sheet are this same function with different numbers, which is what lets
 * the page morph one into the other while the tail, drawn from the same `tail`, never moves.
 */
function silhouette(edge, width, height, tail, body, inset) {
	const vertical = edge === "top" || edge === "bottom";
	const span = vertical ? width : height;
	const depth = vertical ? height : width;
	const radius = Math.max(Math.min(body.radius, body.span / 2, body.depth / 2) - inset, 3);
	const halfBase = Math.max(TAIL_WIDTH / 2 - inset, 2);
	const cap = Math.max(TAIL_CAP - inset, 2);
	const center = Math.min(Math.max(tail, TAIL_WIDTH / 2), span - TAIL_WIDTH / 2);
	const left = body.center - body.span / 2 + inset;
	const right = body.center + body.span / 2 - inset;
	const start = left + radius;
	const end = right - radius;
	const far = TAIL + body.depth - inset;
	const map =
		edge === "top"
			? (x, y) => [x, y]
			: edge === "bottom"
				? (x, y) => [x, depth - y]
				: edge === "left"
					? (x, y) => [y, x]
					: (x, y) => [depth - y, x];
	const points = [];
	const push = (x, y) => {
		const [px, py] = map(x, y);
		points.push(`${Math.round(px * 10) / 10} ${Math.round(py * 10) / 10}`);
	};
	const arc = (cx, cy, from, to) => {
		for (let i = 1; i <= 6; i += 1) {
			const angle = ((from + ((to - from) * i) / 6) * Math.PI) / 180;
			push(cx + radius * Math.cos(angle), cy + radius * Math.sin(angle));
		}
	};
	const cubic = (ax, ay, bx, by, cx, cy, dx, dy) => {
		for (let i = 1; i <= 12; i += 1) {
			const t = i / 12;
			const u = 1 - t;
			push(
				u * u * u * ax + 3 * u * u * t * bx + 3 * u * t * t * cx + t * t * t * dx,
				u * u * u * ay + 3 * u * u * t * by + 3 * u * t * t * cy + t * t * t * dy,
			);
		}
	};
	push(start, TAIL);
	push(center - halfBase, TAIL);
	// The tail: both flanks leave the body edge with a horizontal tangent, flare inwards and rise
	// into a round cap at the tip, so neither the base nor the tip shows a corner. The XShape cutter
	// in platform.rs inverts the same cubic (half-width per row), so keep the two in sync.
	cubic(
		center - halfBase,
		TAIL,
		center - halfBase + TAIL_FLARE,
		TAIL,
		center - cap,
		TAIL_CAP + TAIL_SHOULDER,
		center - cap,
		TAIL_CAP,
	);
	for (let i = 1; i <= 8; i += 1) {
		const angle = ((180 + (180 * i) / 8) * Math.PI) / 180;
		push(center + cap * Math.cos(angle), TAIL_CAP + cap * Math.sin(angle));
	}
	cubic(
		center + cap,
		TAIL_CAP,
		center + cap,
		TAIL_CAP + TAIL_SHOULDER,
		center + halfBase - TAIL_FLARE,
		TAIL,
		center + halfBase,
		TAIL,
	);
	push(end, TAIL);
	arc(end, TAIL + radius, 270, 360);
	push(right, far - radius);
	arc(end, far - radius, 0, 90);
	push(start, far);
	arc(start, far - radius, 90, 180);
	push(left, TAIL + radius);
	arc(start, TAIL + radius, 180, 270);
	return `M${points[0]}L${points.slice(1).join("L")}Z`;
}

/** Wrap state → the tail position on the screen-edge side, 0..1. */
let placement = { mode: "edge", edge: "bottom", at: 0.5 };

/** One-minute display lease; every user response resets it. */
let deadlineAt = 0;
let expiring = false;

/**
 * What the page paints inside the sheet's rectangle: `idle` (nothing), `breath` (the mini bubble
 * around the tail), `grow` (the mini bubble widening into the sheet) or `shown` (the sheet). The
 * shell drives `breath` and `shown`; `grow` is this page's own hand-off between them.
 */
let phase = "idle";
/** False until the shell or `bubble_state` supplies the real edge/tail. */
let placementKnown = false;
/** Both pulses are drawn from their own start time; the CSS light runs on the same clock. */
let breathStarted = 0;
let growStarted = 0;
/** Depth the body had on the last breath frame, so the morph starts exactly where it left off. */
let growFromDepth = MINI_DEPTH;
/** Free mode: the centred mini body's size when the morph began. */
let growFromFree = null;
/** Where the mini bubble sits inside the window, CSS px; the drag hit test uses it. */
let miniAt = { x: 0, y: 0 };
let outlineFrame = 0;

function setPhase(next) {
	if (next === phase) return;
	phase = next;
	cancelAnimationFrame(outlineFrame);
	outlineFrame = 0;
	// `breath` stays on through `grow`: the light inside the mini body fades out with the body.
	document.body.classList.toggle("breath", next === "breath" || next === "grow");
	document.body.classList.toggle("grow", next === "grow");
	document.body.classList.toggle("shown", next === "shown");
	if (next === "breath") {
		breathStarted = performance.now();
		const tick = () => {
			drawShape();
			outlineFrame = requestAnimationFrame(tick);
		};
		outlineFrame = requestAnimationFrame(tick);
	}
	drawShape();
}

/**
 * Morph the mini bubble into the sheet. Nothing is moved or swapped: the outline is redrawn every
 * frame from the mini body out to the sheet body around one unmoved tail, so the tail stays put
 * and the small bubble visibly widens into the large one.
 */
function grow() {
	// Tell the shell to stop passing clicks through as soon as the sheet starts appearing.
	void invoke("bubble_grown");
	if (placement.mode === "free") {
		const body = freeBody();
		growFromFree = { span: body.span, depth: body.depth, radius: body.radius };
	} else {
		const { span, depth } = frame();
		growFromDepth = currentBody(span, depth, tailCenter(span)).depth;
	}
	growStarted = performance.now();
	setPhase("grow");
	const step = () => {
		if (phase !== "grow") return;
		drawShape();
		if (performance.now() - growStarted >= GROW_MS) {
			setPhase("shown");
			return;
		}
		outlineFrame = requestAnimationFrame(step);
	};
	outlineFrame = requestAnimationFrame(step);
}

/** `cubic-bezier(0.16, 1, 0.3, 1)` at `t`: the y of the point whose x is `t`. */
function ease(t) {
	let lo = 0;
	let hi = 1;
	for (let i = 0; i < 16; i += 1) {
		const mid = (lo + hi) / 2;
		if (0.48 * mid - 0.06 * mid ** 2 + 0.58 * mid ** 3 < t) lo = mid;
		else hi = mid;
	}
	return 1 - (1 - (lo + hi) / 2) ** 3;
}

/** The window in the page's own axes: `span` along the screen-edge side, `depth` away from it. */
function frame() {
	const vertical = placement.edge === "top" || placement.edge === "bottom";
	return {
		vertical,
		span: vertical ? window.innerWidth : window.innerHeight,
		depth: (vertical ? window.innerHeight : window.innerWidth) - TAIL,
	};
}

/** The tail's centre along the screen-edge side, in CSS px; Rust clamps with the same rule. */
function tailCenter(span) {
	return Math.min(Math.max(placement.at * span, TAIL_WIDTH / 2), span - TAIL_WIDTH / 2);
}

/**
 * The body the outline is drawn around right now. While breathing it is the mini bubble, centred
 * on the tail and pulsing in depth only, so the straight run under the tail base never shrinks;
 * `grow` takes it, centre and corners included, out to the sheet body; otherwise it is the sheet.
 */
function currentBody(span, depth, tail) {
	// `idle` is the first paint before `bubble_state` arrives. Draw the mini body, never the sheet:
	// showing the full rectangle for one frame reads as the big bubble flashing before it shrinks.
	if (phase === "breath" || phase === "idle") {
		const pulse = 0.5 - 0.5 * Math.cos(((performance.now() - breathStarted) / BREATH_MS) * 2 * Math.PI);
		return { center: tail, span: MINI_SPAN, depth: MINI_DEPTH - 16 + 16 * pulse, radius: MINI_RADIUS };
	}
	if (phase === "grow") {
		const t = ease(Math.min((performance.now() - growStarted) / GROW_MS, 1));
		const lerp = (from, to) => from + (to - from) * t;
		return {
			center: lerp(tail, span / 2),
			span: lerp(MINI_SPAN, span),
			depth: lerp(growFromDepth, depth),
			radius: lerp(MINI_RADIUS, RADIUS),
		};
	}
	return { center: span / 2, span, depth, radius: RADIUS };
}

/** The free-mode body: a centred rounded rect that pulses, then widens into the whole window. */
function freeBody() {
	const width = window.innerWidth;
	const height = window.innerHeight;
	if (phase === "breath" || phase === "idle") {
		const pulse = 0.5 - 0.5 * Math.cos(((performance.now() - breathStarted) / BREATH_MS) * 2 * Math.PI);
		return { span: MINI_SPAN, depth: MINI_DEPTH - 16 + 16 * pulse, radius: MINI_RADIUS };
	}
	if (phase === "grow") {
		const t = ease(Math.min((performance.now() - growStarted) / GROW_MS, 1));
		const from = growFromFree ?? { span: MINI_SPAN, depth: MINI_DEPTH, radius: MINI_RADIUS };
		const lerp = (a, b) => a + (b - a) * t;
		return { span: lerp(from.span, width), depth: lerp(from.depth, height), radius: lerp(from.radius, RADIUS) };
	}
	return { span: width, depth: height, radius: RADIUS };
}

/** A rounded rectangle in window coordinates; free mode has no tail or edge strip. */
function roundRect(width, height, body, inset) {
	const radius = Math.max(Math.min(body.radius, body.span / 2, body.depth / 2) - inset, 3);
	const x = (width - body.span) / 2 + inset;
	const y = (height - body.depth) / 2 + inset;
	const w = body.span - inset * 2;
	const h = body.depth - inset * 2;
	const points = [];
	const push = (px, py) => points.push(`${Math.round(px * 10) / 10} ${Math.round(py * 10) / 10}`);
	const arc = (cx, cy, from, to) => {
		for (let i = 0; i <= 6; i += 1) {
			const angle = ((from + ((to - from) * i) / 6) * Math.PI) / 180;
			push(cx + radius * Math.cos(angle), cy + radius * Math.sin(angle));
		}
	};
	arc(x + w - radius, y + radius, -90, 0);
	arc(x + w - radius, y + h - radius, 0, 90);
	arc(x + radius, y + h - radius, 90, 180);
	arc(x + radius, y + radius, 180, 270);
	return `${points.map((point, index) => `${index === 0 ? "M" : "L"}${point}`).join(" ")} Z`;
}

/** The shell calls this before showing a reused window, so the old sheet is replaced by the mini
 *  body before the window becomes visible. */
window.__tonBubbleBreath = (next) => {
	if (next) {
		const free = next.mode === "free" || !next.edge;
		placement = free ? { mode: "free" } : { mode: "edge", edge: next.edge, at: next.tail ?? 0.5 };
		placementKnown = true;
		document.body.classList.toggle("free", free);
		for (const name of ["top", "right", "bottom", "left"]) {
			document.body.classList.toggle(`edge-${name}`, !free && name === next.edge);
		}
	}
	// Hide the previous sheet instantly; the CSS fade would otherwise leave the old cards visible
	// around the mini for 200ms after a reused window is shown.
	const bubble = document.getElementById("bubble");
	if (bubble) {
		bubble.style.transition = "none";
		bubble.style.opacity = "0";
		requestAnimationFrame(() => {
			bubble.style.transition = "";
			bubble.style.opacity = "";
		});
	}
	breathStarted = performance.now();
	expiring = false;
	resetDeadline();
	setPhase("breath");
	drawShape();
};

function drawShape() {
	// Before the first state arrives there is no placement to draw against; painting the default
	// (bottom-centre) mini makes it jump to the real edge a moment later.
	if (phase === "idle" && !placementKnown) return;
	const width = window.innerWidth;
	const height = window.innerHeight;
	if (placement.mode === "free") {
		if (width < 2 || height < 2) return;
		const body = freeBody();
		silhouetteEl.setAttribute("d", roundRect(width, height, body, 0));
		edgeEl.setAttribute("d", roundRect(width, height, body, 0.9));
		miniAt = { x: width / 2, y: height / 2 };
		miniEl.style.setProperty("--mini-x", `${miniAt.x}px`);
		miniEl.style.setProperty("--mini-y", `${miniAt.y}px`);
		return;
	}
	const { vertical, span, depth } = frame();
	if (span < 2 || depth < 2) return;
	const tail = tailCenter(span);
	const body = currentBody(span, depth, tail);
	silhouetteEl.setAttribute("d", silhouette(placement.edge, width, height, tail, body, 0));
	edgeEl.setAttribute("d", silhouette(placement.edge, width, height, tail, body, 0.9));
	// The dot rides on the tail; the breathing light sits in the middle of the body. The body is
	// measured from the screen edge (`across`) but CSS positions from the window's top/left, so
	// mirror it for the bottom and right edges.
	bubbleEl.style.setProperty("--tail-at", `${tail}px`);
	const across = TAIL + body.depth / 2;
	const x = vertical ? body.center : placement.edge === "left" ? across : width - across;
	const y = vertical ? (placement.edge === "top" ? across : height - across) : body.center;
	miniAt = { x, y };
	miniEl.style.setProperty("--mini-x", `${x}px`);
	miniEl.style.setProperty("--mini-y", `${y}px`);
}

window.addEventListener("resize", drawShape);
drawShape();

const SVG_NS = "http://www.w3.org/2000/svg";

/** A 24×24 stroke icon: `d` paths joined, fills when `filled`. */
function icon(paths, filled = false) {
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("aria-hidden", "true");
	svg.setAttribute("fill", filled ? "currentColor" : "none");
	svg.setAttribute("stroke", filled ? "none" : "currentColor");
	svg.setAttribute("stroke-width", "2");
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("stroke-linejoin", "round");
	for (const d of [paths].flat()) {
		const path = document.createElementNS(SVG_NS, "path");
		path.setAttribute("d", d);
		svg.append(path);
	}
	return svg;
}

/** The bubble stays out of the way: one dot on the tail opens the shell-wide actions. */
const moreEl = document.getElementById("more");
const moreMenuEl = document.getElementById("more-menu");

function setMoreMenu(open) {
	moreMenuEl.hidden = !open;
	moreEl.setAttribute("aria-expanded", String(open));
	if (open) placeMenu();
}

/** Centre the menu on the dot and keep it inside the sheet on the axis it can slide along. */
function placeMenu() {
	const vertical = placement.edge === "top" || placement.edge === "bottom";
	const span = vertical ? window.innerWidth : window.innerHeight;
	const half = (vertical ? moreMenuEl.offsetWidth : moreMenuEl.offsetHeight) / 2;
	const center = Number.parseFloat(bubbleEl.style.getPropertyValue("--tail-at")) || span / 2;
	const low = half + 8;
	const high = span - half - 8;
	const at = low > high ? span / 2 : Math.min(Math.max(center, low), high);
	moreMenuEl.style.setProperty("--pop-at", `${at}px`);
}

/** id → { item, node, draft } for cards on screen. */
const cards = new Map();
/** Closed cards stay hidden until the shell drops them. */
const closing = new Set();
/** How long the bubble stays after the last user response. */
const IDLE_CLOSE_MS = 60_000;
const ACTIVITY_EVENTS = [
	"pointerenter",
	"pointermove",
	"pointerdown",
	"pointerup",
	"click",
	"keydown",
	"focusin",
	"input",
	"wheel",
	"scroll",
	"touchstart",
];
let toastTimer;

function resetDeadline() {
	deadlineAt = Date.now() + IDLE_CLOSE_MS;
}

function noteActivity() {
	if (cards.size === 0 || expiring) return;
	resetDeadline();
}

/** Hide after a minute without a response; keep the notification mark so the item respects its cooldown. */
async function expireBubble() {
	if (expiring || cards.size === 0) return;
	if ([...cards.values()].some((card) => card.node?.classList.contains("busy"))) {
		resetDeadline();
		return;
	}
	expiring = true;
	await invoke("bubble_close").catch(() => undefined);
}

setInterval(() => {
	if (expiring || cards.size === 0) return;
	if (Date.now() >= deadlineAt) void expireBubble();
}, 250);

setInterval(() => {
	if (expiring || cards.size === 0 || phase === "idle") return;
	void syncOpenCards();
}, STATE_POLL_MS);

for (const type of ACTIVITY_EVENTS) {
	window.addEventListener(type, noteActivity, { capture: true, passive: true });
}

const MAX_SHEET_HEIGHT = 560;

function cardNodes() {
	return [...cardsEl.children].filter(
		(node) => node.classList.contains("card") && !node.classList.contains("closing"),
	);
}

function currentCardIndex(nodes) {
	if (nodes.length === 0) return 0;
	const containerTop = cardsEl.getBoundingClientRect().top;
	let index = 0;
	for (let i = 0; i < nodes.length; i++) {
		if (nodes[i].getBoundingClientRect().top <= containerTop + 12) index = i;
		else break;
	}
	return index;
}

function scrollCardsTo(top) {
	const clamped = Math.max(0, Math.min(cardsEl.scrollHeight, top));
	if (typeof cardsEl.scrollTo === "function") {
		try {
			cardsEl.scrollTo({ top: clamped, behavior: "smooth" });
			return;
		} catch {
			// Fall back to direct assignment below.
		}
	}
	cardsEl.scrollTop = clamped;
	updateCardsNav();
}

function scrollToCard(node) {
	const nodes = cardNodes();
	if (nodes[0] === node) {
		scrollCardsTo(0);
		return;
	}
	const containerTop = cardsEl.getBoundingClientRect().top;
	scrollCardsTo(cardsEl.scrollTop + node.getBoundingClientRect().top - containerTop - 8);
}

function scrollCardsBy(delta) {
	const nodes = cardNodes();
	if (nodes.length === 0) return;
	const containerRect = cardsEl.getBoundingClientRect();
	const page = Math.max(80, cardsEl.clientHeight - 48);
	const atBottom =
		cardsEl.scrollHeight > 0 && cardsEl.scrollHeight - cardsEl.scrollTop - cardsEl.clientHeight <= 4;
	if (delta < 0) {
		if (cardsEl.scrollTop <= 4) return;
		const current = currentCardIndex(nodes);
		const rect = nodes[current].getBoundingClientRect();
		const hiddenAbove = containerRect.top - rect.top;
		if (hiddenAbove > 8) {
			scrollCardsTo(cardsEl.scrollTop - Math.min(hiddenAbove + 8, page));
			return;
		}
		scrollToCard(nodes[Math.max(0, current - 1)]);
		return;
	}
	if (atBottom) return;
	const current = currentCardIndex(nodes);
	const rect = nodes[current].getBoundingClientRect();
	const hiddenBelow = rect.bottom - containerRect.bottom;
	if (hiddenBelow > 8) {
		scrollCardsTo(cardsEl.scrollTop + Math.min(hiddenBelow + 8, page));
		return;
	}
	const next = nodes[current + 1];
	if (next) scrollToCard(next);
	else scrollCardsTo(cardsEl.scrollHeight);
}

function updateCardsNav() {
	if (!cardsNavEl || !cardsNavLabelEl) return;
	const scrollable = cardsEl.classList.contains("scrollable");
	const nodes = cardNodes();
	if (!scrollable || nodes.length === 0) {
		cardsNavEl.hidden = true;
		return;
	}
	const atBottom =
		cardsEl.scrollHeight > 0 && cardsEl.scrollHeight - cardsEl.scrollTop - cardsEl.clientHeight <= 4;
	const current = currentCardIndex(nodes);
	const containerRect = cardsEl.getBoundingClientRect();
	const rect = nodes[current].getBoundingClientRect();
	const range = Math.max(0, rect.height - cardsEl.clientHeight);
	const scrolled = Math.max(0, containerRect.top - rect.top + 8);
	const progress = range > 8 ? Math.round(Math.min(1, Math.min(scrolled, range) / range) * 100) : null;
	cardsNavEl.hidden = false;
	cardsNavLabelEl.textContent =
		progress === null
			? `第 ${current + 1} / ${nodes.length} 条`
			: `第 ${current + 1} / ${nodes.length} 条 · ${progress}%`;
	if (cardsPrevEl) cardsPrevEl.disabled = cardsEl.scrollTop <= 4;
	if (cardsNextEl) cardsNextEl.disabled = atBottom;
}

function sheetHeightLimit() {
	const avail = Number(window.screen?.availHeight) || window.innerHeight || 768;
	return Math.max(280, Math.min(MAX_SHEET_HEIGHT, Math.round(avail * 0.72)));
}

/** Natural content height, capped so many cards scroll inside the sheet instead of covering the screen. */
function reportHeight() {
	const style = getComputedStyle(cardsEl);
	const kids = [...cardsEl.children];
	const gap = Number.parseFloat(style.rowGap) || 0;
	const content =
		kids.reduce((sum, kid) => sum + kid.getBoundingClientRect().height, 0) +
		gap * Math.max(0, kids.length - 1) +
		Number.parseFloat(style.paddingTop) +
		Number.parseFloat(style.paddingBottom);
	const natural = Math.ceil(content + 2);
	const height = Math.min(natural, sheetHeightLimit());
	cardsEl.classList.toggle("scrollable", natural > height);
	updateCardsNav();
	void invoke("bubble_resize", {
		height,
		dpr: window.devicePixelRatio,
	});
}

cardsEl.addEventListener("scroll", updateCardsNav, { passive: true });
cardsPrevEl?.addEventListener("click", () => scrollCardsBy(-1));
cardsNextEl?.addEventListener("click", () => scrollCardsBy(1));

const sizeObserver = new ResizeObserver(() => reportHeight());
sizeObserver.observe(cardsEl);
new MutationObserver(() => {
	for (const kid of cardsEl.children) sizeObserver.observe(kid);
	reportHeight();
}).observe(cardsEl, { childList: true });

/** Run one or more ton commands for a card with the buttons disabled; mark the card on failure. */
async function run(card, steps, retry) {
	card.node.classList.add("busy");
	card.node.classList.remove("failed");
	card.node.querySelector(".error")?.remove();
	try {
		let result;
		for (const args of steps) result = await ton(...args);
		return result;
	} catch (error) {
		card.node.classList.add("failed");
		card.node.append(
			el(
				"div.error",
				{},
				`操作失败：${errorText(error)} `,
				el("button.link", { onclick: () => void retry(), text: "重试" }),
			),
		);
		return undefined;
	} finally {
		card.node.classList.remove("busy");
	}
}

function showToast(text) {
	clearTimeout(toastTimer);
	toastEl.textContent = text;
	toastEl.hidden = false;
	toastTimer = setTimeout(() => {
		toastEl.hidden = true;
	}, TOAST_MS);
}

/** Collapse a card and tell the shell to forget it once the close animation ends. */
function clockTime(value) {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return relativeTime(value);
	const pad = (number) => String(number).padStart(2, "0");
	const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
	const now = new Date();
	const sameDay =
		date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
	const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
	// Date-only sources (judge-written WeChat tasks used to carry only the day) land on midnight;
	// showing 00:00:00 invents a time that does not exist.
	if (date.getHours() === 0 && date.getMinutes() === 0 && date.getSeconds() === 0) return day;
	return sameDay ? clock : `${day} ${clock}`;
}

function closeCard(card, label) {
	hideSnooze();
	card.node.classList.add("closing");
	setTimeout(() => {
		card.node.remove();
	}, CLOSE_MS);
	cards.delete(card.key);
	for (const id of card.ids) closing.add(id);
	// Nothing left to read: leave the screen now.
	if (cards.size === 0) void invoke("bubble_close");
	showToast(`${label} · `);
	setTimeout(() => {
		for (const id of card.ids) {
			closing.delete(id);
			void invoke("bubble_card_closed", { id });
		}
	}, CLOSE_MS);
}

async function ack(card, label, ...args) {
	const retry = () => ack(card, label, ...args);
	const steps = card.ids.map((id) => ["ack", id, ...args]);
	const result = await run(card, steps, retry);
	if (!result) return;
	// A stale card can lose the race before ack reaches the CLI. Report what actually happened
	// instead of closing with success copy for an item that was already closed or waiting.
	const skipped = Array.isArray(result.skipped) ? result.skipped : [];
	const acked = Array.isArray(result.acked) ? result.acked : [];
	if (skipped.length > 0 && acked.length === 0) {
		const reason = skipped[0]?.reason;
		if (reason === "waiting") {
			showToast("这条还在等你确认或回复");
			return;
		}
		closeCard(card, "已处理");
		return;
	}
	closeCard(card, label);
}

async function dismiss(card) {
	const result = await run(card, [["dismiss", card.item.id]], () => dismiss(card));
	if (!result) return;
	closeCard(card, result.changed === false ? "已处理" : "已标为不是我的事");
}

/** Tombstone the card: it leaves every list now and the source cannot recreate the same key. */
async function removeCard(card) {
	hideSnooze();
	const result = await run(card, [["delete", "item", ...card.ids]], () => removeCard(card));
	if (!result) return;
	if (!Array.isArray(result.deleted) || result.deleted.length === 0) {
		showToast("删除失败：正在处理中");
		return;
	}
	card.node.remove();
	cards.delete(card.key);
	for (const id of card.ids) closing.add(id);
	showToast("已删除");
	if (cards.size === 0) void invoke("bubble_close");
	setTimeout(() => {
		for (const id of card.ids) closing.delete(id);
	}, 5000);
}

/** The clicked action handed work to an agent that is still running. */
function workStillRunning(result) {
	return (
		result.action === "agent" &&
		(result.result === "launched" || (result.ok !== false && result.result === "manual"))
	);
}

function markWorkingButton(card) {
	const button = card.node.querySelector(".actions .act.primary");
	if (!button) return;
	button.disabled = true;
	button.classList.add("working");
	button.title = "工作代理处理中";
	button.setAttribute("aria-label", "处理中");
	button.replaceChildren(el("span.spinner"));
}

async function loadInboxItems() {
	try {
		const inbox = await ton("inbox");
		if (!Array.isArray(inbox?.items)) return undefined;
		return new Map(inbox.items.map((item) => [item.id, item]));
	} catch {
		return undefined;
	}
}

let syncingCards = false;

function cardActionSignature(item) {
	return [
		item.state,
		item.needs_approval ? "1" : "0",
		item.needs_answer ? "1" : "0",
		item.simple ? "1" : "0",
		item.primary ?? "",
		item.resolvable ? "1" : "0",
	].join("|");
}

function replaceCard(card, item) {
	const next = renderCard(item);
	next.key = card.key;
	next.ids = card.ids;
	next.updates = card.updates;
	card.node.replaceWith(next.node);
	cards.set(card.key, next);
	return next;
}

/** Reconcile open normal cards with the store; safe to call from refresh, poll and clicks. */
async function syncOpenCards() {
	if (syncingCards) return;
	const normal = [...cards.values()].filter((card) => card.item && !card.item.ref);
	if (normal.length === 0) return;
	syncingCards = true;
	try {
		const inbox = await loadInboxItems();
		if (!inbox) return;
		for (const card of normal) {
			if (cards.get(card.key) !== card) continue;
			if (card.acting || card.node.classList.contains("busy")) continue;
			const current = inbox.get(card.item.id);
			if (!current) {
				closeCard(card, "已处理");
				continue;
			}
			const actionChanged = cardActionSignature(current) !== cardActionSignature(card.item);
			card.item = current;
			if (current.state === "working") {
				markWorkingButton(card);
				continue;
			}
			if (actionChanged && !card.node.contains(document.activeElement)) replaceCard(card, current);
		}
	} finally {
		syncingCards = false;
	}
}

async function doNow(card) {
	if (card.acting) return;
	card.acting = true;
	const primary = card.node.querySelector(".actions .act.primary");
	if (primary) primary.disabled = true;
	try {
		// The shell snapshots the batch when the bubble opens; the item may have been handled by
		// the assistant since then. Check its current state before reopening it as "working".
		const inbox = await loadInboxItems();
		const current = inbox?.get(card.item.id);
		if (inbox && !current) {
			closeCard(card, "已处理");
			return;
		}
		if (current?.needs_approval || current?.needs_answer) {
			closeCard(card, "状态已更新");
			return;
		}
		const retry = () => doNow(card);
		// An item already at "working" is not acked again: act checks whether the agent is really
		// alive and refuses a duplicate launch. A fresh item is acked first so a failed act can retry.
		const steps =
			current?.state === "working"
				? [["act", card.item.id]]
				: [
						["ack", card.item.id, "--state", "working"],
						["act", card.item.id],
					];
		const result = await run(card, steps, retry);
		if (!result) return;
		showResult(card, result);
		if (workStillRunning(result)) markWorkingButton(card);
	} finally {
		card.acting = false;
		if (primary && !primary.classList.contains("working")) primary.disabled = false;
	}
}

async function openSource(card) {
	const result = await run(card, [["act", card.item.id, "--action", "open"]], () => openSource(card));
	if (result) showResult(card, result);
}

async function stopCard(card) {
	const result = await run(card, [["stop", card.item.id]], () => stopCard(card));
	if (!result) return;
	closeCard(card, result.already ? (result.message ?? "已结束") : "已停止");
}

async function stopFlowCard(card) {
	const target = card.item?.ref;
	if (!target) return;
	const result = await run(card, [["stop", target]], () => stopFlowCard(card));
	if (!result) return;
	if (result.already) showToast(result.message ?? "任务当前没有在运行");
	else closeCard(card, "已停止");
}

function showResult(card, result) {
	card.node.querySelector(".result")?.remove();
	const box = el("div.result");
	if (result.text && result.result !== "launched") {
		card.draft = result.text;
		box.append(el("pre", { text: result.text }));
	}
	box.append(el("div", { text: result.message ?? "" }));
	const row = el("div.row");
	if (card.draft) {
		row.append(
			el("button.primary", {
				text: "复制",
				onclick: async (event) => {
					event.currentTarget.textContent = (await copyText(card.draft)) ? "已复制" : "复制失败";
				},
			}),
		);
	}
	if (!workStillRunning(result)) {
		row.append(
			el(
				"button.result-done",
				{
					type: "button",
					title: "完成",
					"aria-label": "完成",
					onclick: () => void ack(card, "已处理", "--state", "done"),
				},
				icon("M5 12.5 9.5 17 19 7"),
			),
		);
	}
	if (row.childNodes.length > 0) box.append(row);
	card.node.append(box);
	resetDeadline();
}

let snoozePop = null;
let snoozeHideTimer;

function hideSnooze() {
	clearTimeout(snoozeHideTimer);
	snoozePop?.remove();
	snoozePop = null;
}

function scheduleHideSnooze() {
	clearTimeout(snoozeHideTimer);
	snoozeHideTimer = setTimeout(hideSnooze, 160);
}

function showSnooze(card, anchor) {
	hideSnooze();
	const entry = (text, handler) =>
		el("button", {
			type: "button",
			text,
			onclick: (event) => {
				event.stopPropagation();
				hideSnooze();
				handler();
			},
		});
	const pop = el(
		"div.snooze-pop",
		{},
		entry("2 小时后", () => void ack(card, "2 小时后再提醒", "--state", "later", "--for", "2h")),
		entry("今晚", () => void ack(card, "推迟到今晚", "--state", "later", "--for", "tonight")),
		entry("明天", () => void ack(card, "推迟到明天", "--state", "later", "--for", "tomorrow")),
	);
	pop.addEventListener("pointerenter", () => clearTimeout(snoozeHideTimer));
	pop.addEventListener("pointerleave", scheduleHideSnooze);
	document.body.append(pop);
	const rect = anchor.getBoundingClientRect();
	const width = pop.offsetWidth;
	const height = pop.offsetHeight;
	const left = Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8);
	let top = rect.top - height - 8;
	if (top < 8) top = rect.bottom + 8;
	pop.style.left = `${left}px`;
	pop.style.top = `${top}px`;
	snoozePop = pop;
}

function toggleSnooze(card, anchor) {
	if (snoozePop) hideSnooze();
	else showSnooze(card, anchor);
}

async function approveCard(card) {
	const result = await run(card, [["approve", card.item.id]], () => approveCard(card));
	if (result) closeCard(card, result.message ?? "已确认，继续执行");
}

async function approveAlwaysCard(card) {
	const result = await run(card, [["approve", card.item.id, "--always"]], () => approveAlwaysCard(card));
	if (result) closeCard(card, result.message ?? "已确认，以后同类需求直接放行");
}

async function rejectCard(card) {
	const result = await run(card, [["reject", card.item.id, "--reason", "用户拒绝执行"]], () => rejectCard(card));
	if (!result) return;
	closeCard(card, result.already ? (result.message ?? "已处理") : "已拒绝");
}

function approveButton(card) {
	let armed = false;
	const button = el(
		"button.act.primary",
		{ title: "确认执行", "aria-label": "确认执行" },
		icon(APPROVE_ICON),
	);
	button.addEventListener("click", (event) => {
		event.stopPropagation();
		if (!armed) {
			armed = true;
			button.classList.add("armed");
			button.title = "再次点击确认";
			button.replaceChildren(icon("M5 12.5 9.5 17 19 7"));
			setTimeout(() => {
				armed = false;
				button.classList.remove("armed");
				button.title = "确认执行";
				button.replaceChildren(icon(APPROVE_ICON));
			}, 3000);
			return;
		}
		void approveCard(card);
	});
	return button;
}

function allowAlwaysButton(card) {
	let armed = false;
	const button = el(
		"button.act.always",
		{ title: "以后这类直接放行", "aria-label": "以后这类直接放行" },
		icon(ALWAYS_ICON),
	);
	button.addEventListener("click", (event) => {
		event.stopPropagation();
		if (!armed) {
			armed = true;
			button.classList.add("armed");
			button.title = "再点一次：同意并以后同类直接放行";
			button.replaceChildren(icon("M5 12.5 9.5 17 19 7"));
			setTimeout(() => {
				armed = false;
				button.classList.remove("armed");
				button.title = "以后这类直接放行";
				button.replaceChildren(icon(ALWAYS_ICON));
			}, 3000);
			return;
		}
		void approveAlwaysCard(card);
	});
	return button;
}

function toggleAnswer(card, item) {
	const existing = card.node.querySelector(".answer-box");
	if (existing) {
		existing.remove();
		reportHeight();
		return;
	}
	const input = el("input.answer-input", { placeholder: "输入回复，回车发送" });
	const send = async () => {
		const text = input.value.trim();
		if (!text) return;
		try {
			const result = await ton("answer", item.id, "--text", text);
			closeCard(card, result?.already ? (result.message ?? "已处理") : "已回复，助理继续处理");
		} catch (error) {
			showToast(`回复失败：${errorText(error)}`);
		}
	};
	input.addEventListener("keydown", (event) => {
		if (event.key !== "Enter") return;
		event.preventDefault();
		void send();
	});
	const box = el(
		"div.answer-box",
		{},
		input,
		el("button.act", { title: "发送", "aria-label": "发送", onclick: send }, icon("M5 12.5 9.5 17 19 7")),
		el("button.act", { title: "取消", "aria-label": "取消", onclick: () => { box.remove(); reportHeight(); } }, icon(["M6 6l12 12", "M18 6 6 18"])),
	);
	card.node.append(box);
	input.focus();
	reportHeight();
}

function replyActionButton(card, item) {
	return el(
		"button.act.primary",
		{ title: "回复", "aria-label": "回复", onclick: () => toggleAnswer(card, item) },
		icon("M4.5 5.5h15v10h-9l-3.5 3v-3H4.5z"),
	);
}

const APPROVE_ICON = ["M12 3l7 3v5c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z", "M9 11.5l2 2 4-4.5"];
const ALWAYS_ICON = ["m3 12.5 4 4 7.5-8", "m10.5 12.5 4 4 7.5-8"];

function openFlowDetail(card) {
	const focus = card.item?.ref || card.item?.id || "";
	void invoke("open_panel", focus ? { tab: "activity", focus } : { tab: "activity" });
}

function flowKey(item) {
	return `flow:${item.ref}`;
}

function flowUpdate(item) {
	return {
		id: item.id,
		title: item.title || "(无标题)",
		body: item.why || "",
		kind: item.notify_kind || "notice",
		ts: item.observed_at,
		urgency: item.urgency || "P3",
		source: item.source_label || "",
		needsApproval: item.ref_needs_approval === true,
		needsAnswer: item.ref_needs_answer === true,
	};
}

function typewrite(node, text) {
	if (!node || !text) return;
	if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
		node.textContent = text;
		return;
	}
	node.textContent = text;
	const height = node.offsetHeight;
	node.textContent = "";
	node.style.minHeight = `${height}px`;
	node.classList.add("typing");
	let index = 0;
	const step = Math.max(2, Math.ceil(text.length / 70));
	const timer = setInterval(() => {
		index = Math.min(text.length, index + step);
		node.textContent = text.slice(0, index);
		if (index >= text.length) {
			clearInterval(timer);
			node.classList.remove("typing");
			node.style.minHeight = "";
		}
	}, 16);
}

function typewriteLatest(card) {
	const node = card.node.querySelector("[data-typewriter]");
	if (node) typewrite(node, node.textContent || "");
}

function flowActions(card) {
	const latest = card.updates[card.updates.length - 1];
	const actions = el("div.actions");
	const needsAnswer = card.actionState?.needsAnswer ?? latest.needsAnswer;
	const needsApproval = card.actionState?.needsApproval ?? latest.needsApproval;
	if (needsApproval === true && !card.handled) {
		// fall through to the approval branch below
	} else if (needsAnswer === true) {
		actions.append(
			el(
				"button.act.primary",
				{ title: "回复", "aria-label": "回复", onclick: () => void toggleFlowAnswer(card) },
				icon("M4.5 5.5h15v10h-9l-3.5 3v-3H4.5z"),
			),
			el("button.act", { title: "删除", "aria-label": "删除", onclick: () => void removeCard(card) },
				icon(["M4 7h16", "M9 7V5h6v2", "M7 7l1 13h8l1-13"])),
		);
		return actions;
	}
	if (needsApproval === true && !card.handled) {
		let armed = false;
		const approve = el(
			"button.act.primary",
			{ title: "确认执行", "aria-label": "确认执行" },
			icon(APPROVE_ICON),
		);
		const reject = el(
			"button.act",
			{ title: "拒绝", "aria-label": "拒绝" },
			icon(["M6 6l12 12", "M18 6 6 18"]),
		);
		const always = el(
			"button.act.always",
			{ title: "以后这类直接放行", "aria-label": "以后这类直接放行" },
			icon(ALWAYS_ICON),
		);
		let alwaysArmed = false;
		always.addEventListener("click", (event) => {
			event.stopPropagation();
			if (!alwaysArmed) {
				alwaysArmed = true;
				always.classList.add("armed");
				always.title = "再点一次：同意并以后同类直接放行";
				always.replaceChildren(icon("M5 12.5 9.5 17 19 7"));
				setTimeout(() => {
					alwaysArmed = false;
					always.classList.remove("armed");
					always.title = "以后这类直接放行";
					always.replaceChildren(icon(ALWAYS_ICON));
				}, 3000);
				return;
			}
			void runFlowApproval(true);
		});
		const runFlowApproval = async (remember) => {
			approve.disabled = true;
			reject.disabled = true;
			always.disabled = true;
			const args = remember ? ["approve", card.item.ref, "--always"] : ["approve", card.item.ref];
			const result = await run(card, [args], () => flowActions(card));
			if (result) {
				card.handled = true;
				if (result.already) await ack(card, "已处理", "--state", "done");
				else if (card.updates.length === 1) await ack(card, "已确认", "--state", "done");
				else showToast(result.message ?? (remember ? "已确认，以后同类直接放行" : "已确认，继续执行"));
			} else {
				approve.disabled = false;
				reject.disabled = false;
				always.disabled = false;
			}
		};
		approve.addEventListener("click", async (event) => {
			event.stopPropagation();
			if (!armed) {
				armed = true;
				approve.classList.add("armed");
				approve.title = "再次点击确认";
				approve.replaceChildren(icon("M5 12.5 9.5 17 19 7"));
				setTimeout(() => {
					armed = false;
					approve.classList.remove("armed");
					approve.title = "确认执行";
					approve.replaceChildren(icon(APPROVE_ICON));
				}, 3000);
				return;
			}
			void runFlowApproval(false);
		});
		reject.addEventListener("click", () => {
			approve.disabled = true;
			reject.disabled = true;
			always.disabled = true;
			void rejectFlow(card);
		});
		actions.append(
			approve,
			always,
			reject,
			el(
				"button.act",
				{ title: "删除", "aria-label": "删除", onclick: () => void removeCard(card) },
				icon(["M4 7h16", "M9 7V5h6v2", "M7 7l1 13h8l1-13"]),
			),
		);
		return actions;
	}
	const detail = el(
		"button.act",
		{
			title: "看详情",
			"aria-label": "看详情",
			onclick: () => openFlowDetail(card),
		},
		icon(["M6 4h12v16H6z", "M9 8h6", "M9 12h6", "M9 16h4"]),
	);
	const stop =
		latest.kind === "progress" && card.item?.ref
			? el(
					"button.act",
					{
						title: "停止任务",
						"aria-label": "停止任务",
						onclick: () => void stopFlowCard(card),
					},
					icon("stop"),
				)
			: undefined;
	const acked = el(
		"button.act.primary",
		{ title: "收到", "aria-label": "收到", onclick: () => void ack(card, "收到", "--state", "done") },
		icon("M5 12.5 9.5 17 19 7"),
	);
	const remove = el("button.act", { title: "删除", "aria-label": "删除", onclick: () => void removeCard(card) },
		icon(["M4 7h16", "M9 7V5h6v2", "M7 7l1 13h8l1-13"]));
	actions.append(...[detail, stop, acked, remove].filter(Boolean));
	return actions;
}

function toggleFlowAnswer(card) {
	const existing = card.node.querySelector(".answer-box");
	if (existing) {
		existing.remove();
		reportHeight();
		return;
	}
	const input = el("input.answer-input", { placeholder: "输入回复，回车发送" });
	const send = async () => {
		const text = input.value.trim();
		if (!text) return;
		const result = await run(card, [["answer", card.item.ref, "--text", text]], () => toggleFlowAnswer(card));
		if (!result) return;
		if (result.already) {
			closeCard(card, "已处理");
			return;
		}
		await ack(card, "已回复，助理继续处理", "--state", "done");
	};
	input.addEventListener("keydown", (event) => {
		if (event.key !== "Enter") return;
		event.preventDefault();
		void send();
	});
	const box = el(
		"div.answer-box",
		{},
		input,
		el("button.act", { title: "发送", "aria-label": "发送", onclick: send }, icon("M5 12.5 9.5 17 19 7")),
		el("button.act", { title: "取消", "aria-label": "取消", onclick: () => { box.remove(); reportHeight(); } }, icon(["M6 6l12 12", "M18 6 6 18"])),
	);
	card.node.append(box);
	input.focus();
	reportHeight();
}

async function rejectFlow(card) {
	const result = await run(card, [["reject", card.item.ref, "--reason", "用户拒绝执行"]], () => rejectFlow(card));
	if (!result) {
		card.node.querySelectorAll(".actions button").forEach((button) => (button.disabled = false));
		return;
	}
	if (result.already) closeCard(card, "已处理");
	else await ack(card, "已拒绝", "--state", "done");
}

function buildFlowNode(card) {
	const latest = card.updates[card.updates.length - 1];
	const urgency = (latest.urgency || "P3").toLowerCase();
	const kindLabel =
		latest.kind === "approval" ? "需要你确认" : latest.kind === "question" ? "等你回复" : "流程更新";
	return el(
		`article.card.${urgency}.card-flow`,
		{ dataset: { id: latest.id } },
		el(
			"header",
			{},
			el("span.dot"),
			el("span.badge", { text: latest.source || "ton助理" }),
			el("span.context", { text: `${kindLabel} · ${card.updates.length} 条` }),
			el("time", { text: clockTime(latest.ts), title: latest.ts ?? "" }),
			el(
				"button.flow-close",
				{
					type: "button",
					title: "关闭",
					"aria-label": "关闭",
					onclick: () => void ack(card, "已关闭", "--state", "done"),
				},
				"×",
			),
		),
		el(
			"div.card-main",
			{},
			el("img.assistant-avatar", { src: assistantAvatarSrc("assistant-avatar.png"), alt: "" }),
			(() => {
				const content = el(
					"div.card-content",
					{},
					el("h2", {}, el("span", { text: card.flowTitle, title: card.flowTitle })),
					card.updates.length > 1
						? el(
								"button.flow-expand",
								{
									type: "button",
									onclick: () => {
										card.expanded = !card.expanded;
										const old = card.node;
										card.node = buildFlowNode(card);
										old.replaceWith(card.node);
										reportHeight();
										if (card.expanded) {
											requestAnimationFrame(() => {
												const box = card.node.querySelector(".flow-messages");
												if (box) box.scrollTop = box.scrollHeight;
											});
										}
									},
								},
								card.expanded ? "收起历史" : `展开全部 ${card.updates.length} 条`,
							)
						: null,
					el(
						`div.flow-messages${card.expanded ? ".expanded" : ""}`,
						{},
						...card.updates
							.slice(card.expanded ? 0 : -1)
							.map((update, index, list) => {
								const last = index === list.length - 1;
								return el(
									`div.flow-msg${last ? ".latest" : ""}`,
									{},
									el(
										"div.flow-msg-head",
										{},
										el("span.flow-when", { text: clockTime(update.ts) }),
										el("span.flow-msg-title", { text: update.title }),
									),
									update.body
										? el(
												"div.flow-msg-body",
												last ? { "data-typewriter": "1", text: update.body } : { text: update.body },
											)
										: null,
								);
							}),
					),
				);
				content.addEventListener("click", (event) => {
					if (event.target?.closest?.("button, a, input, textarea, .answer-box")) return;
					openFlowDetail(card);
				});
				return content;
			})(),
		),
		flowActions(card),
	);
}

function renderFlowCard(item) {
	const card = {
		key: flowKey(item),
		ids: [item.id],
		updates: [flowUpdate(item)],
		flowTitle: item.flow_title || item.title || "(无标题)",
		actionState: { needsApproval: item.ref_needs_approval === true, needsAnswer: item.ref_needs_answer === true },
		expanded: false,
		historyLoaded: false,
		historyFetching: false,
		item,
		node: null,
		draft: undefined,
	};
	card.node = buildFlowNode(card);
	return card;
}

async function loadFlowHistory(card) {
	if (card.historyLoaded || card.historyFetching || !card.item?.ref) return;
	card.historyFetching = true;
	try {
		const result = await ton("flow", card.item.ref, "--limit", "20");
		card.historyLoaded = true;
		card.actionState = {
			needsApproval: result.needs_approval === true,
			needsAnswer: result.needs_answer === true,
		};
		if (typeof result.flow_title === "string" && result.flow_title) card.flowTitle = result.flow_title;
		const seen = new Set(card.updates.map((update) => update.id));
		let changed = false;
		for (const entry of result.entries ?? []) {
			if (seen.has(entry.id)) continue;
			seen.add(entry.id);
			card.updates.push({
				id: entry.id,
				title: entry.title,
				body: entry.body,
				kind: entry.kind,
				ts: entry.ts,
				urgency: card.item.urgency || "P3",
				source: card.item.source_label || "",
				needsApproval: false,
				needsAnswer: false,
			});
			changed = true;
		}
		card.updates.sort((left, right) => {
			const a = Date.parse(left.ts) || 0;
			const b = Date.parse(right.ts) || 0;
			return a - b || String(left.id).localeCompare(String(right.id));
		});
		if (changed) {
			const old = card.node;
			card.node = buildFlowNode(card);
			old.replaceWith(card.node);
			reportHeight();
		}
	} catch {
		// History is best-effort; the live card still works.
	} finally {
		card.historyFetching = false;
	}
}

function updateFlowCard(card, item) {
	if (card.ids.includes(item.id)) return;
	card.ids.push(item.id);
	card.flowTitle ||= item.flow_title || item.title || "(无标题)";
	card.actionState = { needsApproval: item.ref_needs_approval === true, needsAnswer: item.ref_needs_answer === true };
	card.item = item;
	if (!card.updates.some((update) => update.id === item.id)) {
		card.updates.push(flowUpdate(item));
		card.updates.sort((left, right) => {
			const a = Date.parse(left.ts) || 0;
			const b = Date.parse(right.ts) || 0;
			return a - b || String(left.id).localeCompare(String(right.id));
		});
		const old = card.node;
		card.node = buildFlowNode(card);
		old.replaceWith(card.node);
		reportHeight();
		requestAnimationFrame(() => typewriteLatest(card));
	}
}

function renderCard(item) {
	const urgency = (item.urgency ?? "P3").toLowerCase();
	const card = { key: item.id, ids: [item.id], updates: [], item, node: null, draft: undefined };
	card.node = el(
		`article.card.${urgency}`,
		{ dataset: { id: item.id } },
		el(
			"header",
			{},
			el("span.dot"),
			el("span.badge", { text: item.source_label ?? item.server ?? "事项" }),
			el("span.context", { text: item.context ?? "" }),
			el("time", { text: clockTime(item.observed_at), title: item.observed_at ?? "" }),
		),
		item.notify_by === "auto"
			? el(
					"div.card-main",
					{},
					el("img.assistant-avatar", { src: assistantAvatarSrc("assistant-avatar.png"), alt: "" }),
					el(
						"div.card-content",
						{},
						el(
							"h2",
							{},
							el("span", { text: item.title ?? "(无标题)", title: item.title ?? "" }),
							item.auto_agent
								? el(
										"span.auto-badge",
										{ title: "已授权自动执行", "aria-label": "已授权自动执行" },
										icon("M13 2 4.5 13H11l-1 9L19.5 11H13z", true),
									)
								: null,
						),
						item.why ? el("p.why", { text: item.why, title: item.why }) : null,
					),
				)
			: el(
					"div.card-content",
					{},
					el(
						"h2",
						{},
						el("span", { text: item.title ?? "(无标题)", title: item.title ?? "" }),
						item.auto_agent
							? el(
									"span.auto-badge",
									{ title: "已授权自动执行", "aria-label": "已授权自动执行" },
									icon("M13 2 4.5 13H11l-1 9L19.5 11H13z", true),
								)
							: null,
					),
					item.why ? el("p.why", { text: item.why, title: item.why }) : null,
				),
		el(
			"div.actions",
			{},
			item.needs_approval
				? [approveButton(card), allowAlwaysButton(card)]
				: item.needs_answer
					? replyActionButton(card, item)
					: item.simple || item.primary === "done"
					? el("button.act.primary", {
							title: item.simple ? "收到" : "完成",
							"aria-label": item.simple ? "收到" : "完成",
							onclick: () => void ack(card, item.simple ? "收到" : "完成", "--state", "done"),
						}, icon("M5 12.5 9.5 17 19 7"))
					: item.state === "working"
						? [
								el("button.act.primary.working", {
									disabled: true,
									title: "工作代理处理中",
									"aria-label": "处理中",
								}, el("span.spinner")),
								el("button.act", {
									title: "停止任务",
									"aria-label": "停止任务",
									onclick: () => void stopCard(card),
								}, icon("stop")),
							]
						: el("button.act.primary", {
								title: "马上做",
								"aria-label": "马上做",
								onclick: () => void doNow(card),
							}, icon("M13 2 4.5 13H11l-1 9L19.5 11H13z", true)),
			item.simple || item.needs_approval
				? null
				: item.primary === "done"
					? null
					: el("button.act", {
							title: "已处理",
							"aria-label": "已处理",
							onclick: () => void ack(card, "已处理", "--state", "done"),
						}, icon("M5 12.5 9.5 17 19 7")),
			item.simple || item.needs_approval
				? null
				: el("button.act.act-snooze", {
						title: "推迟",
						"aria-label": "推迟",
						onclick: () => toggleSnooze(card),
					}, icon(["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M12 7v5l3 2"])),
			item.simple || item.needs_approval
				? null
				: el("button.act", {
						title: "打开来源",
						"aria-label": "打开来源",
						onclick: () => void openSource(card),
					}, icon(["M14 4h6v6", "M20 4l-9 9", "M19 13v6a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6"])),
			item.simple || item.needs_approval || !item.resolvable
				? null
				: el("button.act", {
						title: "不是我的事",
						"aria-label": "不是我的事",
						onclick: () => void dismiss(card),
					}, icon(["M6 6l12 12", "M18 6 6 18"])),
			item.needs_approval
				? el(
						"button.act",
						{ title: "拒绝", "aria-label": "拒绝", onclick: () => void rejectCard(card) },
						icon(["M6 6l12 12", "M18 6 6 18"]),
					)
				: null,
			el("button.act", {
				title: "删除（不再出现）",
				"aria-label": "删除",
				onclick: () => void removeCard(card),
			}, icon(["M4 7h16", "M9 7V5h6v2", "M7 7l1 13h8l1-13"])),
		),
	);
	const snoozeButton = card.node.querySelector(".act-snooze");
	if (snoozeButton) {
		snoozeButton.addEventListener("pointerenter", () => showSnooze(card, snoozeButton));
		snoozeButton.addEventListener("pointerleave", scheduleHideSnooze);
		snoozeButton.addEventListener("click", (event) => {
			event.stopPropagation();
			toggleSnooze(card, snoozeButton);
		});
	}
	return card;
}

async function refresh() {
	// Pick up a portrait changed by a tick while this page stayed open.
	await refreshGeneratedPortrait();
	const state = await invoke("bubble_state");
	const free = state.mode === "free" || !state.edge;
	placement = free ? { mode: "free" } : { mode: "edge", edge: state.edge, at: state.tail ?? 0.5 };
	placementKnown = true;
	document.body.classList.toggle("opaque", !state.composited);
	document.body.classList.toggle("free", free);
	for (const name of ["top", "right", "bottom", "left"]) {
		document.body.classList.toggle(`edge-${name}`, !free && name === placement.edge);
	}
	const wanted = new Set(state.items.map((item) => (item.ref ? flowKey(item) : item.id)));
	const beforeIds = new Set([...cards.values()].flatMap((card) => card.ids));
	// A fresh show (the shell cleared its list) replaces whatever the page still had.
	for (const [key, card] of cards) {
		if (!wanted.has(key)) {
			card.node.remove();
			cards.delete(key);
		}
	}
	await syncOpenCards();
	for (const item of state.items) {
		const key = item.ref ? flowKey(item) : item.id;
		const existing = cards.get(key);
		if (existing) {
			if (item.ref) updateFlowCard(existing, item);
			continue;
		}
		if (closing.has(item.id)) continue;
		const card = item.ref ? renderFlowCard(item) : renderCard(item);
		cards.set(card.key, card);
		cardsEl.append(card.node);
		if (item.ref) {
			requestAnimationFrame(() => typewriteLatest(card));
			void loadFlowHistory(card);
		}
	}
	toastEl.hidden = cards.size > 0 ? toastEl.hidden : true;
	const fresh = state.items.some((item) => !beforeIds.has(item.id));
	if (cards.size > 0 || state.items.length > 0) {
		expiring = false;
		if (fresh || deadlineAt === 0) resetDeadline();
	}
	// Cards exist before the body widens: the shell needs the real height while the mini bubble is
	// still breathing, or the sheet would grow to a stale size and have to snap to the new one.
	if (phase !== "grow") {
		if (state.phase === "breath") setPhase("breath");
		else if (phase === "breath") grow();
		else setPhase(cards.size > 0 || state.items.length > 0 ? "shown" : "idle");
	}
	drawShape();
	if (!moreMenuEl.hidden) placeMenu();
}

async function ackAllLater() {
	const open = [...cards.values()];
	await Promise.all(
		open.flatMap((card) => card.ids.map((id) => ton("ack", id, "--state", "later", "--for", "2h").catch(() => undefined))),
	);
	await invoke("bubble_close");
}

async function pauseFor(duration) {
	try {
		await ton("pause", "--for", duration);
		await invoke("bubble_close");
	} catch (error) {
		showToast(`暂停失败：${errorText(error)}`);
	}
}

moreEl.addEventListener("click", () => setMoreMenu(moreMenuEl.hidden));
moreMenuEl.addEventListener("click", (event) => {
	const target = event.target.closest("button[data-action]");
	if (!target) return;
	setMoreMenu(false);
	const action = target.dataset.action;
	if (action === "all-later") void ackAllLater();
	else if (action.startsWith("pause-")) void pauseFor(action.slice("pause-".length));
});

// The bubble never takes focus, so there is no blur to close the menu: any press outside closes it.
document.addEventListener("pointerdown", (event) => {
	if (!moreMenuEl.hidden && !moreMenuEl.contains(event.target) && !moreEl.contains(event.target)) setMoreMenu(false);
	if (snoozePop && !snoozePop.contains(event.target) && !event.target.closest?.(".act-snooze")) {
		hideSnooze();
	}
});

/* ---- Drag: press on the card background (or the mini dot), move past a few px, then let the
   shell follow the global pointer. A drag suppresses the click and the double-click skip. ---- */
const DRAG_SLOP = 4;
const MINI_HIT = 24;
let gesture = null;
let dragging = false;
let moveInFlight = false;
let moveDirty = false;
let suppressClickUntil = 0;

function requestMove() {
	if (moveInFlight) {
		moveDirty = true;
		return;
	}
	moveInFlight = true;
	void invoke("bubble_drag_move")
		.catch(() => {})
		.finally(() => {
			moveInFlight = false;
			if (moveDirty) {
				moveDirty = false;
				requestMove();
			}
		});
}

function finishGesture(dragged) {
	const current = gesture;
	gesture = null;
	dragging = false;
	document.body.classList.remove("dragging");
	if (current?.target?.hasPointerCapture?.(current.pointerId)) {
		try {
			current.target.releasePointerCapture(current.pointerId);
		} catch {
			// Already released.
		}
	}
	if (dragged) {
		suppressClickUntil = performance.now() + 350;
		void invoke("bubble_drag_end").catch(() => {});
	}
}

document.addEventListener("pointerdown", (event) => {
	if (event.button !== 0 || !event.isPrimary) return;
	if (performance.now() < suppressClickUntil) return;
	let anchor;
	if (
		(phase === "breath" || phase === "grow") &&
		Math.hypot(event.clientX - miniAt.x, event.clientY - miniAt.y) <= MINI_HIT
	) {
		anchor = "mini";
	} else if (phase === "shown" && event.target instanceof Element) {
		if (!event.target.closest("#cards")) return;
		if (
			event.target.closest(
				"button, a, input, textarea, select, [contenteditable], [role='button'], #more, #more-menu, .snooze-pop, pre, code",
			)
		) {
			return;
		}
		const cardsRect = cardsEl.getBoundingClientRect();
		if (event.clientX - cardsRect.left >= cardsEl.clientWidth) return;
		anchor = "body";
	} else {
		return;
	}
	gesture = {
		pointerId: event.pointerId,
		startX: event.clientX,
		startY: event.clientY,
		anchor,
		target: event.target,
	};
});

document.addEventListener("pointermove", (event) => {
	if (!gesture || event.pointerId !== gesture.pointerId) return;
	if (!dragging) {
		if (Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) < DRAG_SLOP) return;
		dragging = true;
		document.body.classList.add("dragging");
		gesture.target.setPointerCapture?.(gesture.pointerId);
		void invoke("bubble_drag_start", { x: gesture.startX, y: gesture.startY, anchor: gesture.anchor })
			.then(() => requestMove())
			.catch(() => finishGesture(false));
		return;
	}
	if (event.buttons === 0) {
		finishGesture(true);
		return;
	}
	requestMove();
});

document.addEventListener("pointerup", (event) => {
	if (!gesture || event.pointerId !== gesture.pointerId) return;
	finishGesture(dragging);
});
document.addEventListener("pointercancel", (event) => {
	if (!gesture || event.pointerId !== gesture.pointerId) return;
	finishGesture(dragging);
});
document.addEventListener("lostpointercapture", (event) => {
	if (!gesture || event.pointerId !== gesture.pointerId) return;
	finishGesture(dragging);
});

document.addEventListener(
	"click",
	(event) => {
		if (performance.now() < suppressClickUntil) {
			event.preventDefault();
			event.stopPropagation();
		}
	},
	true,
);

document.addEventListener("dragstart", (event) => event.preventDefault());

// Double-click the mini bubble: skip this batch. Clear the notification mark so the next poll
// offers it again, then hide; the pending grow aborts on the generation bump.
document.addEventListener("dblclick", (event) => {
	if (performance.now() < suppressClickUntil) return;
	if (phase !== "breath" && phase !== "grow") return;
	event.preventDefault();
	const ids = [...new Set([...cards.values()].flatMap((card) => card.ids))];
	void invoke("bubble_close");
	if (ids.length > 0) void ton("skip", ...ids).catch(() => undefined);
});

document.addEventListener("keydown", (event) => {
	const key = event.key;
	if (key === "PageUp" || key === "PageDown" || key === "Home" || key === "End") {
		if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
		const tag = event.target?.tagName;
		if (tag === "INPUT" || tag === "TEXTAREA" || event.target?.isContentEditable) return;
		if (!cardsEl.classList.contains("scrollable")) return;
		event.preventDefault();
		if (key === "Home" || key === "End") scrollCardsTo(key === "Home" ? 0 : cardsEl.scrollHeight);
		else scrollCardsBy(key === "PageDown" ? 1 : -1);
		return;
	}
	if (key !== "Escape") return;
	if (!moreMenuEl.hidden) setMoreMenu(false);
	else void ackAllLater();
});

await listen("bubble-update", () => void refresh());
await listen("assistant-state", () => void refreshGeneratedPortrait());
await refresh();
