// Runs one task with `agy acp` (Antigravity CLI as an Agent Client Protocol server) and returns its answer.
//
// Read-only runs rely on agy's permission engine: agy asks the client before reading or writing outside
// its workspace and before every shell command. So agy gets an empty scratch workspace, the target
// directory stays outside it, and the client approves only reads and read-only commands (policy.ts).
// A separate app data directory keeps the user's own agy allow rules (for example `command(cp)`) out.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { createInterface } from "node:readline";
import { readOnlyDecision, type PermissionToolCall } from "./policy.ts";

export const THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;
export const DEFAULT_MODEL = "gemini-4-neon";
export const DEFAULT_THINKING = "high";
/** Relative names resolve under ~/.gemini. */
export const APP_DATA_DIR = "antigravity-pi";
const MAX_CONTINUATIONS = 3;

export interface AgyRunOptions {
	task: string;
	/** Directory the task is about. Read-only runs never make it agy's workspace. */
	cwd: string;
	/** Model family such as gemini-4-neon. New sessions default to DEFAULT_MODEL; resumed ones keep theirs unless set. */
	model?: string;
	thinking?: string;
	/** agy agent name, see `agy agents`. */
	agent?: string;
	allowWrites: boolean;
	/** Session id of an earlier run to continue. */
	resume?: string;
	signal?: AbortSignal;
	onProgress?: (progress: AgyProgress) => void;
	/** Command that runs agy; tests substitute a fake. */
	command?: string[];
}

export interface AgyProgress {
	sessionId?: string;
	modelId?: string;
	toolCalls: number;
	lastTool?: string;
	denied: string[];
}

export interface AgyUsage {
	inputTokens: number;
	outputTokens: number;
	cachedReadTokens: number;
	thoughtTokens: number;
	totalTokens: number;
}

export interface AgyRunResult {
	sessionId: string;
	modelId?: string;
	answer: string;
	stopReason: string;
	toolCalls: number;
	denied: string[];
	usage: AgyUsage;
	durationMs: number;
}

interface SessionUpdate {
	sessionUpdate: string;
	content?: { type: string; text?: string };
	title?: string;
	name?: string;
}

interface PermissionRequest {
	toolCall: PermissionToolCall & { name?: string };
	options: { optionId: string; kind: string }[];
}

export async function runAgy(options: AgyRunOptions): Promise<AgyRunResult> {
	const started = Date.now();
	const cwd = await realpath(options.cwd);
	if (!(await stat(cwd)).isDirectory()) throw new Error(`${cwd} is not a directory`);
	if (!options.allowWrites && isInTempDir(cwd)) {
		throw new Error(
			`Read-only runs cannot protect ${cwd}: it is in a temp directory, where agy writes without asking. ` +
				"Use a directory outside the temp directories or allow writes.",
		);
	}
	const workspace = options.allowWrites ? cwd : await mkdtemp(join(tmpdir(), "pi-agy-readonly-"));

	const progress: AgyProgress = { toolCalls: 0, denied: [] };
	let deniedThisTurn: string[] = [];
	let text = "";
	let textSinceTool = "";
	const report = () => options.onProgress?.({ ...progress, denied: [...progress.denied] });

	const [command = "agy", ...prefix] = options.command ?? ["agy"];
	const args = [...prefix, "acp", "--app-data-dir", APP_DATA_DIR];
	if (options.agent) args.push("--agent", options.agent);
	const connection = new AcpConnection(spawn(command, args, { cwd: workspace, stdio: ["pipe", "pipe", "pipe"] }), {
		notification(method, params) {
			const { sessionId, update } = params as { sessionId: string; update: SessionUpdate };
			if (method !== "session/update" || sessionId !== progress.sessionId) return;
			if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
				text += update.content.text ?? "";
				textSinceTool += update.content.text ?? "";
			} else if (update.sessionUpdate === "tool_call") {
				progress.toolCalls++;
				progress.lastTool = update.title ?? update.name;
				textSinceTool = "";
				report();
			}
		},
		request(method, params) {
			if (method !== "session/request_permission") throw new AcpError(-32601, `Method not found: ${method}`);
			const { toolCall, options: choices } = params as PermissionRequest;
			const allow = options.allowWrites || readOnlyDecision(toolCall);
			if (!allow) {
				const action = describe(toolCall);
				progress.denied.push(action);
				deniedThisTurn.push(action);
				progress.lastTool = action;
				report();
			}
			const choice =
				choices.find((o) => o.kind === (allow ? "allow_once" : "reject_once")) ??
				choices.find((o) => o.kind.startsWith(allow ? "allow" : "reject"));
			if (!choice) throw new Error(`agy offered no ${allow ? "allow" : "reject"} option`);
			return { outcome: { outcome: "selected", optionId: choice.optionId } };
		},
	});

	const abort = () => {
		if (progress.sessionId) connection.notify("session/cancel", { sessionId: progress.sessionId });
		setTimeout(() => connection.close(), progress.sessionId ? 5000 : 0).unref();
	};
	options.signal?.addEventListener("abort", abort, { once: true });
	try {
		if (options.signal?.aborted) throw new Error("aborted before start");
		await connection.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: "pi-agy-subagent", version: "0.1.0" },
		});
		const session = (await connection.request(
			options.resume ? "session/resume" : "session/new",
			options.resume
				? { sessionId: options.resume, cwd: workspace, mcpServers: [] }
				: { cwd: workspace, mcpServers: [] },
		)) as { sessionId?: string; models?: { availableModels?: { modelId: string }[] } } | null;
		const sessionId = options.resume ?? session?.sessionId;
		if (!sessionId) throw new Error("agy returned no session id");
		progress.sessionId = sessionId;

		if (!options.resume || options.model || options.thinking) {
			const modelId = resolveModel(
				options,
				session?.models?.availableModels?.map((m) => m.modelId),
			);
			await connection.request("session/set_model", { sessionId, modelId });
			progress.modelId = modelId;
		}
		report();

		const usage: AgyUsage = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, thoughtTokens: 0, totalTokens: 0 };
		let prompt = buildPrompt(options, cwd);
		for (let continuations = 0; ; continuations++) {
			deniedThisTurn = [];
			text = "";
			textSinceTool = "";
			const result = (await connection.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: prompt }],
			})) as { stopReason: string; usage?: Partial<AgyUsage> };
			for (const key of Object.keys(usage) as (keyof AgyUsage)[]) usage[key] += result.usage?.[key] ?? 0;
			if (result.stopReason === "cancelled" || options.signal?.aborted) throw new Error("cancelled");

			// agy ends the turn without an answer when the client denies an action.
			if (!textSinceTool.trim() && deniedThisTurn.length > 0 && continuations < MAX_CONTINUATIONS) {
				prompt =
					`The read-only policy denied: ${deniedThisTurn.join("; ")}. ` +
					"Edits, writes and commands other than read-only inspection are unavailable in this session. " +
					"Continue the original task without them and end with your complete answer.";
				continue;
			}
			const answer = textSinceTool.trim() || text.trim();
			if (!answer) throw new Error(`agy returned no answer (stop reason ${result.stopReason}; session ${sessionId})`);
			return {
				sessionId,
				modelId: progress.modelId,
				answer,
				stopReason: result.stopReason,
				toolCalls: progress.toolCalls,
				denied: progress.denied,
				usage,
				durationMs: Date.now() - started,
			};
		}
	} catch (error) {
		if (options.signal?.aborted) {
			throw new Error(`agy run aborted${progress.sessionId ? ` (session ${progress.sessionId})` : ""}`);
		}
		throw error;
	} finally {
		options.signal?.removeEventListener("abort", abort);
		connection.close();
		if (!options.allowWrites) await rm(workspace, { recursive: true, force: true });
	}
}

function resolveModel(options: AgyRunOptions, available: string[] | undefined): string {
	const family = options.model ?? DEFAULT_MODEL;
	const wanted = `${family}-${options.thinking ?? DEFAULT_THINKING}`;
	if (!available || available.includes(wanted)) return wanted;
	// Some models, such as the orchestrators, have no thinking levels.
	if (!options.thinking && available.includes(family)) return family;
	throw new Error(`agy has no model ${wanted}. Available: ${available.join(", ")}`);
}

function buildPrompt(options: AgyRunOptions, cwd: string): string {
	if (options.allowWrites) return options.task;
	return [
		`You are running read-only. The task is about ${cwd}. Your own workspace is an empty scratch directory, ` +
			`so use absolute paths or start commands with \`cd ${cwd} &&\`.`,
		"You can read files and run read-only commands: ls, cat, head, tail, wc, grep, rg, find, tree, du, stat, file, " +
			"sort, uniq, cut, tr, diff, jq and git status, log, diff, show, blame, grep, ls-files, rev-parse, merge-base. " +
			"Everything else, including edits, writes and other commands, is denied.",
		"Nobody can answer questions during this run: make reasonable assumptions, state them, and end with your complete answer.",
		"",
		"Task:",
		options.task,
	].join("\n");
}

function describe(toolCall: PermissionRequest["toolCall"]): string {
	const command = (toolCall.rawInput as { CommandLine?: unknown } | undefined)?.CommandLine;
	if (typeof command === "string") return command;
	return [toolCall.kind, toolCall.title ?? toolCall.name].filter(Boolean).join(" ") || "unknown action";
}

function isInTempDir(path: string): boolean {
	return [tmpdir(), "/tmp", "/var/tmp"].some((root) => path === root || path.startsWith(root + sep));
}

class AcpError extends Error {
	readonly code: number;
	constructor(code: number, message: string) {
		super(message);
		this.code = code;
	}
}

interface AcpHandlers {
	notification(method: string, params: unknown): void;
	request(method: string, params: unknown): unknown;
}

/** Minimal JSON-RPC 2.0 over newline-delimited stdio, as ACP uses it. */
class AcpConnection {
	private nextId = 0;
	private readonly pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
	private stderr = "";
	private failure: Error | undefined;
	private readonly child: ChildProcess;
	private readonly handlers: AcpHandlers;

	constructor(child: ChildProcess, handlers: AcpHandlers) {
		this.child = child;
		this.handlers = handlers;
		createInterface({ input: child.stdout! }).on("line", (line) => this.receive(line));
		child.stderr!.on("data", (chunk) => (this.stderr = (this.stderr + chunk).slice(-2000)));
		child.stdin!.on("error", () => {}); // A dead agy is reported through "exit".
		child.on("error", (error) => this.fail(new Error(`Could not start agy: ${error.message}`)));
		child.on("exit", (code, signal) => {
			const detail = this.stderr.trim() ? `: ${this.stderr.trim()}` : "";
			this.fail(new Error(`agy acp exited (${signal ?? `code ${code}`})${detail}`));
		});
	}

	request(method: string, params: unknown): Promise<unknown> {
		if (this.failure) return Promise.reject(this.failure);
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			this.pending.set(id, {
				resolve,
				reject: (error) => reject(new Error(`agy ${method} failed: ${error.message}`)),
			});
			this.send({ id, method, params });
		});
	}

	notify(method: string, params: unknown): void {
		this.send({ method, params });
	}

	close(): void {
		if (this.child.exitCode !== null || this.child.signalCode !== null) return;
		this.child.kill("SIGTERM");
		setTimeout(() => this.child.kill("SIGKILL"), 5000).unref();
	}

	private send(message: object): void {
		if (!this.failure) this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
	}

	private fail(error: Error): void {
		this.failure ??= error;
		for (const { reject } of this.pending.values()) reject(this.failure);
		this.pending.clear();
	}

	private receive(line: string): void {
		let message: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: AcpError };
		try {
			message = JSON.parse(line);
		} catch {
			this.stderr = (this.stderr + line + "\n").slice(-2000);
			return;
		}
		if (message.method !== undefined && message.id !== undefined) {
			const id = message.id;
			Promise.resolve()
				.then(() => this.handlers.request(message.method!, message.params))
				.then(
					(result) => this.send({ id, result }),
					(error: Error) =>
						this.send({ id, error: { code: (error as AcpError).code ?? -32603, message: error.message } }),
				);
		} else if (message.method !== undefined) {
			this.handlers.notification(message.method, message.params);
		} else {
			const waiter = this.pending.get(message.id as number);
			this.pending.delete(message.id as number);
			if (message.error)
				waiter?.reject(new AcpError(message.error.code, `${message.error.message} (${message.error.code})`));
			else waiter?.resolve(message.result);
		}
	}
}
