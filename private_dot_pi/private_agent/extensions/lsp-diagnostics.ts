// LSP diagnostics for pi, re-homing two oh-my-pi techniques (survey 2026-11-19):
//
//   1. a DiagnosticsLedger in front of the lsp_diagnostics tool and the post-edit delivery:
//      only diagnostics not already reported for that file enter context. Identity is the
//      message with its `path:line:col ` prefix stripped, so a stable error is not re-billed
//      every turn (same idea as caretaker's findings dedupe).
//   2. Deferred diagnostics: an edit/write warms the language server at tool_call (the
//      mutation start), syncs the new text in tool_result, and returns without waiting. When
//      the server publishes diagnostics for that version, fresh ones are written through as a
//      steer message (pi.sendMessage) before the next model call — no synchronous LSP wait in
//      the tool result. A newer mutation on the same path drops the older pending delivery.
//
// pi has no built-in lsp tool (checked 2026-12-19); this extension provides the diagnostics
// tool itself. Servers are looked up on PATH and started lazily per (server, project root).
// Optional overrides/additions: ~/.pi/agent/lsp.json (or PI_LSP_CONFIG), shape
//   {"servers": [{"id":"pyright","bin":"pyright-langserver","args":["--stdio"],
//                 "extensions":[".py"],"languageIdByExtension":{".py":"python"},
//                 "rootMarkers":["pyproject.toml"]}]}
// An entry with the same id replaces the default; "enabled": false removes it.
//
// Import only types from the pi package so Node's type stripping can load this in the
// extension test suite; the parameter schema is plain JSON Schema for the same reason.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface ServerDef {
	id: string;
	bin: string;
	args?: string[];
	extensions: string[];
	languageIdByExtension?: Record<string, string>;
	rootMarkers?: string[];
	env?: Record<string, string>;
	enabled?: boolean;
}

export const DEFAULT_SERVERS: ServerDef[] = [
	{
		id: "pyright",
		bin: "pyright-langserver",
		args: ["--stdio"],
		extensions: [".py", ".pyi"],
		languageIdByExtension: { ".py": "python", ".pyi": "python" },
		rootMarkers: ["pyrightconfig.json", "pyproject.toml", "uv.lock", "setup.py", "requirements.txt"],
	},
	{
		id: "typescript",
		bin: "typescript-language-server",
		args: ["--stdio"],
		extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
		languageIdByExtension: {
			".ts": "typescript",
			".tsx": "typescriptreact",
			".js": "javascript",
			".jsx": "javascriptreact",
			".mjs": "javascript",
			".cjs": "javascript",
		},
		rootMarkers: ["tsconfig.json", "package.json", "jsconfig.json"],
	},
	{
		id: "gopls",
		bin: "gopls",
		args: ["serve"],
		extensions: [".go"],
		languageIdByExtension: { ".go": "go" },
		rootMarkers: ["go.mod", "go.work"],
	},
	{
		id: "rust-analyzer",
		bin: "rust-analyzer",
		extensions: [".rs"],
		languageIdByExtension: { ".rs": "rust" },
		rootMarkers: ["Cargo.toml"],
	},
	{
		id: "clangd",
		bin: "clangd",
		args: ["--background-index"],
		extensions: [".c", ".h", ".cpp", ".hpp", ".cc", ".cxx"],
		languageIdByExtension: { ".c": "c", ".h": "c", ".cpp": "cpp", ".hpp": "cpp", ".cc": "cpp", ".cxx": "cpp" },
		rootMarkers: ["compile_commands.json", "CMakeLists.txt"],
	},
];

export function loadServers(configPath?: string): ServerDef[] {
	const servers = DEFAULT_SERVERS.filter((s) => s.enabled !== false).map((s) => ({
		...s,
		args: s.args ? [...s.args] : undefined,
	}));
	const path = configPath ?? process.env.PI_LSP_CONFIG ?? join(homedir(), ".pi", "agent", "lsp.json");
	if (!existsSync(path)) return servers;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return servers;
	}
	const list = Array.isArray(parsed)
		? parsed
		: (parsed as { servers?: unknown })?.servers;
	if (!Array.isArray(list)) return servers;
	for (const raw of list) {
		if (!raw || typeof raw !== "object" || typeof (raw as ServerDef).id !== "string") continue;
		const entry = raw as ServerDef;
		const at = servers.findIndex((s) => s.id === entry.id);
		if (entry.enabled === false) {
			if (at >= 0) servers.splice(at, 1);
			continue;
		}
		if (typeof entry.bin !== "string" || !Array.isArray(entry.extensions)) continue;
		if (at >= 0) servers[at] = entry;
		else servers.push(entry);
	}
	return servers;
}

export function findServer(absPath: string, servers: ServerDef[]): ServerDef | undefined {
	const ext = extname(absPath).toLowerCase();
	return servers.find((s) => s.extensions.map((e) => e.toLowerCase()).includes(ext));
}

export function findRoot(absPath: string, markers: string[]): string {
	const start = dirname(resolve(absPath));
	let dir = start;
	for (let i = 0; i < 64; i++) {
		if (markers.some((m) => existsSync(join(dir, m)))) return dir;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return start;
}

const LOCATION_PREFIX_RE = /^.*?:\d+:\d+\s+/;

export function diagnosticIdentity(message: string): string {
	return message.replace(LOCATION_PREFIX_RE, "");
}

export class DiagnosticsLedger {
	#seen = new Map<string, Set<string>>();

	reduce(absPath: string, messages: string[]): { fresh: string[]; total: number; dropped: number } {
		const previous = this.#seen.get(absPath);
		const current = new Set<string>();
		const fresh: string[] = [];
		for (const message of messages) {
			const identity = diagnosticIdentity(message);
			current.add(identity);
			if (!previous?.has(identity)) fresh.push(message);
		}
		if (current.size === 0) this.#seen.delete(absPath);
		else this.#seen.set(absPath, current);
		return { fresh, total: messages.length, dropped: messages.length - fresh.length };
	}

	clear(): void {
		this.#seen.clear();
	}
}

export interface LspDiagnostic {
	range?: { start?: { line?: number; character?: number } };
	severity?: number;
	code?: string | number | { value?: string | number };
	source?: string;
	message?: string;
}

const SEVERITY: Record<number, string> = { 1: "error", 2: "warning", 3: "info", 4: "hint" };

export function formatDiagnostic(absPath: string, cwd: string, diag: LspDiagnostic): string {
	const line = (diag.range?.start?.line ?? 0) + 1;
	const col = (diag.range?.start?.character ?? 0) + 1;
	const path = relative(cwd, absPath) || basename(absPath);
	const severity = SEVERITY[diag.severity ?? 1] ?? "diagnostic";
	const codeValue = typeof diag.code === "object" && diag.code !== null ? diag.code.value : diag.code;
	const code = codeValue !== undefined && codeValue !== "" ? ` [${String(codeValue)}]` : "";
	return `${path}:${line}:${col} ${severity}${code}: ${String(diag.message ?? "").replace(/\s+/g, " ").trim()}`;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

type PublishListener = (absPath: string, diagnostics: LspDiagnostic[], version?: number) => void;

/** Minimal LSP client: stdio JSON-RPC framing, initialize, didOpen/didChange, push diagnostics. */
export class LspConnection {
	#def: ServerDef;
	#root: string;
	#proc: ChildProcessWithoutNullStreams | null = null;
	#buffer = Buffer.alloc(0);
	#nextId = 1;
	#pending = new Map<number, PendingRequest>();
	#listeners = new Set<PublishListener>();
	#docs = new Map<string, { uri: string; version: number; languageId: string }>();
	#ready: Promise<void> | null = null;
	#stderr = "";
	#exited = false;

	constructor(def: ServerDef, root: string) {
		this.#def = def;
		this.#root = root;
	}

	get id(): string {
		return this.#def.id;
	}

	start(): Promise<void> {
		if (!this.#ready) this.#ready = this.#doStart();
		return this.#ready;
	}

	async #doStart(): Promise<void> {
		const proc = spawn(this.#def.bin, this.#def.args ?? [], {
			cwd: this.#root,
			env: { ...process.env, ...(this.#def.env ?? {}) },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.#proc = proc;
		proc.on("error", (err) => this.#failAll(new Error(`spawn ${this.#def.bin}: ${err.message}`)));
		proc.on("exit", (code) => {
			this.#exited = true;
			const detail = this.#stderr.trim().split("\n").slice(-2).join(" / ");
			this.#failAll(new Error(`${this.#def.bin} exited (${code})${detail ? `: ${detail}` : ""}`));
		});
		proc.stdout.on("data", (chunk: Buffer) => this.#onData(chunk));
		proc.stderr.on("data", (chunk: Buffer) => {
			this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-2000);
		});
		await this.request(
			"initialize",
			{
				processId: process.pid,
				rootUri: pathToFileURL(this.#root).href,
				workspaceFolders: [{ uri: pathToFileURL(this.#root).href, name: basename(this.#root) }],
				capabilities: {
					textDocument: { publishDiagnostics: { relatedInformation: false } },
					workspace: { configuration: false },
				},
			},
			20_000,
		);
		if (this.#exited) throw new Error(`${this.#def.bin} exited during initialize`);
		this.notify("initialized", {});
	}

	#failAll(error: Error): void {
		for (const [id, pending] of this.#pending) {
			clearTimeout(pending.timer);
			pending.reject(error);
			this.#pending.delete(id);
		}
	}

	notify(method: string, params: unknown): void {
		this.#send({ jsonrpc: "2.0", method, params: params ?? null });
	}

	request(method: string, params: unknown, timeoutMs = 20_000): Promise<unknown> {
		return new Promise((resolvePromise, rejectPromise) => {
			const id = this.#nextId++;
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				rejectPromise(new Error(`LSP ${method} timed out after ${timeoutMs} ms`));
			}, timeoutMs);
			timer.unref?.();
			this.#pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
			this.#send({ jsonrpc: "2.0", id, method, params: params ?? null });
		});
	}

	#send(message: unknown): void {
		const proc = this.#proc;
		if (!proc || this.#exited || !proc.stdin.writable) return;
		const body = JSON.stringify(message);
		try {
			proc.stdin.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
		} catch {
			// The exit/error handler rejects pending requests; a closed pipe is not fatal here.
		}
	}

	#onData(chunk: Buffer): void {
		this.#buffer = Buffer.concat([this.#buffer, chunk]);
		for (;;) {
			const headerEnd = this.#buffer.indexOf("\r\n\r\n");
			if (headerEnd < 0) return;
			const header = this.#buffer.subarray(0, headerEnd).toString("utf8");
			const match = /Content-Length:\s*(\d+)/i.exec(header);
			if (!match) {
				this.#buffer = this.#buffer.subarray(headerEnd + 4);
				continue;
			}
			const length = Number(match[1]);
			const total = headerEnd + 4 + length;
			if (this.#buffer.length < total) return;
			const body = this.#buffer.subarray(headerEnd + 4, total).toString("utf8");
			this.#buffer = this.#buffer.subarray(total);
			let message: Record<string, unknown>;
			try {
				message = JSON.parse(body) as Record<string, unknown>;
			} catch {
				continue;
			}
			this.#handleMessage(message);
		}
	}

	#handleMessage(message: Record<string, unknown>): void {
		const id = message.id;
		const method = message.method;
		if (id !== undefined && method === undefined) {
			const pending = this.#pending.get(Number(id));
			if (!pending) return;
			this.#pending.delete(Number(id));
			clearTimeout(pending.timer);
			const error = message.error as { message?: string } | undefined;
			if (error) pending.reject(new Error(error.message ?? "LSP request failed"));
			else pending.resolve(message.result);
			return;
		}
		if (typeof method !== "string") return;
		if (id !== undefined) {
			// Server-to-client request: answer instead of leaving the server blocked.
			this.#send({
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: `pi lsp-diagnostics: unsupported ${method}` },
			});
			return;
		}
		if (method === "textDocument/publishDiagnostics") {
			const params = (message.params ?? {}) as {
				uri?: string;
				version?: number;
				diagnostics?: LspDiagnostic[];
			};
			if (typeof params.uri !== "string") return;
			let absPath: string;
			try {
				absPath = fileURLToPath(params.uri);
			} catch {
				return;
			}
			const diagnostics = Array.isArray(params.diagnostics) ? params.diagnostics : [];
			const version = typeof params.version === "number" ? params.version : undefined;
			for (const listener of [...this.#listeners]) {
				try {
					listener(absPath, diagnostics, version);
				} catch {
					// A broken listener must not break the LSP stream.
				}
			}
		}
	}

	subscribe(listener: PublishListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Open or sync a document with the full current text; returns the LSP document version. */
	syncDocument(absPath: string, text: string): number {
		const existing = this.#docs.get(absPath);
		const ext = extname(absPath).toLowerCase();
		const languageId = this.#def.languageIdByExtension?.[ext] ?? "plaintext";
		if (!existing) {
			const uri = pathToFileURL(absPath).href;
			this.#docs.set(absPath, { uri, version: 1, languageId });
			this.notify("textDocument/didOpen", {
				textDocument: { uri, languageId, version: 1, text },
			});
			return 1;
		}
		existing.version += 1;
		const version = existing.version;
		this.notify("textDocument/didChange", {
			textDocument: { uri: existing.uri, version },
			contentChanges: [{ text }],
		});
		return version;
	}

	async close(): Promise<void> {
		const proc = this.#proc;
		if (!proc) return;
		try {
			await this.request("shutdown", null, 500);
		} catch {
			// best effort
		}
		this.notify("exit", null);
		this.#failAll(new Error("LSP connection closed"));
		try {
			proc.kill();
		} catch {
			// already gone
		}
		this.#proc = null;
	}
}

interface ClientEntry {
	conn: LspConnection;
	promise: Promise<void>;
	error?: string;
}

export default function lspDiagnostics(pi: ExtensionAPI) {
	const servers = loadServers();
	const ledger = new DiagnosticsLedger();
	const clients = new Map<string, ClientEntry>();
	const pendingByCall = new Map<string, { path: string; token: number; cwd: string }>();
	const latestMutation = new Map<string, number>();
	const pendingDelivery = new Map<string, { token: number; docVersion: number; cleanup: () => void }>();
	const warming = new Map<string, Promise<void>>();
	let mutationSeq = 0;

	function resolvePath(cwd: string, path: string): string {
		return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
	}

	function clientEntry(absPath: string): { entry: ClientEntry; def: ServerDef; root: string } | null {
		const def = findServer(absPath, servers);
		if (!def) return null;
		const root = findRoot(absPath, def.rootMarkers ?? []);
		const key = `${def.id}\0${root}`;
		let entry = clients.get(key);
		if (!entry) {
			const conn = new LspConnection(def, root);
			entry = { conn, promise: conn.start() };
			entry.promise = entry.promise.catch((err: unknown) => {
				entry!.error = err instanceof Error ? err.message : String(err);
				throw err;
			});
			// Avoid an unhandled rejection when the prewarm path starts a server that never came up.
			entry.promise.catch(() => {});
			clients.set(key, entry);
		}
		return { entry, def, root };
	}

	async function getClient(absPath: string): Promise<{ conn: LspConnection; def: ServerDef; root: string }> {
		const found = clientEntry(absPath);
		if (!found) {
			const ext = extname(absPath) || basename(absPath);
			throw new Error(`No LSP server configured for ${ext}`);
		}
		if (found.entry.error) throw new Error(`Could not start ${found.def.bin}: ${found.entry.error}`);
		await found.entry.promise;
		return { conn: found.entry.conn, def: found.def, root: found.root };
	}

	function clearPending(absPath: string): void {
		const pending = pendingDelivery.get(absPath);
		if (!pending) return;
		pending.cleanup();
		pendingDelivery.delete(absPath);
	}

	function prewarm(absPath: string): Promise<void> {
		const existing = warming.get(absPath);
		if (existing) return existing;
		const run = (async () => {
			try {
				const { conn } = await getClient(absPath);
				const text = await readFile(absPath, "utf8");
				conn.syncDocument(absPath, text);
			} catch {
				// No server installed (or file unreadable): nothing to prewarm; finalize retries.
			} finally {
				warming.delete(absPath);
			}
		})();
		warming.set(absPath, run);
		return run;
	}

	function formatBatch(absPath: string, cwd: string, messages: string[]): string {
		return `${relative(cwd, absPath) || basename(absPath)}:\n${messages.join("\n")}`;
	}

	async function finalizeMutation(absPath: string, token: number, cwd: string): Promise<void> {
		if (latestMutation.get(absPath) !== token) return;
		const warm = warming.get(absPath);
		if (warm) await warm;
		if (latestMutation.get(absPath) !== token) return;
		let text: string;
		try {
			text = await readFile(absPath, "utf8");
		} catch {
			return;
		}
		let client: { conn: LspConnection; def: ServerDef; root: string };
		try {
			client = await getClient(absPath);
		} catch {
			return; // deferred delivery is silent when the server cannot start
		}
		if (latestMutation.get(absPath) !== token) return;
		clearPending(absPath);
		let unsubscribe = () => {};
		const timer = setTimeout(() => {
			if (pendingDelivery.get(absPath)?.token === token) clearPending(absPath);
		}, 15_000);
		timer.unref?.();
		const cleanup = () => {
			unsubscribe();
			clearTimeout(timer);
		};
		unsubscribe = client.conn.subscribe((changedPath, diagnostics, version) => {
			if (changedPath !== absPath) return;
			const pending = pendingDelivery.get(absPath);
			if (!pending || pending.token !== token) return;
			if (version !== undefined && version < pending.docVersion) return;
			clearPending(absPath);
			const messages = diagnostics.map((d) => formatDiagnostic(absPath, cwd, d));
			const reduced = ledger.reduce(absPath, messages);
			if (reduced.fresh.length === 0) return;
			const body = formatBatch(absPath, cwd, reduced.fresh);
			pi.sendMessage(
				{
					customType: "lsp-diagnostics",
					content: `LSP diagnostics (${client.def.id}) — ${reduced.fresh.length} new:\n${body}`,
					display: true,
					details: {
						path: absPath,
						server: client.def.id,
						fresh: reduced.fresh.length,
						unchanged: reduced.dropped,
					},
				},
				{ deliverAs: "steer" },
			);
		});
		const docVersion = client.conn.syncDocument(absPath, text);
		pendingDelivery.set(absPath, { token, docVersion, cleanup });
	}

	pi.on("session_start", async () => {
		ledger.clear();
		for (const path of [...pendingDelivery.keys()]) clearPending(path);
		pendingByCall.clear();
		latestMutation.clear();
	});

	pi.on("session_shutdown", async () => {
		for (const path of [...pendingDelivery.keys()]) clearPending(path);
		for (const entry of clients.values()) entry.conn.close().catch(() => {});
		clients.clear();
	});

	pi.on("tool_call", async (event: any, ctx: any) => {
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		const path = event.input?.path;
		if (typeof path !== "string") return;
		const absPath = resolvePath(ctx.cwd ?? process.cwd(), path);
		const token = ++mutationSeq;
		latestMutation.set(absPath, token);
		pendingByCall.set(event.toolCallId, { path: absPath, token, cwd: ctx.cwd ?? process.cwd() });
		prewarm(absPath);
	});

	pi.on("tool_result", async (event: any) => {
		const rec = pendingByCall.get(event.toolCallId);
		if (!rec) return;
		pendingByCall.delete(event.toolCallId);
		if (event.isError) return;
		// Deliberately not awaited: deferred diagnostics write through when the server catches up.
		finalizeMutation(rec.path, rec.token, rec.cwd).catch(() => {});
		return undefined;
	});

	pi.registerTool({
		name: "lsp_diagnostics",
		label: "LSP diagnostics",
		description:
			"Get fresh diagnostics (errors/warnings) for one file from its language server. " +
			"Diagnostics already reported for that file are omitted; if the server is not running it starts lazily.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string", description: "File path to check (absolute or relative to the cwd)." },
			},
			required: ["path"],
			additionalProperties: false,
		},
		async execute(_toolCallId: string, params: { path: string }, signal: AbortSignal | undefined, _onUpdate: any, ctx: any) {
			const absPath = resolvePath(ctx.cwd ?? process.cwd(), params.path);
			let client: { conn: LspConnection; def: ServerDef; root: string };
			try {
				client = await getClient(absPath);
			} catch (err) {
				return {
					content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }],
					details: { path: absPath, diagnostics: 0 },
				};
			}
			let text: string;
			try {
				text = await readFile(absPath, "utf8");
			} catch (err) {
				return {
					content: [{ type: "text" as const, text: `Cannot read ${absPath}: ${err instanceof Error ? err.message : String(err)}` }],
					details: { path: absPath, diagnostics: 0 },
				};
			}
			let docVersion = 0;
			let unsubscribe = () => {};
			const diagnostics = await new Promise<LspDiagnostic[]>((resolveWait) => {
				let settled = false;
				const finish = (value: LspDiagnostic[]) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					unsubscribe();
					resolveWait(value);
				};
				const timer = setTimeout(() => finish([]), 5_000);
				timer.unref?.();
				const listener: PublishListener = (changedPath, diags, version) => {
					if (changedPath !== absPath) return;
					if (version !== undefined && version < docVersion) return;
					finish(diags);
				};
				unsubscribe = client.conn.subscribe(listener);
				if (signal) {
					if (signal.aborted) finish([]);
					else signal.addEventListener("abort", () => finish([]), { once: true });
				}
				docVersion = client.conn.syncDocument(absPath, text);
			});
			const cwd = ctx.cwd ?? process.cwd();
			const messages = diagnostics.map((d) => formatDiagnostic(absPath, cwd, d));
			const reduced = ledger.reduce(absPath, messages);
			let body: string;
			if (reduced.total === 0) body = `No diagnostics for ${relative(cwd, absPath) || absPath}.`;
			else if (reduced.fresh.length === 0) {
				body = `No new diagnostics for ${relative(cwd, absPath) || absPath} (${reduced.dropped} unchanged).`;
			} else {
				const unchanged = reduced.dropped ? `\n(${reduced.dropped} unchanged omitted)` : "";
				body = `LSP diagnostics (${client.def.id}, v${docVersion}):\n${reduced.fresh.join("\n")}${unchanged}`;
			}
			return {
				content: [{ type: "text" as const, text: body }],
				details: {
					path: absPath,
					server: client.def.id,
					total: reduced.total,
					fresh: reduced.fresh.length,
					unchanged: reduced.dropped,
				},
			};
		},
	});
}
