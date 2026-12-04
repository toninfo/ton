/**
 * 微信媒体索引与落盘：一次遍历 msg/attach、msg/video、msg/file，按 md5/文件名归属到会话。
 * 图片 .dat 解密复用 media-dat；V2 账号密钥从 ~/.xwechat 的 kvcomm 文件名 code 派生。
 */

import { createHash } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, sep } from "node:path";
import { cleanWxid, decryptDat, deriveV2Keys, sniffExt, type V2Keys } from "./media-dat.ts";

const HASH32_RE = /^[0-9a-f]{32}$/i;
const DAT_RE = /^([0-9a-f]{32})(?:_([htb]))?\.dat$/i;
const VOICE_EXTS = new Set([".silk", ".slk", ".amr", ".mp3", ".m4a"]);

export interface ImageAsset {
	path: string;
	/** 越小越好：原图 0，_h 1 */
	rank: number;
	mtimeMs: number;
}

export interface AttachIndex {
	/** talkerHash → md5 → 最佳原图 .dat */
	images: Map<string, Map<string, ImageAsset>>;
	/** talkerHash → md5 → 语音/音频文件 */
	voices: Map<string, Map<string, string>>;
	/** md5 → 视频文件 */
	videos: Map<string, string>;
	/** 文件名（小写）→ 文件路径 */
	files: Map<string, string>;
}

function walkFiles(dir: string, visit: (path: string) => void, depth = 0): void {
	if (depth > 8) return;
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		const path = join(dir, name);
		let stat: ReturnType<typeof statSync>;
		try {
			stat = statSync(path);
		} catch {
			continue;
		}
		if (stat.isDirectory()) walkFiles(path, visit, depth + 1);
		else if (stat.isFile()) visit(path);
	}
}

function putImage(map: Map<string, Map<string, ImageAsset>>, talkerHash: string, md5: string, asset: ImageAsset): void {
	let byMd5 = map.get(talkerHash);
	if (!byMd5) {
		byMd5 = new Map();
		map.set(talkerHash, byMd5);
	}
	const prev = byMd5.get(md5);
	if (!prev || asset.rank < prev.rank || (asset.rank === prev.rank && asset.mtimeMs > prev.mtimeMs)) {
		byMd5.set(md5, asset);
	}
}

/** 扫一遍微信目录，建立媒体索引；缺目录时返回空索引。 */
export function buildAttachIndex(wechatRoot: string): AttachIndex {
	const index: AttachIndex = { images: new Map(), voices: new Map(), videos: new Map(), files: new Map() };
	const attachRoot = join(wechatRoot, "msg", "attach");
	if (existsSync(attachRoot)) {
		let dirs: string[] = [];
		try {
			dirs = readdirSync(attachRoot);
		} catch {
			dirs = [];
		}
		for (const talkerHash of dirs) {
			if (!HASH32_RE.test(talkerHash)) continue;
			walkFiles(join(attachRoot, talkerHash), (path) => {
				const name = basename(path);
				const dat = DAT_RE.exec(name);
				if (dat && path.split(sep).includes("Img")) {
					const suffix = dat[2]?.toLowerCase();
					if (suffix === "t" || suffix === "b") return;
					let mtimeMs = 0;
					try {
						mtimeMs = statSync(path).mtimeMs;
					} catch {
						return;
					}
					putImage(index.images, talkerHash, dat[1]!.toLowerCase(), {
						path,
						rank: suffix === "h" ? 1 : 0,
						mtimeMs,
					});
					return;
				}
				const md5 = name.slice(0, 32).toLowerCase();
				const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
				if (HASH32_RE.test(md5) && VOICE_EXTS.has(ext)) {
					let byMd5 = index.voices.get(talkerHash);
					if (!byMd5) {
						byMd5 = new Map();
						index.voices.set(talkerHash, byMd5);
					}
					if (!byMd5.has(md5)) byMd5.set(md5, path);
				}
			});
		}
	}

	const videoRoot = join(wechatRoot, "msg", "video");
	if (existsSync(videoRoot)) {
		walkFiles(videoRoot, (path) => {
			const name = basename(path);
			const md5 = name.slice(0, 32).toLowerCase();
			if (HASH32_RE.test(md5) && !index.videos.has(md5)) index.videos.set(md5, path);
		});
	}

	const fileRoot = join(wechatRoot, "msg", "file");
	if (existsSync(fileRoot)) {
		walkFiles(fileRoot, (path) => {
			const key = basename(path).toLowerCase();
			if (!index.files.has(key)) index.files.set(key, path);
		});
	}
	return index;
}

const attachCache = new Map<string, { at: number; index: AttachIndex }>();

interface AttachIndexFile {
	at: number;
	root: string;
	images: Array<{ hash: string; md5: string; path: string; rank: number; mtimeMs: number }>;
	voices: Array<{ hash: string; md5: string; path: string }>;
	videos: Array<[string, string]>;
	files: Array<[string, string]>;
}

function loadAttachIndexFile(file: string, root: string, ttlMs: number): AttachIndex | undefined {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as AttachIndexFile;
		if (raw.root !== root || Date.now() - raw.at > ttlMs) return undefined;
		const index: AttachIndex = {
			images: new Map(),
			voices: new Map(),
			videos: new Map(raw.videos),
			files: new Map(raw.files),
		};
		for (const row of raw.images) {
			let byMd5 = index.images.get(row.hash);
			if (!byMd5) {
				byMd5 = new Map();
				index.images.set(row.hash, byMd5);
			}
			byMd5.set(row.md5, { path: row.path, rank: row.rank, mtimeMs: row.mtimeMs });
		}
		for (const row of raw.voices) {
			let byMd5 = index.voices.get(row.hash);
			if (!byMd5) {
				byMd5 = new Map();
				index.voices.set(row.hash, byMd5);
			}
			byMd5.set(row.md5, row.path);
		}
		return index;
	} catch {
		return undefined;
	}
}

function saveAttachIndexFile(file: string, root: string, index: AttachIndex): void {
	try {
		const images: AttachIndexFile["images"] = [];
		for (const [hash, byMd5] of index.images) {
			for (const [md5, asset] of byMd5) images.push({ hash, md5, ...asset });
		}
		const voices: AttachIndexFile["voices"] = [];
		for (const [hash, byMd5] of index.voices) {
			for (const [md5, path] of byMd5) voices.push({ hash, md5, path });
		}
		const payload: AttachIndexFile = {
			at: Date.now(),
			root,
			images,
			voices,
			videos: [...index.videos],
			files: [...index.files],
		};
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(payload), "utf8");
	} catch {
		// 缓存写失败不影响本次采集
	}
}

/**
 * attach 目录遍历很重（几万文件）。进程内缓存 10 分钟；给 cacheFile 时同时落盘，
 * 让并行/后续采集器进程不用重复 walk 整个微信媒体目录。
 */
export function buildAttachIndexCached(wechatRoot: string, cacheFile?: string, ttlMs = 10 * 60_000): AttachIndex {
	const hit = attachCache.get(wechatRoot);
	if (hit && Date.now() - hit.at < ttlMs) return hit.index;
	if (cacheFile) {
		const loaded = loadAttachIndexFile(cacheFile, wechatRoot, ttlMs);
		if (loaded) {
			attachCache.set(wechatRoot, { at: Date.now(), index: loaded });
			return loaded;
		}
	}
	const index = buildAttachIndex(wechatRoot);
	attachCache.set(wechatRoot, { at: Date.now(), index });
	if (cacheFile) saveAttachIndexFile(cacheFile, wechatRoot, index);
	return index;
}

function kvcommRoots(): string[] {
	const home = homedir();
	const roots = [join(home, ".xwechat", "net", "kvcomm"), join(home, ".xwechat", "ilink", "kvcomm")];
	const radium = join(home, ".xwechat", "radium", "ilink");
	if (!existsSync(radium)) return roots;
	try {
		for (const child of readdirSync(radium)) roots.push(join(radium, child, "kvcomm"));
	} catch {
		/* ignore */
	}
	return roots;
}

/** key_<code>_*.statistic 文件名里取最新的账号 code。 */
export function discoverImageCode(roots: string[] = kvcommRoots()): number | undefined {
	let best: number | undefined;
	let newest = -1;
	for (const root of roots) {
		if (!existsSync(root)) continue;
		let names: string[] = [];
		try {
			names = readdirSync(root);
		} catch {
			continue;
		}
		for (const name of names) {
			const match = /^key_(\d+)_/.exec(name);
			if (!match) continue;
			let mtime = 0;
			try {
				mtime = statSync(join(root, name)).mtimeMs;
			} catch {
				mtime = 0;
			}
			if (mtime >= newest) {
				newest = mtime;
				best = Number(match[1]);
			}
		}
	}
	return best;
}

/** wxid 以 selfIds 优先，其次 db_storage 上级目录名。 */
export function resolveImageKeys(wechatRoot: string, selfIds: readonly string[]): Partial<V2Keys> | undefined {
	const code = discoverImageCode();
	if (code === undefined) return undefined;
	const wxid = cleanWxid(selfIds[0] ?? basename(wechatRoot));
	if (!wxid) return undefined;
	return deriveV2Keys(code, wxid);
}

/** 同一源文件在同一会话只复制一次；重复的转发文件不再读几百 MB。 */
const copiedSources = new Map<string, string>();
/** 全局源文件 → 已落盘路径；跨会话复用同一 inode，避免重复读大文件。 */
const globalCopies = new Map<string, string>();
/** 不同路径但同名同大小（微信会为每条消息存一份副本）也复用。 */
const globalBySignature = new Map<string, string>();

/** 大文件用「大小 + 头部 64KB」做内容指纹；微信同一附件常以不同文件名存多份。 */
function contentSignature(src: string, size: number): string {
	try {
		const fd = openSync(src, "r");
		try {
			const buffer = Buffer.allocUnsafe(Math.min(65536, size || 1));
			const read = readSync(fd, buffer, 0, buffer.length, 0);
			return `${size}:${createHash("sha1").update(buffer.subarray(0, read)).digest("hex")}`;
		} finally {
			closeSync(fd);
		}
	} catch {
		return "";
	}
}

function copyOnce(src: string, destDir: string, name: string): string | undefined {
	const key = `${destDir}\u0000${src}`;
	const hit = copiedSources.get(key);
	if (hit && existsSync(join(destDir, hit))) return hit;
	const dest = join(destDir, name);
	const stat = (() => {
		try {
			return statSync(src);
		} catch {
			return undefined;
		}
	})();
	const signature = stat && stat.size >= 1024 * 1024 ? contentSignature(src, stat.size) : "";
	const previous = (signature ? globalBySignature.get(signature) : undefined) ?? globalCopies.get(src);
	if (previous && existsSync(previous)) {
		try {
			linkSync(previous, dest);
			copiedSources.set(key, name);
			return name;
		} catch {
			// 跨文件系统等情况退回复制
		}
	}
	try {
		copyFileSync(src, dest);
		copiedSources.set(key, name);
		globalCopies.set(src, dest);
		if (signature) globalBySignature.set(signature, dest);
		return name;
	} catch {
		return undefined;
	}
}

function uniqueName(dir: string, name: string): string {
	if (!existsSync(join(dir, name))) return name;
	const dot = name.lastIndexOf(".");
	const base = dot > 0 ? name.slice(0, dot) : name;
	const ext = dot > 0 ? name.slice(dot) : "";
	return `${base}_${createHash("md5").update(`${process.hrtime.bigint()}`).digest("hex").slice(0, 4)}${ext}`;
}

function saveDecryptedImage(
	sessionDir: string,
	when: string,
	md5: string,
	asset: ImageAsset,
	keys?: Partial<V2Keys>,
): string | undefined {
	const imagesDir = join(sessionDir, "images");
	mkdirSync(imagesDir, { recursive: true });
	const key = `${imagesDir}\u0000${asset.path}`;
	const hit = copiedSources.get(key);
	if (hit && existsSync(join(imagesDir, hit))) return hit;
	// 同一张图被转发到多个会话：不必重新读/解密，直接硬链。
	const previous = globalCopies.get(asset.path) ?? globalBySignature.get(`img:${md5}`);
	if (previous && existsSync(previous)) {
		const ext = extname(previous);
		const name = uniqueName(imagesDir, `${when}_${md5.slice(0, 8)}${ext}`);
		try {
			linkSync(previous, join(imagesDir, name));
			copiedSources.set(key, name);
			return name;
		} catch {
			// fall through，退回解密
		}
	}
	let raw: Buffer;
	try {
		raw = readFileSync(asset.path);
	} catch {
		return undefined;
	}
	const plain = decryptDat(raw, keys);
	if (!plain) return undefined;
	const ext = sniffExt(plain);
	if (ext === ".bin") return undefined;
	const name = uniqueName(imagesDir, `${when}_${md5.slice(0, 8)}${ext}`);
	const dest = join(imagesDir, name);
	try {
		writeFileSync(dest, plain);
		copiedSources.set(key, name);
		globalCopies.set(asset.path, dest);
		globalBySignature.set(`img:${md5}`, dest);
	} catch {
		return undefined;
	}
	return name;
}

export interface MediaSaveContext {
	sessionDir: string;
	when: string;
	talkerHash: string;
	md5: string;
}

export function saveImage(ctx: MediaSaveContext, index: AttachIndex, keys?: Partial<V2Keys>): string | undefined {
	if (!ctx.md5) return undefined;
	const asset = index.images.get(ctx.talkerHash)?.get(ctx.md5);
	if (!asset) return undefined;
	return saveDecryptedImage(ctx.sessionDir, ctx.when, ctx.md5, asset, keys);
}

export function saveVideo(ctx: MediaSaveContext, index: AttachIndex): string | undefined {
	if (!ctx.md5) return undefined;
	const src = index.videos.get(ctx.md5);
	if (!src) return undefined;
	const videosDir = join(ctx.sessionDir, "videos");
	mkdirSync(videosDir, { recursive: true });
	const ext = src.slice(src.lastIndexOf(".")).toLowerCase() || ".mp4";
	const name = uniqueName(videosDir, `${ctx.when}_${ctx.md5.slice(0, 8)}${ext}`);
	return copyOnce(src, videosDir, name);
}

export function saveVoice(ctx: MediaSaveContext, index: AttachIndex): string | undefined {
	if (!ctx.md5) return undefined;
	const src = index.voices.get(ctx.talkerHash)?.get(ctx.md5);
	if (!src) return undefined;
	const voiceDir = join(ctx.sessionDir, "voice");
	mkdirSync(voiceDir, { recursive: true });
	const ext = src.slice(src.lastIndexOf(".")).toLowerCase() || ".silk";
	const name = uniqueName(voiceDir, `${ctx.when}_${ctx.md5.slice(0, 8)}${ext}`);
	return copyOnce(src, voiceDir, name);
}

/** 按文件名归属（appmsg 文件消息）；找不到返回 undefined。 */
export function saveNamedFile(sessionDir: string, when: string, title: string, index: AttachIndex): string | undefined {
	const src = index.files.get(title.toLowerCase());
	if (!src) return undefined;
	const filesDir = join(sessionDir, "files");
	mkdirSync(filesDir, { recursive: true });
	const base = basename(src);
	const name = uniqueName(filesDir, `${when}_${base}`);
	return copyOnce(src, filesDir, name);
}

/** 归档侧已有 .peer_id 的会话也补进 hash→talker（老会话不在 Name2Id 时仍能归属）。 */
export function addPeerHashNames(wechatDir: string, hash2name: Map<string, string>): void {
	for (const kind of ["dm", "group"]) {
		const base = join(wechatDir, kind);
		if (!existsSync(base)) continue;
		let sessions: string[] = [];
		try {
			sessions = readdirSync(base);
		} catch {
			continue;
		}
		for (const session of sessions) {
			const file = join(base, session, ".peer_id");
			if (!existsSync(file)) continue;
			try {
				const peer = readFileSync(file, "utf8").trim();
				if (peer) hash2name.set(createHash("md5").update(peer).digest("hex"), peer);
			} catch {
				/* ignore */
			}
		}
	}
}

/** 兜底补扫：会话目录里还没有的图片，按 .dat mtime 命名落盘（OCR 会自然接手）。 */
function sweepLimit(): number {
	const raw = Number(process.env.TON_WECHAT_SWEEP_LIMIT);
	return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 500;
}

export function sweepAttachImages(
	index: AttachIndex,
	hash2name: Map<string, string>,
	keys: Partial<V2Keys> | undefined,
	resolveSessionDir: (talker: string) => string | undefined,
	limit = sweepLimit(),
): number {
	if (limit <= 0) return 0;
	let saved = 0;
	for (const [talkerHash, byMd5] of index.images) {
		const talker = hash2name.get(talkerHash);
		if (!talker) continue;
		const sessionDir = resolveSessionDir(talker);
		if (!sessionDir) continue;
		const imagesDir = join(sessionDir, "images");
		for (const [md5, asset] of byMd5) {
			if (saved >= limit) return saved;
			let existing: string[] = [];
			try {
				existing = existsSync(imagesDir) ? readdirSync(imagesDir) : [];
			} catch {
				existing = [];
			}
			if (existing.some((name) => name.includes(md5.slice(0, 8)))) continue;
			const when = new Date(asset.mtimeMs);
			const stamp = `${when.getFullYear()}${String(when.getMonth() + 1).padStart(2, "0")}${String(when.getDate()).padStart(2, "0")}_${String(when.getHours()).padStart(2, "0")}${String(when.getMinutes()).padStart(2, "0")}${String(when.getSeconds()).padStart(2, "0")}`;
			if (saveDecryptedImage(sessionDir, stamp, md5, asset, keys)) saved += 1;
		}
	}
	return saved;
}

/** XML 里的 <title>；用于 appmsg 卡片/文件提示。 */
export function xmlTitle(xml: string): string {
	const match = /<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i.exec(xml);
	if (!match) return "";
	return match[1]!.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

/** 从 packed_info / XML 抽 32 位 md5。 */
export function extractMediaMd5(packed: Buffer | undefined, content: string, source: string): string {
	if (packed && packed.length > 0) {
		const match = /[0-9a-f]{32}/i.exec(packed.toString("latin1"));
		if (match) return match[0].toLowerCase();
	}
	for (const blob of [content, source]) {
		const match = /(?:\bmd5|cdnmidimgurl|cdnbigimgurl)[^0-9a-f]{0,24}([0-9a-f]{32})/i.exec(blob);
		if (match) return match[1]!.toLowerCase();
		const attr = /\bmd5="([0-9a-f]{32})"/i.exec(blob);
		if (attr) return attr[1]!.toLowerCase();
	}
	return "";
}
