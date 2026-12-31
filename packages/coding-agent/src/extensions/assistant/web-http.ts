/**
 * Local LAN web gateway for Shui on iPhone:
 * - HTTPS server for the installable PWA, JSON API, SSE updates and Web Push subscriptions.
 * - Plain HTTP bootstrap server that only serves the local CA profile and setup instructions.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import { getPackageDir } from "../../config.ts";
import { tonCommand } from "../../utils/ton-command.ts";
import { toOutput } from "../time.ts";
import {
	type ChatMessage,
	cancelChatTask,
	chatHistory,
	chatUnread,
	deleteChatMessage,
	feedbackContextForMessage,
	loadChatMessages,
	markChatRead,
	reconcileStaleChatTasks,
	recoverInterruptedChatTurns,
	searchChatMessages,
	sendChatMessage,
} from "./chat.ts";
import {
	CHAT_ATTACHMENT_MAX_BYTES,
	CHAT_ATTACHMENT_MAX_COUNT,
	loadChatAttachment,
	openChatAttachment,
	saveChatAttachment,
} from "./chat-files.ts";
import { readChatProgress, requestChatCancel } from "./chat-progress.ts";
import {
	clearChatQueue,
	editChatQueueItem,
	enqueueChatQueue,
	kickChatQueue,
	removeChatQueueItem,
} from "./chat-queue.ts";
import { submitUserChatMessage } from "./chat-submit.ts";
import { isPrivateIPv4 } from "./lan.ts";
import {
	appendMomentReply,
	likeMoment,
	loadMomentState,
	momentHistoryPage,
	momentImageDataUrl,
	momentImagePath,
	momentThumbDataUrl,
} from "./moment.ts";
import { getStateDbPath } from "./paths.ts";
import { portraitImagePath, portraitOverviewImagePath } from "./portrait.ts";
import { assistantName, shuiCoreFacts, workAgentName } from "./profile/core.ts";
import { readIdentity } from "./profile/identity.ts";
import { loadSelf } from "./self.ts";
import { AssistantError, AssistantService } from "./service.ts";
import { loadSettings } from "./settings.ts";
import { enqueueFeedbackReview, retryFailedFeedback } from "./shui-feedback.ts";
import { AssistantStore } from "./store.ts";
import { assistantIsWorking } from "./support-mcp.ts";
import { isRecord } from "./util.ts";
import { isFlowUpdateItem } from "./view.ts";
import {
	authenticateWebToken,
	clearSessionCookie,
	loadWebConfig,
	pairWebDevice,
	parseCookies,
	publicWebDevice,
	removePushEndpointEverywhere,
	removePushSubscription,
	saveWebConfig,
	sessionCookie,
	updateDevicePushSubscriptions,
	WEB_API_VERSION,
	WEB_SESSION_COOKIE,
	type WebDevice,
	type WebPushSubscriptionRecord,
	webHttpsUrls,
} from "./web-config.ts";
import { fromBase64url, loadOrCreateVapid, sendWebPush, type VapidKeys, type WebPushResult } from "./web-push.ts";
import { ensureWebTls } from "./web-tls.ts";

const MAX_BODY_BYTES = 1024 * 1024;
const PAIR_ATTEMPT_LIMIT = 12;
const PAIR_ATTEMPT_WINDOW_MS = 10 * 60_000;
const SSE_HEARTBEAT_MS = 20_000;

interface StaticAsset {
	file: string;
	type: string;
	cache: string;
}

const STATIC_ASSETS: Record<string, StaticAsset> = {
	"/": { file: "index.html", type: "text/html; charset=utf-8", cache: "no-store" },
	"/index.html": { file: "index.html", type: "text/html; charset=utf-8", cache: "no-store" },
	"/app.js": { file: "app.js", type: "text/javascript; charset=utf-8", cache: "no-store" },
	"/markdown.js": { file: "markdown.js", type: "text/javascript; charset=utf-8", cache: "no-store" },
	"/app.css": { file: "app.css", type: "text/css; charset=utf-8", cache: "no-store" },
	"/sw.js": { file: "sw.js", type: "text/javascript; charset=utf-8", cache: "no-cache" },
	"/manifest.webmanifest": {
		file: "manifest.webmanifest",
		type: "application/manifest+json; charset=utf-8",
		cache: "no-cache",
	},
	"/icon-192.png": { file: "icon-192.png", type: "image/png", cache: "public, max-age=3600" },
	"/icon-512.png": { file: "icon-512.png", type: "image/png", cache: "public, max-age=3600" },
	"/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png", cache: "public, max-age=3600" },
};

const SECURITY_HEADERS: Record<string, string> = {
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"X-Frame-Options": "DENY",
	"Content-Security-Policy":
		"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
};

export interface WebServerOptions {
	agentDir: string;
	host?: string;
	port?: number;
	bootstrapPort?: number;
	watchIntervalMs?: number;
	sendChat?: typeof sendChatMessage;
	sendPush?: typeof sendWebPush;
	spawnMomentReply?: (agentDir: string, momentId: string) => void;
	now?: () => Date;
}

export interface WebServerHandle {
	host: string;
	port: number;
	bootstrapPort: number;
	close(): Promise<void>;
}

function securityHeaders(response: ServerResponse): void {
	for (const [key, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(key, value);
}

function sendJson(
	response: ServerResponse,
	status: number,
	value: unknown,
	extraHeaders: Record<string, string> = {},
): void {
	const body = JSON.stringify(value);
	securityHeaders(response);
	response.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
		"Cache-Control": "no-store",
		...extraHeaders,
	});
	response.end(body);
}

function sendText(response: ServerResponse, status: number, body: string, headers: Record<string, string>): void {
	securityHeaders(response);
	response.writeHead(status, {
		"Content-Type": "text/plain; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
		...headers,
	});
	response.end(body);
}

function sendBytes(response: ServerResponse, status: number, body: Buffer, headers: Record<string, string>): void {
	securityHeaders(response);
	response.writeHead(status, {
		"Content-Length": body.length,
		...headers,
	});
	response.end(body);
}

function hostWithoutPort(request: IncomingMessage): string {
	const host = request.headers.host ?? "";
	const bracket = host.startsWith("[") ? host.indexOf("]") : -1;
	if (bracket >= 0) return host.slice(0, bracket + 1);
	return host.includes(":") ? host.slice(0, host.indexOf(":")) : host || "localhost";
}

function remoteAllowed(remote: string | undefined): boolean {
	if (!remote) return true;
	const trimmed = remote.startsWith("::ffff:") ? remote.slice(7) : remote;
	if (trimmed === "::1" || trimmed.startsWith("127.")) return true;
	if (isPrivateIPv4(trimmed)) return true;
	const lower = trimmed.toLowerCase();
	if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) return true;
	return false;
}

function requestIsJson(request: IncomingMessage): boolean {
	const type = (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
	return type === "application/json";
}

async function readRawBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buffer.length;
		if (total > maxBytes) throw new Error("request too large");
		chunks.push(buffer);
	}
	return Buffer.concat(chunks);
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
	const raw = (await readRawBody(request, MAX_BODY_BYTES)).toString("utf8");
	if (!raw) return {};
	return JSON.parse(raw) as unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** Running assistant work items shown alongside chat background tasks on the phone. */
function runningAssistantTasks(agentDir: string): Array<Record<string, unknown>> {
	if (!existsSync(getStateDbPath(agentDir))) return [];
	const store = AssistantStore.open(agentDir);
	try {
		return store
			.listByStates(["working"])
			.filter((item) => !isFlowUpdateItem(item))
			.map((item) => ({
				id: item.id,
				at: toOutput(item.first_seen_at) ?? item.first_seen_at,
				kind: "work",
				status: "running",
				executor: "work",
				started_at: toOutput(item.reported_at ?? item.first_seen_at) ?? item.reported_at ?? item.first_seen_at,
				user_text: item.title,
				agent: workAgentName(agentDir),
				source: "assistant",
			}));
	} finally {
		store.close();
	}
}

function resolveWebAsset(file: string): string | undefined {
	const root = getPackageDir();
	for (const dir of ["dist", "src"]) {
		const base = resolve(root, dir, "extensions", "assistant", "assets", "web");
		const path = resolve(base, file);
		if (path !== base && !path.startsWith(`${base}${sep}`)) continue;
		if (existsSync(path)) return path;
	}
	return undefined;
}

function firstSentences(text: string, max = 3): string {
	const clean = String(text || "")
		.replace(/\s+/g, " ")
		.trim();
	if (!clean) return "";
	const sentences = clean.match(/[^。！？!?]+[。！？!?]?/g) || [];
	return sentences.slice(0, max).join("").trim();
}

function identityWho(identityText: string): string {
	const lines: string[] = [];
	let section = "";
	for (const raw of identityText.split(/\r?\n/)) {
		const line = raw.trim();
		const heading = /^##\s+(.+?)\s*$/.exec(line);
		if (heading) {
			section = heading[1] ?? "";
			continue;
		}
		if (!line || section !== "我是谁") continue;
		const cleaned = line.replace(/^-\s+|^\d+\.\s+/, "").trim();
		if (cleaned) lines.push(cleaned);
	}
	return lines.join(" ").replace(/\s+/g, " ").trim();
}

function profileCard(agentDir: string): { name: string; role: string; intro: string } {
	const facts = shuiCoreFacts(agentDir);
	const self = loadSelf(agentDir);
	const who = identityWho(readIdentity(agentDir).text);
	const roleMatch = who.match(/的(私人特助|特助|助理)/) || who.match(/(私人特助|特助)/);
	const intro = self?.intro?.trim() || firstSentences(self?.narrative ?? "") || who;
	return {
		name: assistantName(agentDir),
		role: roleMatch?.[1] || facts.role || "特助",
		intro,
	};
}

function profileImageFile(agentDir: string): string | undefined {
	for (const path of [momentImagePath(agentDir), portraitOverviewImagePath(agentDir), portraitImagePath(agentDir)]) {
		if (existsSync(path)) return path;
	}
	return undefined;
}

function fileVersion(path: string | undefined): string {
	if (!path) return "";
	try {
		const stat = statSync(path);
		return `${Math.round(stat.mtimeMs)}-${stat.size}`;
	} catch {
		return "";
	}
}

function profileMomentView(
	item: Awaited<ReturnType<typeof momentHistoryPage>>["items"][number],
): Record<string, unknown> {
	return {
		id: item.id,
		at: item.at,
		duty: item.duty,
		activity: item.activity,
		mood: item.mood,
		narrative: item.narrative,
		is_current: item.is_current,
		non_factual: true,
		disclaimer: "形象日记 · 非事实自述（不代表真实做过或已发出的工作）",
		image_url: item.image ? `/api/profile/moment-image?id=${encodeURIComponent(item.id)}` : null,
		replies: item.replies ?? [],
		likes: item.likes ?? 0,
		pending: Boolean(item.pending),
	};
}

async function profileMomentsPage(agentDir: string, limit: number, offset: number) {
	try {
		const page = await momentHistoryPage(agentDir, { limit, offset });
		return {
			moments: page.items.map(profileMomentView),
			total: page.total,
			limit: page.limit,
			offset: page.offset,
			hasMore: page.has_more,
		};
	} catch {
		return { moments: [], total: 0, limit, offset, hasMore: false };
	}
}

function spawnMomentReplyProcess(agentDir: string, momentId: string): void {
	const [command, ...prefix] = tonCommand();
	if (!command) throw new Error("cannot locate the ton CLI entry");
	const child = spawn(command, [...prefix, "assistant", "moment", "reply-shui", "--id", momentId, "--json"], {
		detached: true,
		windowsHide: true,
		stdio: "ignore",
		env: { ...process.env, TON_CODING_AGENT_DIR: agentDir },
	});
	child.unref();
}

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function bootstrapPage(agentDir: string, httpsUrls: string[]): string {
	const caUrl = "/Shui-Local-CA.mobileconfig";
	const links = httpsUrls.map((url) => `<li><a href="${escapeHtml(url)}">${escapeHtml(url)}</a></li>`).join("");
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(assistantName(agentDir))} · 手机访问设置</title>
</head>
<style>
:root{color-scheme:light dark;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif}
body{margin:0;padding:24px 18px 40px;line-height:1.6;max-width:620px;margin:0 auto;background:#f7f5f2;color:#222}
h1{font-size:22px;margin:0 0 12px}h2{font-size:16px;margin:24px 0 8px}
p,li{font-size:15px}.button{display:inline-block;margin:10px 0 18px;padding:12px 18px;border-radius:12px;background:#c85c6a;color:#fff;text-decoration:none;font-weight:600}
ol{padding-left:20px}code{background:rgba(0,0,0,.06);padding:2px 5px;border-radius:5px;word-break:break-all}
.url{word-break:break-all}@media (prefers-color-scheme:dark){body{background:#17191d;color:#eee}code{background:rgba(255,255,255,.12)}}
</style>
</head>
<body>
<h1>${escapeHtml(assistantName(agentDir))} · iPhone 访问设置</h1>
<p>仅在你家/局域网内使用。按下面顺序操作一次，之后直接点主屏幕图标即可。</p>
<h2>1. 安装本地 HTTPS 证书</h2>
<p><a class="button" href="${caUrl}">下载 Shui Local CA 描述文件</a> <a class="button" href="/Shui-Local-CA.crt">下载证书文件 (.crt)</a></p>
<ol>
<li>下载后打开 <b>设置 → 通用 → VPN与设备管理</b>，安装 <b>Shui Local CA</b> 描述文件。</li>
<li>再打开 <b>设置 → 通用 → 关于本机 → 证书信任设置</b>，开启 <b>Shui Local CA</b> 的完全信任。</li>
</ol>
<h2>2. 打开聊天地址并添加到主屏幕</h2>
<ul class="url">${links}</ul>
<p>用 Safari 打开上面的 HTTPS 地址，选择 <b>分享 → 添加到主屏幕</b>。锁屏通知只能从主屏幕图标打开后开启。</p>
<h2>3. 生成配对码</h2>
<p>在电脑终端执行 <code>ton assistant web pair</code>，把显示的配对码输入手机页面即可。</p>
<p>如果 HTTPS 地址打不开，请确认手机和这台电脑在同一个局域网，并且已开启证书完全信任。</p>
</body>
</html>`;
}

export async function startWebServer(
	agentDir: string,
	options: Omit<WebServerOptions, "agentDir"> = {},
): Promise<WebServerHandle> {
	const config = loadWebConfig(agentDir);
	const host = options.host ?? config.host;
	const port = options.port ?? config.port;
	const bootstrapPort = options.bootstrapPort ?? config.bootstrapPort;
	const tls = ensureWebTls(agentDir);
	const vapid = loadOrCreateVapid(agentDir);
	const now = options.now ?? (() => new Date());
	const sendChat = options.sendChat ?? sendChatMessage;
	const sendPush = options.sendPush ?? sendWebPush;
	const spawnMomentReply = options.spawnMomentReply ?? spawnMomentReplyProcess;
	const watchIntervalMs = Math.max(100, options.watchIntervalMs ?? 700);
	const sseClients = new Set<ServerResponse>();
	const pairAttempts = new Map<string, { count: number; resetAt: number }>();
	const presence = new Map<string, number>();
	const PRESENCE_TTL_MS = 75_000;

	const currentAssistantName = () => assistantName(agentDir);
	const currentWorkAgentName = () => workAgentName(agentDir);
	const currentFullAuto = () => loadSettings(agentDir).settings.fullAuto === true;

	function broadcastUpdate(): void {
		const payload = `event: update\ndata: ${JSON.stringify({ at: now().toISOString() })}\n\n`;
		for (const client of sseClients) {
			try {
				client.write(payload);
			} catch {
				sseClients.delete(client);
			}
		}
	}

	function authDevice(request: IncomingMessage): WebDevice | undefined {
		const cookies = parseCookies(request.headers.cookie);
		const token = cookies[WEB_SESSION_COOKIE] ?? "";
		const auth = authenticateWebToken(agentDir, token, now());
		return auth.ok ? auth.device : undefined;
	}

	function requireDevice(request: IncomingMessage, response: ServerResponse): WebDevice | undefined {
		const device = authDevice(request);
		if (!device) {
			sendJson(response, 401, { ok: false, error: "unauthorized" });
			return undefined;
		}
		return device;
	}

	function handleStatic(request: IncomingMessage, response: ServerResponse, pathname: string): boolean {
		if (request.method !== "GET" && request.method !== "HEAD") return false;
		const asset = STATIC_ASSETS[pathname];
		if (!asset) return false;
		const path = resolveWebAsset(asset.file);
		if (!path) {
			sendText(response, 404, "not found", { "Cache-Control": "no-store" });
			return true;
		}
		const body = readFileSync(path);
		securityHeaders(response);
		response.writeHead(200, {
			"Content-Type": asset.type,
			"Content-Length": body.length,
			"Cache-Control": asset.cache,
			...(asset.file === "sw.js" ? { "Service-Worker-Allowed": "/" } : {}),
		});
		if (request.method === "HEAD") response.end();
		else response.end(body);
		return true;
	}

	async function handleApi(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
		const pathname = url.pathname;
		if (request.method === "GET" && pathname === "/api/health") {
			sendJson(response, 200, {
				ok: true,
				name: "shui-web",
				api: WEB_API_VERSION,
				pid: process.pid,
			});
			return;
		}
		if (request.method === "POST" && pathname === "/api/pair") {
			if (!requestIsJson(request)) {
				sendJson(response, 415, { ok: false, error: "expected application/json" });
				return;
			}
			const remote = request.socket.remoteAddress ?? "unknown";
			const stamp = now().getTime();
			const attempt = pairAttempts.get(remote);
			if (attempt && attempt.resetAt > stamp && attempt.count >= PAIR_ATTEMPT_LIMIT) {
				sendJson(response, 429, { ok: false, error: "尝试次数过多，请稍后再试" });
				return;
			}
			if (!attempt || attempt.resetAt <= stamp) {
				pairAttempts.set(remote, { count: 0, resetAt: stamp + PAIR_ATTEMPT_WINDOW_MS });
			}
			const current = pairAttempts.get(remote);
			if (current) current.count += 1;
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const result = pairWebDevice(agentDir, { code: str(body.code), name: str(body.name) }, now());
			if (!result.ok) {
				sendJson(response, 401, { ok: false, error: result.error });
				return;
			}
			sendJson(
				response,
				200,
				{ ok: true, device: result.device, name: currentAssistantName(), work_agent_name: currentWorkAgentName() },
				{ "Set-Cookie": sessionCookie(result.token) },
			);
			return;
		}
		if (request.method === "GET" && pathname === "/api/me") {
			const device = requireDevice(request, response);
			if (!device) return;
			sendJson(response, 200, {
				ok: true,
				name: currentAssistantName(),
				work_agent_name: currentWorkAgentName(),
				full_auto: currentFullAuto(),
				device: publicWebDevice(device),
				working: assistantIsWorking(agentDir),
				api: WEB_API_VERSION,
			});
			return;
		}
		if (request.method === "GET" && pathname === "/api/profile") {
			const device = requireDevice(request, response);
			if (!device) return;
			const card = profileCard(agentDir);
			const imageFile = profileImageFile(agentDir);
			const limitRaw = Number(url.searchParams.get("limit") ?? "5");
			const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.floor(limitRaw))) : 5;
			const page = await profileMomentsPage(agentDir, limit, 0);
			sendJson(response, 200, {
				ok: true,
				...card,
				work_agent_name: currentWorkAgentName(),
				image_url: imageFile ? `/api/profile/image?v=${encodeURIComponent(fileVersion(imageFile))}` : null,
				moments: page.moments,
				moment: page.moments[0] ?? null,
				moments_total: page.total,
				moments_limit: page.limit,
				moments_offset: page.offset,
				moments_has_more: page.hasMore,
			});
			return;
		}
		if (request.method === "GET" && pathname === "/api/profile/moments") {
			const device = requireDevice(request, response);
			if (!device) return;
			const limitRaw = Number(url.searchParams.get("limit") ?? "5");
			const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.floor(limitRaw))) : 5;
			const offsetRaw = Number(url.searchParams.get("offset") ?? "0");
			const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
			const page = await profileMomentsPage(agentDir, limit, offset);
			sendJson(response, 200, {
				ok: true,
				items: page.moments,
				total: page.total,
				limit: page.limit,
				offset: page.offset,
				has_more: page.hasMore,
			});
			return;
		}
		if (request.method === "GET" && pathname === "/api/profile/moment-image") {
			const device = requireDevice(request, response);
			if (!device) return;
			const id = url.searchParams.get("id")?.trim() ?? "";
			if (!id) {
				sendText(response, 404, "not found", { "Cache-Control": "no-store" });
				return;
			}
			let dataUrl = momentThumbDataUrl(agentDir, id);
			if (!dataUrl) {
				const state = loadMomentState(agentDir);
				if (state?.id && state.id === id) dataUrl = momentImageDataUrl(agentDir);
			}
			const match = dataUrl ? /^data:([^;,]+);base64,([\s\S]+)$/.exec(dataUrl) : null;
			if (!match?.[1] || !match[2]) {
				sendText(response, 404, "not found", { "Cache-Control": "no-store" });
				return;
			}
			sendBytes(response, 200, Buffer.from(match[2], "base64"), {
				"Content-Type": match[1],
				"Cache-Control": "private, max-age=300",
			});
			return;
		}
		if (request.method === "GET" && pathname === "/api/profile/image") {
			const device = requireDevice(request, response);
			if (!device) return;
			const imageFile = profileImageFile(agentDir);
			if (!imageFile) {
				sendText(response, 404, "not found", { "Cache-Control": "no-store" });
				return;
			}
			sendBytes(response, 200, readFileSync(imageFile), {
				"Content-Type": "image/png",
				"Cache-Control": "no-store",
			});
			return;
		}
		if (request.method === "POST" && pathname === "/api/profile/moment/like") {
			const device = requireDevice(request, response);
			if (!device) return;
			if (!requestIsJson(request)) {
				sendJson(response, 415, { ok: false, error: "expected application/json" });
				return;
			}
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const momentId = str(body.id).trim();
			if (!momentId) {
				sendJson(response, 400, { ok: false, error: "缺少自述 id" });
				return;
			}
			try {
				const likes = await likeMoment(agentDir, momentId);
				sendJson(response, 200, { ok: true, id: momentId, likes });
			} catch (error) {
				sendJson(response, 400, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		if (request.method === "POST" && pathname === "/api/profile/moment/reply") {
			const device = requireDevice(request, response);
			if (!device) return;
			if (!requestIsJson(request)) {
				sendJson(response, 415, { ok: false, error: "expected application/json" });
				return;
			}
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const momentId = str(body.id).trim();
			const textValue = str(body.text).trim();
			if (!momentId) {
				sendJson(response, 400, { ok: false, error: "缺少自述 id" });
				return;
			}
			if (!textValue) {
				sendJson(response, 400, { ok: false, error: "回复不能为空" });
				return;
			}
			if ([...textValue].length > 1000) {
				sendJson(response, 400, { ok: false, error: "回复太长" });
				return;
			}
			try {
				const reply = await appendMomentReply(agentDir, momentId, "user", textValue, now());
				try {
					spawnMomentReply(agentDir, momentId);
				} catch (error) {
					console.error(`[web] moment reply spawn failed: ${error instanceof Error ? error.message : error}`);
				}
				sendJson(response, 200, { ok: true, moment_id: momentId, reply });
			} catch (error) {
				sendJson(response, 400, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		if (request.method === "GET" && pathname === "/api/search") {
			const device = requireDevice(request, response);
			if (!device) return;
			const query = str(url.searchParams.get("query")).trim();
			if (!query) {
				sendJson(response, 400, { ok: false, error: "搜索内容不能为空" });
				return;
			}
			if ([...query].length > 100) {
				sendJson(response, 400, { ok: false, error: "搜索内容太长" });
				return;
			}
			const limitRaw = Number(url.searchParams.get("limit") ?? "100");
			const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 100;
			const result = searchChatMessages(agentDir, { query, limit });
			sendJson(response, 200, { ok: true, ...result });
			return;
		}
		if (request.method === "POST" && pathname === "/api/presence") {
			const device = requireDevice(request, response);
			if (!device) return;
			if (!requestIsJson(request)) {
				sendJson(response, 415, { ok: false, error: "expected application/json" });
				return;
			}
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const active = body.active === true;
			if (active) presence.set(device.id, now().getTime() + PRESENCE_TTL_MS);
			else presence.delete(device.id);
			sendJson(response, 200, { ok: true, active });
			return;
		}
		if (request.method === "POST" && pathname === "/api/uploads") {
			const device = requireDevice(request, response);
			if (!device) return;
			let raw: Buffer;
			try {
				raw = await readRawBody(request, CHAT_ATTACHMENT_MAX_BYTES);
			} catch {
				sendJson(response, 413, { ok: false, error: "文件太大" });
				return;
			}
			if (raw.length === 0) {
				sendJson(response, 400, { ok: false, error: "文件为空" });
				return;
			}
			const name = str(url.searchParams.get("name")).trim() || "file";
			const mime = str(url.searchParams.get("type"));
			try {
				const attachment = saveChatAttachment(agentDir, {
					name,
					mime,
					data: raw,
					deviceId: device.id,
				});
				sendJson(response, 200, { ok: true, attachment });
			} catch (error) {
				sendJson(response, 400, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		if (request.method === "GET" && pathname.startsWith("/api/attachments/")) {
			const device = requireDevice(request, response);
			if (!device) return;
			let id = "";
			try {
				id = decodeURIComponent(pathname.slice("/api/attachments/".length));
			} catch {
				id = "";
			}
			const opened = openChatAttachment(agentDir, id, { deviceId: device.id });
			if (!opened) {
				sendText(response, 404, "not found", { "Cache-Control": "no-store" });
				return;
			}
			const disposition = opened.attachment.kind === "image" ? "inline" : "attachment";
			sendBytes(response, 200, readFileSync(opened.filePath), {
				"Content-Type": opened.attachment.mime,
				"Content-Disposition": `${disposition}; filename*=UTF-8''${encodeURIComponent(opened.attachment.name)}`,
				"Cache-Control": "private, max-age=3600",
			});
			return;
		}
		if (request.method === "GET" && pathname === "/api/history") {
			const device = requireDevice(request, response);
			if (!device) return;
			const limitRaw = Number(url.searchParams.get("limit") ?? "100");
			const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 100;
			const before = url.searchParams.get("before")?.trim() || undefined;
			const around = url.searchParams.get("around")?.trim() || undefined;
			await recoverInterruptedChatTurns(agentDir);
			await reconcileStaleChatTasks(agentDir, now());
			const history = chatHistory(agentDir, {
				limit,
				...(before ? { before } : {}),
				...(around ? { around } : {}),
				now: now(),
			});
			const assistantTasks = runningAssistantTasks(agentDir);
			sendJson(response, 200, {
				ok: true,
				name: currentAssistantName(),
				work_agent_name: currentWorkAgentName(),
				full_auto: currentFullAuto(),
				working: assistantIsWorking(agentDir),
				device: publicWebDevice(device),
				...history,
				tasks: [...assistantTasks, ...history.tasks],
			});
			return;
		}
		if (request.method === "POST" && pathname === "/api/messages") {
			const device = requireDevice(request, response);
			if (!device) return;
			if (!assistantIsWorking(agentDir)) {
				sendJson(response, 503, { ok: false, error: "助理未上班" });
				return;
			}
			if (!requestIsJson(request)) {
				sendJson(response, 415, { ok: false, error: "expected application/json" });
				return;
			}
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const text = str(body.text).trim();
			const questionId = str(body.questionId).trim().slice(0, 120);
			const rawAttachments = Array.isArray(body.attachments) ? body.attachments : [];
			if (rawAttachments.length > CHAT_ATTACHMENT_MAX_COUNT) {
				sendJson(response, 400, { ok: false, error: "附件太多" });
				return;
			}
			const attachments = [];
			for (const entry of rawAttachments) {
				const id = typeof entry === "string" ? entry.trim() : isRecord(entry) ? str(entry.id).trim() : "";
				const attachment = id ? loadChatAttachment(agentDir, id, { deviceId: device.id }) : undefined;
				if (!attachment) {
					sendJson(response, 400, { ok: false, error: "附件不存在" });
					return;
				}
				attachments.push(attachment);
			}
			const rawQuote = isRecord(body.quote) ? body.quote : null;
			const quoteText = rawQuote ? str(rawQuote.text).trim().slice(0, 800) : "";
			const quoteId = rawQuote ? str(rawQuote.id).trim().slice(0, 120) : "";
			const quote = quoteText
				? {
						...(quoteId ? { id: quoteId } : {}),
						author: rawQuote?.author === "shui" ? ("shui" as const) : ("user" as const),
						text: quoteText,
					}
				: undefined;
			if (!text && attachments.length === 0) {
				sendJson(response, 400, { ok: false, error: "消息不能为空" });
				return;
			}
			if ([...text].length > 2000) {
				sendJson(response, 400, { ok: false, error: "消息太长" });
				return;
			}
			try {
				const result = await submitUserChatMessage({
					agentDir,
					cwd: homedir(),
					text,
					attachments,
					...(questionId ? { questionId } : {}),
					...(quote ? { quote } : {}),
					now: now(),
					sendChat,
				});
				await pollChat();
				sendJson(response, 200, { ...result, ok: true });
			} catch (error) {
				sendJson(response, error instanceof AssistantError ? 400 : 500, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		if (request.method === "POST" && pathname.startsWith("/api/queue/")) {
			const device = requireDevice(request, response);
			if (!device) return;
			if (!requestIsJson(request)) {
				sendJson(response, 415, { ok: false, error: "expected application/json" });
				return;
			}
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const action = pathname.slice("/api/queue/".length);
			try {
				if (action === "add") {
					if (!assistantIsWorking(agentDir)) {
						sendJson(response, 503, { ok: false, error: "助理未上班" });
						return;
					}
					const text = str(body.text).trim();
					const questionId = str(body.questionId).trim().slice(0, 120);
					const rawAttachments = Array.isArray(body.attachments) ? body.attachments : [];
					if (rawAttachments.length > CHAT_ATTACHMENT_MAX_COUNT) {
						sendJson(response, 400, { ok: false, error: "附件太多" });
						return;
					}
					const attachments = [];
					for (const entry of rawAttachments) {
						const id = typeof entry === "string" ? entry.trim() : isRecord(entry) ? str(entry.id).trim() : "";
						const attachment = id ? loadChatAttachment(agentDir, id, { deviceId: device.id }) : undefined;
						if (!attachment) {
							sendJson(response, 400, { ok: false, error: "附件不存在" });
							return;
						}
						attachments.push(attachment);
					}
					const rawQuote = isRecord(body.quote) ? body.quote : null;
					const quoteText = rawQuote ? str(rawQuote.text).trim().slice(0, 800) : "";
					const quoteId = rawQuote ? str(rawQuote.id).trim().slice(0, 120) : "";
					const quote = quoteText
						? {
								...(quoteId ? { id: quoteId } : {}),
								author: rawQuote?.author === "shui" ? ("shui" as const) : ("user" as const),
								text: quoteText,
							}
						: undefined;
					if (!text && attachments.length === 0) {
						sendJson(response, 400, { ok: false, error: "消息不能为空" });
						return;
					}
					if ([...text].length > 2000) {
						sendJson(response, 400, { ok: false, error: "消息太长" });
						return;
					}
					const result = await enqueueChatQueue(agentDir, {
						text,
						...(attachments.length ? { attachments } : {}),
						...(questionId ? { questionId } : {}),
						...(quote ? { quote } : {}),
						now: now(),
					});
					kickChatQueue(agentDir);
					await pollChat();
					sendJson(response, 200, { ok: true, ...result });
					return;
				}
				if (action === "edit") {
					const id = str(body.id).trim();
					const result = await editChatQueueItem(agentDir, id, str(body.text));
					if (!result.ok) {
						sendJson(response, 404, { ok: false, error: "队列中没有这条消息" });
						return;
					}
					sendJson(response, 200, { ok: true, queue: result.queue });
					return;
				}
				if (action === "remove") {
					const result = await removeChatQueueItem(agentDir, str(body.id).trim());
					sendJson(response, 200, { ok: true, ...result });
					return;
				}
				if (action === "clear") {
					const result = await clearChatQueue(agentDir);
					sendJson(response, 200, { ok: true, ...result });
					return;
				}
				if (action === "kick") {
					kickChatQueue(agentDir);
					sendJson(response, 200, { ok: true });
					return;
				}
				sendJson(response, 404, { ok: false, error: "unknown queue action" });
			} catch (error) {
				sendJson(response, error instanceof AssistantError ? 400 : 500, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		if (request.method === "POST" && pathname === "/api/tasks/cancel") {
			const device = requireDevice(request, response);
			if (!device) return;
			if (!requestIsJson(request)) {
				sendJson(response, 415, { ok: false, error: "expected application/json" });
				return;
			}
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const id = str(body.id).trim();
			if (!id) {
				sendJson(response, 400, { ok: false, error: "缺少任务 id" });
				return;
			}
			const result = await cancelChatTask(agentDir, id, now());
			await pollChat();
			sendJson(response, 200, { ok: true, ...result });
			return;
		}
		if (request.method === "POST" && pathname === "/api/assistant/stop") {
			const device = requireDevice(request, response);
			if (!device) return;
			if (!requestIsJson(request)) {
				sendJson(response, 415, { ok: false, error: "expected application/json" });
				return;
			}
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const id = (str(body.id) || str(body.itemId)).trim();
			if (!id) {
				sendJson(response, 400, { ok: false, error: "缺少任务 id" });
				return;
			}
			const service = new AssistantService({ agentDir, cwd: homedir() });
			try {
				const result = await service.stop(id, now());
				await pollChat();
				sendJson(response, 200, { ok: true, ...result });
			} catch (error) {
				sendJson(response, error instanceof AssistantError ? 400 : 500, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			} finally {
				await service.close();
			}
			return;
		}
		if (request.method === "POST" && pathname === "/api/verify-decision") {
			const device = requireDevice(request, response);
			if (!device) return;
			if (!requestIsJson(request)) {
				sendJson(response, 415, { ok: false, error: "expected application/json" });
				return;
			}
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const itemId = (str(body.itemId) || str(body.id)).trim();
			const decision = str(body.decision).trim();
			if (!itemId || !["continue", "accept", "close"].includes(decision)) {
				sendJson(response, 400, { ok: false, error: "参数不正确" });
				return;
			}
			const service = new AssistantService({ agentDir, cwd: homedir() });
			try {
				const result = await service.resolveVerification(
					itemId,
					decision as "continue" | "accept" | "close",
					now(),
				);
				await pollChat();
				sendJson(response, 200, { ok: true, ...result });
			} catch (error) {
				sendJson(response, error instanceof AssistantError ? 400 : 500, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			} finally {
				await service.close();
			}
			return;
		}
		if (request.method === "POST" && pathname === "/api/messages/feedback") {
			const device = requireDevice(request, response);
			if (!device) return;
			if (!requestIsJson(request)) {
				sendJson(response, 415, { ok: false, error: "expected application/json" });
				return;
			}
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const id = str(body.id).trim();
			const message = id ? loadChatMessages(agentDir).find((entry) => entry.id === id) : undefined;
			if (!message) {
				sendJson(response, 404, { ok: false, error: "消息不存在" });
				return;
			}
			const feedback = (str(body.text) || str(body.reason)).trim();
			if (!feedback) {
				sendJson(response, 400, { ok: false, error: "缺少反馈原因" });
				return;
			}
			const entry = await enqueueFeedbackReview(agentDir, feedback, message.text, now(), message.id, {
				context: feedbackContextForMessage(agentDir, message.id),
			});
			sendJson(response, 200, { ok: Boolean(entry), entry: entry ?? null });
			return;
		}
		if (request.method === "POST" && pathname === "/api/messages/feedback/retry") {
			const device = requireDevice(request, response);
			if (!device) return;
			if (!requestIsJson(request)) {
				sendJson(response, 415, { ok: false, error: "expected application/json" });
				return;
			}
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const id = str(body.id).trim();
			if (!id) {
				sendJson(response, 400, { ok: false, error: "缺少消息 id" });
				return;
			}
			const result = await retryFailedFeedback(agentDir, id, now());
			sendJson(response, result.ok ? 200 : 400, {
				ok: result.ok,
				entry: result.entry ?? null,
				...(result.error ? { error: result.error } : {}),
			});
			return;
		}
		if (request.method === "POST" && pathname === "/api/messages/delete") {
			const device = requireDevice(request, response);
			if (!device) return;
			if (!requestIsJson(request)) {
				sendJson(response, 415, { ok: false, error: "expected application/json" });
				return;
			}
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const messageId = str(body.id).trim();
			if (!messageId) {
				sendJson(response, 400, { ok: false, error: "缺少消息 id" });
				return;
			}
			try {
				const result = await deleteChatMessage(agentDir, messageId);
				await pollChat();
				sendJson(response, 200, { ok: true, id: messageId, ...result });
			} catch (error) {
				sendJson(response, 500, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		if (request.method === "POST" && pathname === "/api/read") {
			const device = requireDevice(request, response);
			if (!device) return;
			await markChatRead(agentDir);
			sendJson(response, 200, { ok: true });
			return;
		}
		if (request.method === "GET" && pathname === "/api/progress") {
			const device = requireDevice(request, response);
			if (!device) return;
			sendJson(response, 200, { ok: true, progress: readChatProgress(agentDir) ?? null });
			return;
		}
		if (request.method === "POST" && pathname === "/api/cancel") {
			const device = requireDevice(request, response);
			if (!device) return;
			sendJson(response, 200, { ok: true, cancelled: requestChatCancel(agentDir) });
			return;
		}
		if (request.method === "GET" && pathname === "/api/events") {
			const device = requireDevice(request, response);
			if (!device) return;
			securityHeaders(response);
			response.writeHead(200, {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache, no-transform",
				Connection: "keep-alive",
				"X-Accel-Buffering": "no",
			});
			response.write(`event: ready\ndata: ${JSON.stringify({ at: now().toISOString() })}\n\n`);
			sseClients.add(response);
			request.on("close", () => {
				sseClients.delete(response);
			});
			return;
		}
		if (request.method === "GET" && pathname === "/api/push/key") {
			if (!requireDevice(request, response)) return;
			sendJson(response, 200, { ok: true, publicKey: vapid.publicKey });
			return;
		}
		if (request.method === "POST" && pathname === "/api/push/subscribe") {
			const device = requireDevice(request, response);
			if (!device) return;
			if (!requestIsJson(request)) {
				sendJson(response, 415, { ok: false, error: "expected application/json" });
				return;
			}
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const rawSubscription = asRecord(body.subscription);
			const endpoint = str(rawSubscription.endpoint);
			const keys = asRecord(rawSubscription.keys);
			const p256dh = str(keys.p256dh);
			const auth = str(keys.auth);
			let valid = Boolean(endpoint.startsWith("https://") && p256dh && auth);
			if (valid) {
				try {
					valid = fromBase64url(p256dh).length === 65 && fromBase64url(auth).length === 16;
				} catch {
					valid = false;
				}
			}
			if (!valid) {
				sendJson(response, 400, { ok: false, error: "推送订阅无效" });
				return;
			}
			const subscription: WebPushSubscriptionRecord = {
				endpoint,
				keys: { p256dh, auth },
			};
			const list = updateDevicePushSubscriptions(agentDir, device.id, (subscriptions) => {
				const filtered = subscriptions.filter((entry) => entry.endpoint !== endpoint);
				filtered.push(subscription);
				subscriptions.splice(0, subscriptions.length, ...filtered);
			});
			sendJson(response, 200, { ok: true, count: list.length });
			return;
		}
		if (request.method === "POST" && pathname === "/api/push/unsubscribe") {
			const device = requireDevice(request, response);
			if (!device) return;
			let body: Record<string, unknown>;
			try {
				body = asRecord(await readJsonBody(request));
			} catch {
				sendJson(response, 400, { ok: false, error: "请求格式不正确" });
				return;
			}
			const endpoint = str(body.endpoint);
			if (!endpoint) {
				sendJson(response, 400, { ok: false, error: "缺少 endpoint" });
				return;
			}
			const removed = removePushSubscription(agentDir, device.id, endpoint);
			sendJson(response, 200, { ok: true, removed });
			return;
		}
		if (request.method === "POST" && pathname === "/api/push/test") {
			const device = requireDevice(request, response);
			if (!device) return;
			const subscriptions = device.pushSubscriptions;
			if (subscriptions.length === 0) {
				sendJson(response, 400, { ok: false, error: "还没有推送订阅" });
				return;
			}
			const payload = {
				title: "Ton",
				body: "锁屏通知测试",
				tag: `test-${now().getTime()}`,
				url: "/",
				data: { test: true },
			};
			const results = await Promise.all(
				subscriptions.map((subscription) => sendPush(subscription, payload, vapid, config.vapidSubject)),
			);
			for (let i = 0; i < results.length; i += 1) {
				if (results[i]?.gone) removePushEndpointEverywhere(agentDir, subscriptions[i].endpoint);
			}
			sendJson(response, 200, { ok: results.some((result) => result.ok), results });
			return;
		}
		if (request.method === "POST" && pathname === "/api/logout") {
			const device = requireDevice(request, response);
			if (!device) return;
			const configNow = loadWebConfig(agentDir);
			configNow.devices = configNow.devices.filter((entry) => entry.id !== device.id);
			saveWebConfig(agentDir, configNow);
			presence.delete(device.id);
			sendJson(response, 200, { ok: true }, { "Set-Cookie": clearSessionCookie() });
			return;
		}
		sendJson(response, 404, { ok: false, error: "not found" });
	}

	function makeHttpsHandler() {
		return (request: IncomingMessage, response: ServerResponse) => {
			if (!remoteAllowed(request.socket.remoteAddress)) {
				securityHeaders(response);
				sendText(response, 403, "forbidden", {});
				return;
			}
			const url = new URL(request.url ?? "/", `https://${hostWithoutPort(request)}`);
			if (url.pathname.startsWith("/api/")) {
				void handleApi(request, response, url).catch((error) => {
					if (!response.headersSent) {
						sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
					} else {
						response.end();
					}
				});
				return;
			}
			if (handleStatic(request, response, url.pathname)) return;
			securityHeaders(response);
			sendText(response, 404, "not found", { "Cache-Control": "no-store" });
		};
	}

	function makeBootstrapHandler() {
		return (request: IncomingMessage, response: ServerResponse) => {
			if (!remoteAllowed(request.socket.remoteAddress)) {
				securityHeaders(response);
				sendText(response, 403, "forbidden", {});
				return;
			}
			const url = new URL(request.url ?? "/", `http://${hostWithoutPort(request)}`);
			if (request.method !== "GET" && request.method !== "HEAD") {
				sendText(response, 405, "method not allowed", {});
				return;
			}
			if (url.pathname === "/ca.crt" || url.pathname === "/Shui-Local-CA.crt") {
				sendText(response, 200, tls.caPem, {
					"Content-Type": "application/x-x509-ca-cert",
					"Content-Disposition": 'inline; filename="Shui-Local-CA.crt"',
					"Cache-Control": "no-store",
				});
				return;
			}
			if (url.pathname === "/ca.cer" || url.pathname === "/ca.der") {
				sendBytes(response, 200, tls.caDer, {
					"Content-Type": "application/x-x509-ca-cert",
					"Content-Disposition": 'inline; filename="shui-ca.cer"',
					"Cache-Control": "no-store",
				});
				return;
			}
			if (url.pathname === "/ca.mobileconfig" || url.pathname === "/Shui-Local-CA.mobileconfig") {
				sendText(response, 200, tls.mobileConfig, {
					"Content-Type": "application/x-apple-aspen-config",
					"Content-Disposition": 'inline; filename="Shui-Local-CA.mobileconfig"',
					"Cache-Control": "no-store",
				});
				return;
			}
			if (url.pathname === "/health") {
				sendJson(response, 200, { ok: true, name: "shui-bootstrap" });
				return;
			}
			if (url.pathname === "/" || url.pathname === "/index.html") {
				const wildcard = host === "0.0.0.0" || host === "::";
				let httpsUrls: string[];
				if (wildcard) {
					httpsUrls = webHttpsUrls({ ...config, port: actualPort }, agentDir);
				} else {
					const displayHost = host.includes(":") ? `[${host}]` : host;
					httpsUrls = [`https://${displayHost}:${actualPort}`];
				}
				const page = bootstrapPage(agentDir, [...new Set(httpsUrls)]);
				securityHeaders(response);
				response.writeHead(200, {
					"Content-Type": "text/html; charset=utf-8",
					"Content-Length": Buffer.byteLength(page),
					"Cache-Control": "no-store",
					"Content-Security-Policy":
						"default-src 'self'; style-src 'unsafe-inline'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
				});
				response.end(page);
				return;
			}
			sendText(response, 404, "not found", {});
		};
	}

	// Chat watcher: SSE updates and lock-screen push for new Shui messages.
	const questionState = (messages: ChatMessage[]): string =>
		messages
			.filter((message) => message.kind === "question")
			.map(
				(message) =>
					`${message.id}:${message.answered_at ?? ""}:${message.resolved_at ?? ""}:${message.resolution ?? ""}`,
			)
			.join("|");
	let seenId: string | null = null;
	let seenQuestions = "";
	let seenCount = 0;
	try {
		const messages = loadChatMessages(agentDir);
		seenId = messages.at(-1)?.id ?? null;
		seenQuestions = questionState(messages);
		seenCount = messages.length;
	} catch {
		seenId = null;
		seenQuestions = "";
		seenCount = 0;
	}
	let polling = false;
	let pushing = Promise.resolve();
	async function pushNewMessages(messages: ChatMessage[]): Promise<void> {
		if (messages.length === 0) return;
		const latest = messages.at(-1);
		if (!latest) return;
		const configNow = loadWebConfig(agentDir);
		const attachment = latest.attachments?.[0];
		const body =
			latest.text.replace(/\s+/g, " ").trim().slice(0, 180) ||
			(attachment ? `发来${attachment.kind === "image" ? "图片" : "文件"}：${attachment.name}` : "有新消息");
		const payload = {
			title: "Ton",
			body,
			tag: `shui-${latest.id}`,
			url: "/",
			badge: chatUnread(agentDir).count,
			data: { messageId: latest.id, kind: latest.kind ?? "reply" },
		};
		const stamp = now().getTime();
		for (const device of configNow.devices) {
			if ((presence.get(device.id) ?? 0) > stamp) continue;
			for (const subscription of device.pushSubscriptions) {
				const result: WebPushResult = await sendPush(subscription, payload, vapid, configNow.vapidSubject);
				if (result.gone) removePushEndpointEverywhere(agentDir, subscription.endpoint);
				else if (!result.ok && result.error) {
					console.error(`[web] push failed: ${result.error}`);
				}
			}
		}
	}
	async function pollChat(): Promise<void> {
		if (polling) return;
		polling = true;
		try {
			let messages: ChatMessage[];
			try {
				messages = loadChatMessages(agentDir);
			} catch {
				return;
			}
			const last = messages.at(-1);
			const questions = questionState(messages);
			const count = messages.length;
			if (!last) {
				if (seenId !== null || seenQuestions || seenCount !== 0) {
					seenId = null;
					seenQuestions = "";
					seenCount = 0;
					broadcastUpdate();
				}
				return;
			}
			if (seenId === null) {
				seenId = last.id;
				seenQuestions = questions;
				seenCount = count;
				if (messages.length === 0) return;
				// First poll after an empty start: treat any existing Shui message as new.
				const fresh = messages.filter((message) => message.author === "shui");
				broadcastUpdate();
				if (fresh.length > 0) pushing = pushing.then(() => pushNewMessages([fresh.at(-1) as ChatMessage]));
				return;
			}
			if (seenId === last.id) {
				if (questions !== seenQuestions || count !== seenCount) {
					seenQuestions = questions;
					seenCount = count;
					broadcastUpdate();
				}
				return;
			}
			const index = messages.findIndex((message) => message.id === seenId);
			if (index < 0) {
				seenId = last.id;
				seenQuestions = questions;
				seenCount = count;
				broadcastUpdate();
				return;
			}
			const fresh = messages.slice(index + 1);
			seenId = last.id;
			seenQuestions = questions;
			seenCount = count;
			broadcastUpdate();
			const shui = fresh.filter((message) => message.author === "shui");
			if (shui.length > 0) {
				const latest = shui.at(-1);
				if (latest) pushing = pushing.then(() => pushNewMessages([latest]));
			}
		} finally {
			polling = false;
		}
	}

	const watchTimer = setInterval(() => {
		void pollChat();
	}, watchIntervalMs);
	watchTimer.unref();
	const heartbeatTimer = setInterval(() => {
		for (const client of sseClients) {
			try {
				client.write(": ping\n\n");
			} catch {
				sseClients.delete(client);
			}
		}
	}, SSE_HEARTBEAT_MS);
	heartbeatTimer.unref();

	const httpsServer: Server = createHttpsServer(
		{
			key: readFileSync(tls.serverKeyPath),
			cert: readFileSync(tls.serverCertPath),
			minVersion: "TLSv1.2",
		},
		makeHttpsHandler(),
	);
	const bootstrapServer: Server = createHttpServer(makeBootstrapHandler());
	httpsServer.requestTimeout = 0;
	bootstrapServer.requestTimeout = 10_000;

	const listen = (server: Server, listenPort: number): Promise<number> =>
		new Promise((resolvePromise, reject) => {
			const onError = (error: Error) => reject(error);
			server.once("error", onError);
			server.listen(listenPort, host, () => {
				server.off("error", onError);
				const address = server.address();
				resolvePromise(typeof address === "object" && address ? address.port : listenPort);
			});
		});

	let actualPort = port;
	let actualBootstrapPort = bootstrapPort;
	try {
		actualPort = await listen(httpsServer, port);
		actualBootstrapPort = await listen(bootstrapServer, bootstrapPort);
	} catch (error) {
		clearInterval(watchTimer);
		clearInterval(heartbeatTimer);
		try {
			httpsServer.close();
			bootstrapServer.close();
		} catch {
			// Not listening.
		}
		throw error;
	}
	config.port = actualPort;
	config.bootstrapPort = actualBootstrapPort;

	let closed = false;
	return {
		host,
		port: actualPort,
		bootstrapPort: actualBootstrapPort,
		close: async () => {
			if (closed) return;
			closed = true;
			clearInterval(watchTimer);
			clearInterval(heartbeatTimer);
			for (const client of sseClients) {
				try {
					client.end();
				} catch {
					// Already closed.
				}
			}
			sseClients.clear();
			await Promise.all([
				new Promise<void>((resolvePromise) => httpsServer.close(() => resolvePromise())),
				new Promise<void>((resolvePromise) => bootstrapServer.close(() => resolvePromise())),
			]);
			httpsServer.closeAllConnections?.();
			bootstrapServer.closeAllConnections?.();
		},
	};
}

export type { VapidKeys };
