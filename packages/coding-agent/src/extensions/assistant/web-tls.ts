/**
 * Local HTTPS certificate for the LAN iPhone gateway.
 * A private CA is installed once on the iPhone; the leaf certificate is re-signed for the current
 * LAN IPs on startup, so DHCP changes do not require reinstalling the CA.
 */

import { spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lanAddresses } from "./lan.ts";
import { webHostNames, webTlsDir } from "./web-config.ts";

export interface WebTlsPaths {
	caCertPath: string;
	caKeyPath: string;
	serverCertPath: string;
	serverKeyPath: string;
	caPem: string;
	caDer: Buffer;
	mobileConfig: string;
	sans: string[];
}

interface TlsMeta {
	sans: string[];
	notAfter: string;
}

function runOpenSsl(args: string[]): void {
	const result = spawnSync("openssl", args, { encoding: "utf8", timeout: 20_000 });
	if (result.error) throw new Error(`无法执行 openssl：${result.error.message}`);
	if (result.status !== 0) {
		throw new Error(
			`openssl 失败（${result.status}）：${(result.stderr || result.stdout || "").trim().slice(0, 400)}`,
		);
	}
}

function ensureCa(caCertPath: string, caKeyPath: string): void {
	if (existsSync(caCertPath) && existsSync(caKeyPath)) return;
	try {
		unlinkSync(caCertPath);
	} catch {
		// Missing file.
	}
	try {
		unlinkSync(caKeyPath);
	} catch {
		// Missing file.
	}
	runOpenSsl([
		"req",
		"-x509",
		"-newkey",
		"ec",
		"-pkeyopt",
		"ec_paramgen_curve:prime256v1",
		"-nodes",
		"-keyout",
		caKeyPath,
		"-out",
		caCertPath,
		"-days",
		"3650",
		"-sha256",
		"-subj",
		"/CN=Shui Local CA",
		"-addext",
		"basicConstraints=critical,CA:TRUE,pathlen:0",
		"-addext",
		"keyUsage=critical,keyCertSign,cRLSign",
		"-addext",
		"subjectKeyIdentifier=hash",
	]);
	chmodSync(caKeyPath, 0o600);
}

function currentSans(agentDir: string): { entries: string[]; ipList: string[]; dnsList: string[] } {
	const ips = ["127.0.0.1", "::1", ...lanAddresses(agentDir)];
	const uniqueIps = [...new Set(ips)];
	const dnsList = webHostNames();
	return {
		entries: [...dnsList.map((name) => `DNS:${name}`), ...uniqueIps.map((ip) => `IP:${ip}`)],
		ipList: uniqueIps,
		dnsList,
	};
}

function certCovers(cert: X509Certificate, ipList: string[], dnsList: string[]): boolean {
	try {
		for (const ip of ipList) {
			if (!cert.checkIP(ip)) return false;
		}
		for (const name of dnsList) {
			if (!cert.checkHost(name)) return false;
		}
		return true;
	} catch {
		return false;
	}
}

function writeServerExt(path: string, ipList: string[], dnsList: string[]): void {
	const lines = [
		"basicConstraints=CA:FALSE",
		"keyUsage=critical,digitalSignature,keyEncipherment",
		"extendedKeyUsage=serverAuth",
		"subjectAltName=@alt_names",
		"",
		"[alt_names]",
		...dnsList.map((name, index) => `DNS.${index + 1}=${name}`),
		...ipList.map((ip, index) => `IP.${index + 1}=${ip}`),
		"",
	];
	writeFileSync(path, lines.join("\n"), { mode: 0o600 });
}

function deterministicUuid(seed: string): string {
	const hex = createHash("sha256").update(seed).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`.toUpperCase();
}

function mobileConfigFor(caDer: Buffer, fingerprint: string): string {
	const payloadUuid = deterministicUuid(`payload:${fingerprint}`);
	const profileUuid = deterministicUuid(`profile:${fingerprint}`);
	const data = caDer.toString("base64");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadCertificateFileName</key>
      <string>shui-ca.cer</string>
      <key>PayloadContent</key>
      <data>${data}</data>
      <key>PayloadDescription</key>
      <string>Shui 局域网 HTTPS 根证书</string>
      <key>PayloadDisplayName</key>
      <string>Shui Local CA</string>
      <key>PayloadIdentifier</key>
      <string>local.shui.ca</string>
      <key>PayloadType</key>
      <string>com.apple.security.root</string>
      <key>PayloadUUID</key>
      <string>${payloadUuid}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
  </array>
  <key>PayloadDisplayName</key>
  <string>Shui Local CA</string>
  <key>PayloadIdentifier</key>
  <string>local.shui.profile</string>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>${profileUuid}</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>
`;
}

export function ensureWebTls(agentDir: string): WebTlsPaths {
	const dir = webTlsDir(agentDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const caCertPath = join(dir, "ca.crt");
	const caKeyPath = join(dir, "ca.key");
	const serverCertPath = join(dir, "server.crt");
	const serverKeyPath = join(dir, "server.key");
	const metaPath = join(dir, "server.json");
	ensureCa(caCertPath, caKeyPath);

	const { entries, ipList, dnsList } = currentSans(agentDir);
	let needLeaf = !existsSync(serverCertPath) || !existsSync(serverKeyPath);
	if (!needLeaf) {
		try {
			const cert = new X509Certificate(readFileSync(serverCertPath));
			const validTo = Date.parse(cert.validTo);
			if (!Number.isFinite(validTo) || validTo - Date.now() < 7 * 24 * 60 * 60_000) needLeaf = true;
			else if (!certCovers(cert, ipList, dnsList)) needLeaf = true;
			else {
				const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<TlsMeta>;
				if (JSON.stringify(meta.sans ?? []) !== JSON.stringify(entries)) needLeaf = true;
			}
		} catch {
			needLeaf = true;
		}
	}
	if (needLeaf) {
		const extPath = join(dir, `.server.ext-${process.pid}`);
		writeServerExt(extPath, ipList, dnsList);
		try {
			runOpenSsl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-out", serverKeyPath]);
			chmodSync(serverKeyPath, 0o600);
			const csrPath = join(dir, ".server.csr");
			runOpenSsl(["req", "-new", "-key", serverKeyPath, "-subj", "/CN=Shui Local", "-out", csrPath]);
			runOpenSsl([
				"x509",
				"-req",
				"-in",
				csrPath,
				"-CA",
				caCertPath,
				"-CAkey",
				caKeyPath,
				"-CAcreateserial",
				"-out",
				serverCertPath,
				"-days",
				"365",
				"-sha256",
				"-extfile",
				extPath,
			]);
			try {
				unlinkSync(csrPath);
			} catch {
				// Best effort.
			}
		} finally {
			try {
				unlinkSync(extPath);
			} catch {
				// Best effort.
			}
		}
		const meta: TlsMeta = { sans: entries, notAfter: new X509Certificate(readFileSync(serverCertPath)).validTo };
		writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
	}
	const caPem = readFileSync(caCertPath, "utf8");
	const caDer = new X509Certificate(caPem).raw;
	const fingerprint = new X509Certificate(caPem).fingerprint256;
	return {
		caCertPath,
		caKeyPath,
		serverCertPath,
		serverKeyPath,
		caPem,
		caDer,
		mobileConfig: mobileConfigFor(caDer, fingerprint),
		sans: entries,
	};
}
