// Static guard for the no-bundler desktop UI: every module must parse, and the two entry points
// must resolve into a browser ESM graph. This catches broken imports/exports before a Tauri build.
import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { build } from "esbuild";

const root = join(process.cwd(), "packages", "desktop", "ui");
const files = [];
const walk = (dir) => {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) {
			if (name === "node_modules") continue;
			walk(path);
		} else if (name.endsWith(".js")) {
			files.push(path);
		}
	}
};
walk(root);
for (const file of files) {
	execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
}
for (const entry of ["panel.js", "bubble.js"]) {
	const result = await build({
		entryPoints: [join(root, entry)],
		bundle: true,
		platform: "browser",
		format: "esm",
		write: false,
		logLevel: "silent",
	});
	if (!result.outputFiles?.[0]?.text.includes("export")) {
		throw new Error(`${entry}: expected an ESM output`);
	}
}
console.log(`desktop-ui: ${files.length} modules parse, panel.js and bubble.js bundle`);
