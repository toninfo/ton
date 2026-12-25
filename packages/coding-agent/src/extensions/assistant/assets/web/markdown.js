// Minimal, safe Markdown renderer for chat bubbles. It never injects raw HTML: every text node
// comes from textContent, and links only allow http(s)/mailto URLs. Supports the subset agents
// actually emit: headings, paragraphs, line breaks, bold/italic/strike, inline code, fenced
// code, pipe tables, lists, blockquotes, horizontal rules and links.

const LIST_RE = /^(\s*)([-+*]|\d+[.)])(?:[ \t]+(.*))?$/;
const BLOCK_START_RE = /^\s{0,3}(?:#{1,6}[ \t]+|```|~~~|>|(?:[-*+][ \t]+|\d+[.)][ \t]+))/;

function indentWidth(value) {
	const spaces = value.replace(/\t/g, "    ");
	return spaces.length;
}

function leadingIndent(value) {
	return indentWidth(/^\s*/.exec(String(value))?.[0] ?? "");
}

function escapeRegex(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function safeUrl(raw) {
	const value = String(raw ?? "").trim();
	if (!value) return "";
	if (/^(https?:|mailto:)/i.test(value)) return value;
	return "";
}

function isHr(line) {
	return /^\s{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
}

function isTableDelimiterRow(line) {
	if (!line.includes("-")) return false;
	const cells = splitTableRow(line);
	return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function splitTableRow(line) {
	let value = line.trim();
	if (value.startsWith("|")) value = value.slice(1);
	if (value.endsWith("|") && !value.endsWith("\\|")) value = value.slice(0, -1);
	const cells = [];
	let current = "";
	let inCode = false;
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		if (char === "\\" && value[i + 1] === "|") {
			current += "|";
			i++;
			continue;
		}
		if (char === "`") {
			inCode = !inCode;
			current += char;
			continue;
		}
		if (char === "|" && !inCode) {
			cells.push(current.trim());
			current = "";
			continue;
		}
		current += char;
	}
	cells.push(current.trim());
	return cells;
}

function alignmentOf(cell) {
	const value = cell.trim();
	const left = value.startsWith(":");
	const right = value.endsWith(":");
	if (left && right) return "center";
	if (right) return "right";
	if (left) return "left";
	return "";
}

function isBlockStart(lines, index) {
	const line = lines[index];
	if (!line.trim()) return true;
	if (BLOCK_START_RE.test(line)) return true;
	if (isHr(line)) return true;
	if (index + 1 < lines.length && line.includes("|") && isTableDelimiterRow(lines[index + 1])) return true;
	const list = LIST_RE.exec(line);
	return Boolean(list && indentWidth(list[1]) <= 3);
}

function findBacktickRun(value, start, length) {
	for (let i = start; i < value.length; i++) {
		if (value[i] !== "`") continue;
		let run = 0;
		while (value[i + run] === "`") run++;
		if (run === length) return i;
		i += run - 1;
	}
	return -1;
}

function findClosingToken(value, start, token, allowNewline = false) {
	for (let i = start; i <= value.length - token.length; i++) {
		if (!allowNewline && value[i] === "\n") return -1;
		if (value.startsWith(token, i)) {
			if (token.startsWith("_") && /[A-Za-z0-9]/.test(value[i + token.length] ?? "")) continue;
			return i;
		}
	}
	return -1;
}

function findClosingBracket(value, start) {
	let depth = 0;
	for (let i = start; i < value.length; i++) {
		if (value[i] === "\\") {
			i++;
			continue;
		}
		if (value[i] === "[") depth++;
		else if (value[i] === "]" && --depth === 0) return i;
	}
	return -1;
}

function findSingleEmphasisClose(value, start, marker) {
	for (let i = start; i < value.length; i++) {
		if (value[i] === "\n") return -1;
		if (value[i] !== marker) continue;
		if (value[i - 1] === marker || value[i + 1] === marker) continue;
		if (/\s/.test(value[i - 1] ?? "")) continue;
		if (marker === "_" && /[A-Za-z0-9]/.test(value[i + 1] ?? "")) continue;
		return i;
	}
	return -1;
}

function appendLink(parent, label, rawUrl, doc) {
	const url = safeUrl(rawUrl);
	if (!url) {
		appendInline(parent, label, doc);
		return false;
	}
	const link = doc.createElement("a");
	link.href = url;
	link.target = "_blank";
	link.rel = "noopener noreferrer";
	link.referrerPolicy = "no-referrer";
	appendInline(link, label, doc);
	parent.appendChild(link);
	return true;
}

function appendInline(parent, text, doc) {
	const value = String(text ?? "");
	let buffer = "";
	const flush = () => {
		if (!buffer) return;
		parent.appendChild(doc.createTextNode(buffer));
		buffer = "";
	};
	let i = 0;
	while (i < value.length) {
		const char = value[i];
		if (char === "\n") {
			flush();
			parent.appendChild(doc.createElement("br"));
			i++;
			continue;
		}
		if (char === "\\" && i + 1 < value.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(value[i + 1])) {
			buffer += value[i + 1];
			i += 2;
			continue;
		}
		if (char === "`") {
			let run = 0;
			while (value[i + run] === "`") run++;
			const close = findBacktickRun(value, i + run, run);
			if (close !== -1) {
				flush();
				const code = doc.createElement("code");
				let content = value.slice(i + run, close);
				if (content.startsWith(" ") && content.endsWith(" ") && content.trim().length > 0) {
					content = content.slice(1, -1);
				}
				code.textContent = content;
				parent.appendChild(code);
				i = close + run;
				continue;
			}
		}
		if ((char === "h" || char === "H") && /^https?:\/\//i.test(value.slice(i, i + 8))) {
			let end = i;
			while (end < value.length && !/[\s<>()[\]{}]/.test(value[end])) end++;
			const url = value.slice(i, end).replace(/[.,;:!?]+$/, "");
			if (url.length > 8) {
				flush();
				const link = doc.createElement("a");
				link.href = url;
				link.target = "_blank";
				link.rel = "noopener noreferrer";
				link.referrerPolicy = "no-referrer";
				link.textContent = url;
				parent.appendChild(link);
				i += url.length;
				continue;
			}
		}
		if (char === "!" && value[i + 1] === "[") {
			const close = findClosingBracket(value, i + 1);
			if (close !== -1 && value[close + 1] === "(") {
				const end = value.indexOf(")", close + 2);
				if (end !== -1) {
					const label = value.slice(i + 2, close);
					flush();
					const span = doc.createElement("span");
					span.className = "md-image-alt";
					span.textContent = label;
					parent.appendChild(span);
					i = end + 1;
					continue;
				}
			}
		}
		if (char === "[") {
			const close = findClosingBracket(value, i);
			if (close !== -1 && value[close + 1] === "(") {
				const end = value.indexOf(")", close + 2);
				if (end !== -1) {
					const label = value.slice(i + 1, close);
					const rawUrl = value.slice(close + 2, end).trim();
					if (safeUrl(rawUrl) && label) {
						flush();
						appendLink(parent, label, rawUrl, doc);
						i = end + 1;
						continue;
					}
				}
			}
		}
		if (value.startsWith("***", i) || value.startsWith("___", i)) {
			const token = value.slice(i, i + 3);
			if (token === "___" && /[A-Za-z0-9]/.test(value[i - 1] ?? "")) {
				buffer += char;
				i++;
				continue;
			}
			const close = findClosingToken(value, i + 3, token);
			if (close !== -1) {
				flush();
				const strong = doc.createElement("strong");
				const em = doc.createElement("em");
				appendInline(em, value.slice(i + 3, close), doc);
				strong.appendChild(em);
				parent.appendChild(strong);
				i = close + 3;
				continue;
			}
		}
		if (value.startsWith("**", i) || value.startsWith("__", i)) {
			const token = value.slice(i, i + 2);
			if (token === "__" && /[A-Za-z0-9]/.test(value[i - 1] ?? "")) {
				buffer += char;
				i++;
				continue;
			}
			const close = findClosingToken(value, i + 2, token);
			if (close !== -1 && close > i + 2) {
				flush();
				const strong = doc.createElement("strong");
				appendInline(strong, value.slice(i + 2, close), doc);
				parent.appendChild(strong);
				i = close + 2;
				continue;
			}
		}
		if (value.startsWith("~~", i)) {
			const close = findClosingToken(value, i + 2, "~~");
			if (close !== -1 && close > i + 2) {
				flush();
				const del = doc.createElement("del");
				appendInline(del, value.slice(i + 2, close), doc);
				parent.appendChild(del);
				i = close + 2;
				continue;
			}
		}
		if (char === "*" || char === "_") {
			const prev = value[i - 1] ?? "";
			const next = value[i + 1] ?? "";
			const blocked = char === "_" && /[A-Za-z0-9]/.test(prev);
			if (!blocked && next && !/\s/.test(next)) {
				const close = findSingleEmphasisClose(value, i + 1, char);
				if (close !== -1) {
					flush();
					const em = doc.createElement("em");
					appendInline(em, value.slice(i + 1, close), doc);
					parent.appendChild(em);
					i = close + 1;
					continue;
				}
			}
		}
		buffer += char;
		i++;
	}
	flush();
}

function parseList(lines, start, doc) {
	const first = LIST_RE.exec(lines[start]);
	const baseIndent = indentWidth(first[1]);
	const ordered = /^\d/.test(first[2]);
	const list = doc.createElement(ordered ? "ol" : "ul");
	const startNumber = Number.parseInt(first[2], 10);
	if (ordered && Number.isFinite(startNumber) && startNumber !== 1) list.setAttribute("start", String(startNumber));
	let i = start;
	let current = null;
	while (i < lines.length) {
		const line = lines[i];
		if (!line.trim()) {
			let j = i + 1;
			while (j < lines.length && !lines[j].trim()) j++;
			if (j >= lines.length) {
				i = j;
				break;
			}
			const nextLine = lines[j];
			const nextMatch = LIST_RE.exec(nextLine);
			const nextIndent = leadingIndent(nextLine);
			if (current && ((nextMatch && indentWidth(nextMatch[1]) >= baseIndent) || nextIndent > baseIndent)) {
				i = j;
				continue;
			}
			break;
		}
		const match = LIST_RE.exec(line);
		const indent = leadingIndent(line);
		if (match) {
			const itemIndent = indentWidth(match[1]);
			const itemOrdered = /^\d/.test(match[2]);
			if (itemIndent < baseIndent) break;
			if (itemIndent > baseIndent) {
				if (!current) break;
				if (itemIndent >= baseIndent + 2) {
					const nested = parseList(lines, i, doc);
					if (nested.next <= i) break;
					current.appendChild(nested.node);
					i = nested.next;
					continue;
				}
				break;
			}
			if (itemOrdered !== ordered) break;
			current = doc.createElement("li");
			list.appendChild(current);
			appendInline(current, match[3] ?? "", doc);
			i++;
			continue;
		}
		if (current && indent > baseIndent) {
			current.appendChild(doc.createElement("br"));
			appendInline(current, line.trim(), doc);
			i++;
			continue;
		}
		break;
	}
	return { node: list, next: i };
}

/**
 * Render Markdown into a DocumentFragment. `doc` is injectable for tests and recursion; production
 * uses the page's `document`.
 */
export function renderMarkdown(source, doc = document) {
	const fragment = doc.createDocumentFragment();
	const lines = String(source ?? "")
		.replace(/\r\n?/g, "\n")
		.split("\n");
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		if (!line.trim()) {
			i++;
			continue;
		}
		const fence = /^\s{0,3}(```+|~~~+)[ \t]*([\w+#.-]*)[ \t]*$/.exec(line);
		if (fence) {
			const fenceChar = fence[1][0];
			const fenceLength = fence[1].length;
			const closeRe = new RegExp(`^\\s*${escapeRegex(fenceChar)}{${fenceLength},}\\s*$`);
			const codeLines = [];
			i++;
			while (i < lines.length) {
				if (closeRe.test(lines[i])) {
					i++;
					break;
				}
				codeLines.push(lines[i]);
				i++;
			}
			const pre = doc.createElement("pre");
			pre.className = "md-code";
			const code = doc.createElement("code");
			if (fence[2]) code.className = `language-${fence[2]}`;
			code.textContent = codeLines.join("\n");
			pre.appendChild(code);
			fragment.appendChild(pre);
			continue;
		}
		const heading = /^\s{0,3}(#{1,6})[ \t]+(.*?)\s*#*\s*$/.exec(line);
		if (heading) {
			const node = doc.createElement(`h${heading[1].length}`);
			appendInline(node, heading[2], doc);
			fragment.appendChild(node);
			i++;
			continue;
		}
		if (isHr(line)) {
			fragment.appendChild(doc.createElement("hr"));
			i++;
			continue;
		}
		if (/^\s{0,3}>/.test(line)) {
			const quoteLines = [];
			while (i < lines.length) {
				if (/^\s{0,3}>/.test(lines[i])) {
					quoteLines.push(lines[i].replace(/^\s{0,3}>[ \t]?/, ""));
					i++;
				} else if (lines[i].trim() && !isBlockStart(lines, i)) {
					quoteLines.push(lines[i]);
					i++;
				} else {
					break;
				}
			}
			const quote = doc.createElement("blockquote");
			quote.appendChild(renderMarkdown(quoteLines.join("\n"), doc));
			fragment.appendChild(quote);
			continue;
		}
		if (i + 1 < lines.length && line.includes("|") && isTableDelimiterRow(lines[i + 1])) {
			const header = splitTableRow(line);
			const delimiter = splitTableRow(lines[i + 1]);
			if (header.length > 0 && header.length === delimiter.length) {
				const table = doc.createElement("table");
				const thead = doc.createElement("thead");
				const headRow = doc.createElement("tr");
				const aligns = delimiter.map(alignmentOf);
				for (let column = 0; column < header.length; column++) {
					const th = doc.createElement("th");
					if (aligns[column]) th.className = `md-align-${aligns[column]}`;
					appendInline(th, header[column], doc);
					headRow.appendChild(th);
				}
				thead.appendChild(headRow);
				table.appendChild(thead);
				i += 2;
				const tbody = doc.createElement("tbody");
				while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
					const cells = splitTableRow(lines[i]);
					if (cells.length === 0) break;
					const row = doc.createElement("tr");
					for (let column = 0; column < header.length; column++) {
						const td = doc.createElement("td");
						if (aligns[column]) td.className = `md-align-${aligns[column]}`;
						appendInline(td, cells[column] ?? "", doc);
						row.appendChild(td);
					}
					tbody.appendChild(row);
					i++;
				}
				if (tbody.childNodes.length > 0) table.appendChild(tbody);
				const wrap = doc.createElement("div");
				wrap.className = "md-table-wrap";
				wrap.appendChild(table);
				fragment.appendChild(wrap);
				continue;
			}
		}
		const listMatch = LIST_RE.exec(line);
		if (listMatch && indentWidth(listMatch[1]) <= 3) {
			const list = parseList(lines, i, doc);
			fragment.appendChild(list.node);
			i = list.next;
			continue;
		}
		const paragraph = [];
		while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
			paragraph.push(lines[i].trim());
			i++;
		}
		if (paragraph.length === 0) {
			paragraph.push(line.trim());
			i++;
		}
		const p = doc.createElement("p");
		appendInline(p, paragraph.join("\n"), doc);
		fragment.appendChild(p);
	}
	return fragment;
}
