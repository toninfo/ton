import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	buildAttachIndex,
	extractMediaMd5,
	saveImage,
	saveNamedFile,
	saveVideo,
	saveVoice,
	sweepAttachImages,
	xmlTitle,
} from "../src/extensions/kb/wechat/media.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "ton-wechat-media-"));
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

/** V0 XOR：首字节 0xff 时，整体 XOR 同一个 key 即可往返。 */
function v0(plain: Buffer, key: number): Buffer {
	return Buffer.from(plain.map((byte) => byte ^ key));
}

describe("wechat media helpers", () => {
	it("extracts md5 from packed_info and XML", () => {
		const md5 = "0123456789abcdef0123456789abcdef";
		expect(extractMediaMd5(Buffer.from(`xx${md5}yy`, "latin1"), "", "")).toBe(md5);
		expect(extractMediaMd5(undefined, `<img md5="${md5}" />`, "")).toBe(md5);
		expect(extractMediaMd5(undefined, "", `<msg><img cdndataurl="...&md5=${md5}"/></msg>`)).toBe(md5);
	});

	it("reads appmsg titles", () => {
		expect(xmlTitle("<msg><appmsg><title>周报.pdf</title></appmsg></msg>")).toBe("周报.pdf");
		expect(xmlTitle("<msg><appmsg><title><![CDATA[设计稿 & 说明]]></title></appmsg></msg>")).toBe("设计稿 & 说明");
		expect(xmlTitle("<msg></msg>")).toBe("");
	});

	it("indexes attach images, videos, files and voices by hash", () => {
		const root = tempDir();
		const hash = "a".repeat(32);
		const md5 = "b".repeat(32);
		mkdirSync(join(root, "msg", "attach", hash, "2024-01", "Img"), { recursive: true });
		writeFileSync(join(root, "msg", "attach", hash, "2024-01", "Img", `${md5}.dat`), Buffer.from("x"));
		writeFileSync(join(root, "msg", "attach", hash, "2024-01", "Img", `${md5}_t.dat`), Buffer.from("t"));
		mkdirSync(join(root, "msg", "attach", hash, "2024-01", "Voice"), { recursive: true });
		writeFileSync(join(root, "msg", "attach", hash, "2024-01", "Voice", `${md5}.silk`), Buffer.from("v"));
		mkdirSync(join(root, "msg", "video", "2024-01"), { recursive: true });
		writeFileSync(join(root, "msg", "video", "2024-01", `${md5}.mp4`), Buffer.from("m"));
		mkdirSync(join(root, "msg", "file", "2024-01"), { recursive: true });
		writeFileSync(join(root, "msg", "file", "2024-01", "周报.pdf"), Buffer.from("p"));

		const index = buildAttachIndex(root);
		expect(index.images.get(hash)?.get(md5)?.rank).toBe(0);
		expect(index.voices.get(hash)?.get(md5)).toContain(".silk");
		expect(index.videos.get(md5)).toContain(".mp4");
		expect(index.files.get("周报.pdf")).toContain("周报.pdf");
	});

	it("decrypts an image into <session>/images with an OCR-friendly name", () => {
		const root = tempDir();
		const session = join(root, "dm", "wxid_a__wxid_a");
		mkdirSync(session, { recursive: true });
		const hash = "c".repeat(32);
		const md5 = "d".repeat(32);
		mkdirSync(join(root, "msg", "attach", hash, "2024-01", "Img"), { recursive: true });
		writeFileSync(join(root, "msg", "attach", hash, "2024-01", "Img", `${md5}.dat`), v0(JPEG, 0x33));

		const index = buildAttachIndex(root);
		const name = saveImage({ sessionDir: session, when: "20240102_030405", talkerHash: hash, md5 }, index);
		expect(name).toMatch(/^20240102_030405_dddddddd\.jpg$/);
		expect(readFileSync(join(session, "images", name!)).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
	});

	it("copies videos, voices and named files", () => {
		const root = tempDir();
		const session = join(root, "dm", "s");
		const hash = "e".repeat(32);
		const md5 = "f".repeat(32);
		mkdirSync(join(root, "msg", "attach", hash, "V", "Voice"), { recursive: true });
		writeFileSync(join(root, "msg", "attach", hash, "V", "Voice", `${md5}.silk`), Buffer.from("v"));
		mkdirSync(join(root, "msg", "video", "2024-01"), { recursive: true });
		writeFileSync(join(root, "msg", "video", "2024-01", `${md5}.mp4`), Buffer.from("m"));
		mkdirSync(join(root, "msg", "file", "2024-01"), { recursive: true });
		writeFileSync(join(root, "msg", "file", "2024-01", "报表.xlsx"), Buffer.from("p"));
		const index = buildAttachIndex(root);
		expect(saveVideo({ sessionDir: session, when: "20240101_000000", talkerHash: hash, md5 }, index)).toContain(
			".mp4",
		);
		expect(saveVoice({ sessionDir: session, when: "20240101_000000", talkerHash: hash, md5 }, index)).toContain(
			".silk",
		);
		expect(saveNamedFile(session, "20240101_000000", "报表.xlsx", index)).toContain("报表.xlsx");
	});

	it("sweeps images for sessions without message rows", () => {
		const root = tempDir();
		const archive = join(root, "archive");
		const hash = "1".repeat(32);
		const md5 = "2".repeat(32);
		mkdirSync(join(root, "msg", "attach", hash, "2024-01", "Img"), { recursive: true });
		writeFileSync(join(root, "msg", "attach", hash, "2024-01", "Img", `${md5}.dat`), v0(JPEG, 0x11));
		const index = buildAttachIndex(root);
		const names = new Map([[hash, "wxid_target"]]);
		let sessionDir = "";
		const saved = sweepAttachImages(index, names, undefined, (talker) => {
			sessionDir = join(archive, "dm", `x__${talker}`);
			mkdirSync(sessionDir, { recursive: true });
			return sessionDir;
		});
		expect(saved).toBe(1);
		expect(readdirSync(join(sessionDir, "images")).length).toBe(1);
		// 第二次补扫不重复落盘
		expect(sweepAttachImages(index, names, undefined, () => sessionDir)).toBe(0);
	});
});
