import { createCipheriv } from "node:crypto";
import { describe, expect, it } from "vitest";
import { cleanWxid, decryptDat, deriveV2Keys, sniffExt } from "../src/extensions/kb/wechat/media-dat.ts";

const V1_KEY = Buffer.from([
	0x2b, 0x7e, 0x15, 0x16, 0x28, 0xae, 0xd2, 0xa6, 0xab, 0xf7, 0x15, 0x88, 0x09, 0xcf, 0x4f, 0x3c,
]);

function aesEcbEncrypt(key: Buffer, data: Buffer): Buffer {
	const cipher = createCipheriv("aes-128-ecb", key, null);
	cipher.setAutoPadding(false);
	return Buffer.concat([cipher.update(data), cipher.final()]);
}

describe("wechat .dat decryption", () => {
	it("cleans wxid suffixes and derives stable v2 keys", () => {
		expect(cleanWxid("wxid_abc_6409")).toBe("wxid_abc");
		expect(cleanWxid("myname")).toBe("myname");
		const keys = deriveV2Keys(1234, "wxid_abc_6409");
		expect(keys.aesKey).toHaveLength(16);
		expect(keys.xorKey).toBe(1234 & 0xff);
	});

	it("decrypts v0 xor images", () => {
		const plain = Buffer.from([0xff, 0xd8, 0xff, 0x01, 0x02]);
		const key = 0x5a;
		const encrypted = Buffer.from(plain.map((byte) => byte ^ key));
		const out = decryptDat(encrypted);
		expect(out?.equals(plain)).toBe(true);
		expect(sniffExt(out as Buffer)).toBe(".jpg");
	});

	it("decrypts v1 AES-ECB images", () => {
		const plain = Buffer.from("hello-wechat-image", "utf8");
		const padded = Buffer.concat([plain, Buffer.alloc(16 - (plain.length % 16))]);
		const encrypted = aesEcbEncrypt(V1_KEY, padded);
		const data = Buffer.concat([Buffer.from([0x07, 0x08, 0x56, 0x31, 0x08, 0x07]), encrypted]);
		const out = decryptDat(data);
		expect(out?.subarray(0, plain.length).equals(plain)).toBe(true);
	});

	it("decrypts v2 with account keys", () => {
		const keys = deriveV2Keys(777, "wxid_test_1234");
		const headPlain = Buffer.from([0xff, 0xd8, 0xff, ...new Array(13).fill(0)]);
		const tailPlain = Buffer.from([1, 2, 3, 4]);
		const encHead = aesEcbEncrypt(keys.aesKey, headPlain);
		const encTail = Buffer.from(tailPlain.map((byte) => byte ^ keys.xorKey));
		const header = Buffer.alloc(15);
		Buffer.from([0x07, 0x08, 0x56, 0x32, 0x08, 0x07]).copy(header);
		header.writeUInt32LE(encHead.length, 6);
		header.writeUInt32LE(encTail.length, 10);
		header[14] = 0;
		const data = Buffer.concat([header, encHead, Buffer.alloc(16), encTail]);
		const out = decryptDat(data, keys);
		expect(out?.equals(Buffer.concat([headPlain, tailPlain]))).toBe(true);
		expect(decryptDat(data)).toBeNull();
	});
});
