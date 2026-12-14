/**
 * Shared construction and cached config for one assistant instance. CLI, TUI, mock ticks and the
 * desktop all build the same runtime: store, settings, models, identity, MCP and the model
 * completer. File-backed config is cached by mtime, so a tick sees edits without restarting the
 * process and a run never re-reads the same file several times.
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "../../config.ts";
import { createMcpCaller, type McpCaller } from "./mcp.ts";
import { createAssistantCompleter } from "./model.ts";
import { type AssistantModels, loadModels, modelsPath } from "./models.ts";
import { getIdentityPath, getSettingsPath } from "./paths.ts";
import { type LoadedIdentity, readIdentity } from "./profile/identity.ts";
import { ensureSelf } from "./self.ts";
import { type LoadedSettings, loadSettings } from "./settings.ts";
import { AssistantStore } from "./store.ts";
import type { Completer } from "./triage.ts";
import type { AssistantSettings } from "./types.ts";

export interface AssistantRuntimeOptions {
	agentDir: string;
	cwd: string;
	/** Tests inject these. */
	store?: AssistantStore;
	mcp?: McpCaller;
	completer?: Completer;
}

/** A file-backed value reloaded when its mtime or size changes. */
class Snapshot<T> {
	private readonly path: string;
	private readonly load: () => T;
	private signature: string | undefined;
	private value: T | undefined;
	private error: string | undefined;

	constructor(path: string, load: () => T) {
		this.path = path;
		this.load = load;
	}

	read(): T {
		const signature = signatureOf(this.path);
		if (this.value !== undefined && signature === this.signature) return this.value;
		try {
			const value = this.load();
			this.value = value;
			this.error = undefined;
			// The loader may create the file (first-run settings), so take the signature afterwards.
			this.signature = signatureOf(this.path);
			return value;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// Keep the last good value: a broken edit mid-session must not take the next tick down.
			if (this.value !== undefined) {
				this.error = message;
				this.signature = signature;
				return this.value;
			}
			throw error;
		}
	}

	reloadError(): string | undefined {
		return this.error;
	}
}

/** Global mcp.json plus the project override (trust is checked by the MCP loader itself). */
function mcpConfigSignature(agentDir: string, cwd: string): string {
	return [join(agentDir, "mcp.json"), join(cwd, CONFIG_DIR_NAME, "mcp.json")]
		.map((path) => {
			try {
				const stat = statSync(path);
				return `${stat.mtimeMs}:${stat.size}`;
			} catch {
				return "missing";
			}
		})
		.join("|");
}

function signatureOf(path: string): string {
	try {
		const stat = statSync(path);
		return `${stat.mtimeMs}:${stat.size}`;
	} catch {
		return "missing";
	}
}

export class AssistantRuntime {
	readonly agentDir: string;
	readonly cwd: string;
	readonly store: AssistantStore;
	private readonly settingsSnapshot: Snapshot<LoadedSettings>;
	private readonly modelsSnapshot: Snapshot<AssistantModels>;
	private readonly identitySnapshot: Snapshot<LoadedIdentity>;
	private mcpCaller: McpCaller | undefined;
	private readonly injectedMcp: boolean;
	private mcpSignature: string | undefined;
	private completer: Completer | undefined;
	private readonly injectedCompleter: Completer | undefined;
	private closed = false;

	constructor(options: AssistantRuntimeOptions) {
		this.agentDir = options.agentDir;
		this.cwd = options.cwd;
		this.store = options.store ?? AssistantStore.open(options.agentDir);
		this.mcpCaller = options.mcp;
		this.injectedMcp = options.mcp !== undefined;
		this.injectedCompleter = options.completer;
		this.settingsSnapshot = new Snapshot(getSettingsPath(options.agentDir), () => loadSettings(options.agentDir));
		this.modelsSnapshot = new Snapshot(modelsPath(options.agentDir), () => loadModels(options.agentDir));
		this.identitySnapshot = new Snapshot(getIdentityPath(options.agentDir), () => readIdentity(options.agentDir));
		// Seed once at startup; prompt building and reads stay side-effect free.
		ensureSelf(options.agentDir, this.identity().text);
		// Fail fast on an unreadable settings file, like the previous service constructor.
		this.settingsSnapshot.read();
	}

	get settings(): AssistantSettings {
		return this.settingsSnapshot.read().settings;
	}

	get settingsErrors(): string[] {
		const errors = this.settingsSnapshot.read().errors;
		const reload = this.settingsSnapshot.reloadError();
		return reload ? [...errors, reload] : errors;
	}

	models(): AssistantModels {
		return this.modelsSnapshot.read();
	}

	identity(): LoadedIdentity {
		return this.identitySnapshot.read();
	}

	mcp(): McpCaller {
		if (this.injectedMcp && this.mcpCaller) return this.mcpCaller;
		const signature = mcpConfigSignature(this.agentDir, this.cwd);
		if (this.mcpCaller && this.mcpSignature !== signature) {
			// mcp.json changed while this process stayed alive (daemon): drop the old server
			// connections and let the next caller read the new file. Close after a grace period
			// so a tick already holding the old caller can finish.
			const old = this.mcpCaller;
			this.mcpCaller = undefined;
			const timer = setTimeout(() => void old.close().catch(() => {}), 60_000);
			timer.unref?.();
		}
		if (!this.mcpCaller) {
			this.mcpCaller = createMcpCaller({ agentDir: this.agentDir, cwd: this.cwd });
			this.mcpSignature = signature;
		}
		return this.mcpCaller;
	}

	async completerFor(maxTokens?: number): Promise<Completer> {
		if (this.injectedCompleter) return this.injectedCompleter;
		if (!this.completer) {
			const { complete } = await createAssistantCompleter({
				agentDir: this.agentDir,
				cwd: this.cwd,
				modelRef: this.settings.triageModel,
				maxTokens,
			});
			this.completer = complete;
		}
		return this.completer;
	}

	async close(): Promise<void> {
		// The daemon closes its service and the CLI entry closes it again; make that safe.
		if (this.closed) return;
		this.closed = true;
		await this.mcpCaller?.close();
		this.store.close();
	}
}
