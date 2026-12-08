/**
 * 微信 4.x 聊天图片 .dat 解密（与 spc 兼容）：
 * V0 单字节 XOR；V1 AES-128-ECB 固定密钥；V2 账号级密钥（MMKV key_<code> 派生）。
 */

import { createDecipheriv, createHash } from "node:crypto";

const V1_MAGIC = Buffer.from([0x07, 0x08, 0x56, 0x31, 0x08, 0x07]);
const V2_MAGIC = Buffer.from([0x07, 0x08, 0x56, 0x32, 0x08, 0x07]);
/** 社区公开的 V1 AES-128-ECB 密钥 */
const V1_AES_KEY = Buffer.from([
	0x2b, 0x7e, 0x15, 0x16, 0x28, 0xae, 0xd2, 0xa6, 0xab, 0xf7, 0x15, 0x88, 0x09, 0xcf, 0x4f, 0x3c,
]);

const IMAGE_MAGICS: Array<[Buffer, string]> = [
	[Buffer.from([0xff, 0xd8, 0xff]), ".jpg"],
	[Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ".png"],
	[Buffer.from("GIF8"), ".gif"],
	[Buffer.from("RIFF"), ".webp"],
	[Buffer.from("wxgf"), ".wxgf"],
];

export interface V2Keys {
	aesKey: Buffer;
	xorKey: number;
}

/** wxid_xxx_6409 → wxid_xxx；普通微信号原样返回。 */
export function cleanWxid(wxid: string): string {
	const value = (wxid ?? "").trim();
	if (!value.startsWith("wxid_")) return value;
	const parts = value.split("_");
	if (parts.length >= 3 && /^\d+$/.test(parts[parts.length - 1] ?? "")) return parts.slice(0, 2).join("_");
	return value;
}

/** 账号级 V2 密钥：MD5(`${code}${wxid}`) 前 16 位 ASCII 作 AES key，code & 0xFF 作 XOR key。 */
export function deriveV2Keys(code: number, wxid: string): V2Keys {
	const clean = cleanWxid(wxid);
	const aesKey = Buffer.from(createHash("md5").update(`${code}${clean}`).digest("hex").slice(0, 16), "ascii");
	return { aesKey, xorKey: code & 0xff };
}

/** 识别解密后的图片扩展名。 */
export function sniffExt(data: Buffer): string {
	for (const [magic, ext] of IMAGE_MAGICS) {
		if (data.subarray(0, magic.length).equals(magic)) return ext;
	}
	return ".bin";
}

function aesEcbDecrypt(key: Buffer, data: Buffer): Buffer {
	const decipher = createDecipheriv("aes-128-ecb", key, null);
	decipher.setAutoPadding(false);
	return Buffer.concat([decipher.update(data), decipher.final()]);
}

/** 解密单个 .dat；V2 需要账号密钥，缺失时返回 null。 */
export function decryptDat(data: Buffer, keys?: Partial<V2Keys>): Buffer | null {
	if (!data || data.length === 0) return null;
	if (data.subarray(0, 6).equals(V2_MAGIC)) {
		if (!keys?.aesKey || keys.xorKey === undefined) return null;
		const aesSize = data.readUInt32LE(6);
		const xorSize = data.readUInt32LE(10);
		const head = data.subarray(15, 15 + aesSize);
		const tailStart = 15 + aesSize + 16;
		const tail = data.subarray(tailStart, tailStart + xorSize);
		if (head.length === 0 || head.length % 16 !== 0) return null;
		const plainHead = aesEcbDecrypt(keys.aesKey, head);
		const plainTail = Buffer.from(tail.map((byte) => byte ^ (keys.xorKey as number)));
		return Buffer.concat([plainHead, plainTail]);
	}
	if (data.subarray(0, 6).equals(V1_MAGIC)) {
		const body = data.subarray(6);
		const aligned = body.length - (body.length % 16);
		if (aligned <= 0) return null;
		return aesEcbDecrypt(V1_AES_KEY, body.subarray(0, aligned));
	}
	const key = (data[0] as number) ^ 0xff;
	return Buffer.from(data.map((byte) => byte ^ key));
}
