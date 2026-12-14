// The desktop version must agree in package.json, tauri.conf.json and Cargo.toml. One source of
// truth is package.json; the other two are checked here so a release bump cannot drift.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const packageJson = JSON.parse(readFileSync(join(root, "packages/desktop/package.json"), "utf8"));
const tauri = JSON.parse(readFileSync(join(root, "packages/desktop/src-tauri/tauri.conf.json"), "utf8"));
const cargo = readFileSync(join(root, "packages/desktop/src-tauri/Cargo.toml"), "utf8");
const cargoVersion = cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1];

const versions = [
	["packages/desktop/package.json", packageJson.version],
	["packages/desktop/src-tauri/tauri.conf.json", tauri.version],
	["packages/desktop/src-tauri/Cargo.toml", cargoVersion],
];
const unique = new Set(versions.map(([, version]) => version));
if (unique.size !== 1 || !packageJson.version) {
	for (const [file, version] of versions) console.error(`desktop-version: ${file} = ${version ?? "missing"}`);
	process.exit(1);
}
console.log(`desktop-version: ${packageJson.version} is consistent across package.json, tauri.conf.json and Cargo.toml`);
