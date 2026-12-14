/**
 * Shared construction and cached config for one assistant instance. CLI, TUI, mock ticks and the
 * desktop all build the same runtime: store, settings, models, identity, MCP and the model
 * completer. File-backed config is cached by mtime, so a tick sees edits without restarting the
 * process and a run never re-reads the same file several times.
 */

import { statSync } from "node:fs";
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
	private completer: Completer | undefined;
	private readonly injectedCompleter: Completer | undefined;
	private closed = false;

	constructor(options: AssistantRuntimeOptions) {
		this.agentDir = options.agentDir;
		this.cwd = options.cwd;
		this.store = options.store ?? AssistantStore.open(options.agentDir);
		this.mcpCaller = options.mcp;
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
		this.mcpCaller ??= createMcpCaller({ agentDir: this.agentDir, cwd: this.cwd });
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
