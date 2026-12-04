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
import { READ_ONLY_COMMANDS, readOnlyDecision, type PermissionToolCall } from "./policy.ts";

export const THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;
export const DEFAULT_MODEL = "gemini-4-neon";
export const DEFAULT_THINKING = "high";
/** Relative names resolve under ~/.gemini. */
const APP_DATA_DIR = "antigravity-pi";
// A long review can hit several denials; each one ends agy's turn.
const MAX_CONTINUATIONS = 10;

export interface AgyRunOptions {
	task: string;
	/** Directory the task is about. Read-only runs never make it agy's workspace. */
	cwd: string;
	/** Model family such as gemini-4-neon. agy does not keep a session's model across processes, so it applies to resumes too. */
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

export interface AgyRunResult extends AgyProgress {
	sessionId: string;
	modelId: string;
	answer: string;
	tokens: number;
}

interface PermissionRequest {
	toolCall: PermissionToolCall;
	options: { optionId: string; kind: string }[];
}

export async function runAgy(options: AgyRunOptions): Promise<AgyRunResult> {
	const cwd = await realpath(options.cwd);
	if (!(await stat(cwd)).isDirectory()) throw new Error(`${cwd} is not a directory`);
	if (!options.allowWrites && (await isInTempDir(cwd))) {
		throw new Error(
			`Read-only runs cannot protect ${cwd}: it is in a temp directory, where agy writes without asking. ` +
				"Use a directory outside the temp directories or allow writes.",
		);
	}
	const workspace = options.allowWrites ? cwd : await mkdtemp(join(tmpdir(), "pi-agy-readonly-"));

	const progress: AgyProgress = { toolCalls: 0, denied: [] };
	let answer = "";
	const report = () => options.onProgress?.({ ...progress, denied: [...progress.denied] });

	const [command = "agy", ...prefix] = options.command ?? ["agy"];
	const args = [...prefix, "acp", "--app-data-dir", APP_DATA_DIR];
	if (options.agent) args.push("--agent", options.agent);
	const child = spawn(command, args, { cwd: workspace, stdio: ["pipe", "pipe", "pipe"], signal: options.signal });
	const connection = new AcpConnection(child, {
		notification(method, params) {
			if (method !== "session/update") return;
			const { sessionId, update } = params as {
				sessionId: string;
				update: { sessionUpdate: string; content?: { type: string; text?: string }; title?: string };
			};
			if (sessionId !== progress.sessionId) return;
			if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
				answer += update.content.text ?? "";
			} else if (update.sessionUpdate === "tool_call") {
				// The answer is the text after the last tool call.
				answer = "";
				progress.toolCalls++;
				progress.lastTool = update.title;
				report();
			}
		},
		request(method, params) {
			if (method !== "session/request_permission") throw new Error(`Method not found: ${method}`);
			const { toolCall, options: choices } = params as PermissionRequest;
			const allow = options.allowWrites || readOnlyDecision(toolCall);
			if (!allow) {
				progress.denied.push(describe(toolCall));
				progress.lastTool = describe(toolCall);
				report();
			}
			const choice = choices.find((o) => o.kind === (allow ? "allow_once" : "reject_once"));
			if (!choice) throw new Error(`agy offered no ${allow ? "allow_once" : "reject_once"} option`);
			return { outcome: { outcome: "selected", optionId: choice.optionId } };
		},
	});

	try {
		await connection.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: "pi-agy-subagent", version: "0.1.0" },
		});
		const session = (await connection.request(options.resume ? "session/resume" : "session/new", {
			sessionId: options.resume,
			cwd: workspace,
			mcpServers: [],
		})) as { sessionId?: string; models?: { availableModels?: { modelId: string }[] } } | null;
		const sessionId = options.resume ?? session?.sessionId;
		if (!sessionId) throw new Error("agy returned no session id");
		progress.sessionId = sessionId;

		const modelId = resolveModel(
			options,
			session?.models?.availableModels?.map((m) => m.modelId),
		);
		await connection.request("session/set_model", { sessionId, modelId });
		progress.modelId = modelId;
		report();

		let tokens = 0;
		let prompt = buildPrompt(options, cwd);
		for (let continuations = 0; ; continuations++) {
			const deniedBefore = progress.denied.length;
			answer = "";
			const result = (await connection.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: prompt }],
			})) as { stopReason: string; usage?: { totalTokens?: number } };
			tokens += result.usage?.totalTokens ?? 0;

			// agy ends the turn without an answer when the client denies an action.
			const denied = progress.denied.slice(deniedBefore);
			if (!answer.trim() && denied.length > 0 && continuations < MAX_CONTINUATIONS) {
				prompt =
					`The read-only policy denied: ${denied.join("; ")}. ` +
					"Edits, writes and commands other than read-only inspection are unavailable in this session. " +
					"Continue the original task without them and end with your complete answer.";
				continue;
			}
			if (!answer.trim()) {
				const deniedNote = denied.length ? `; denied: ${denied.join("; ")}` : "";
				throw new Error(`agy returned no answer (stop reason ${result.stopReason}; session ${sessionId}${deniedNote})`);
			}
			return { ...progress, sessionId, modelId, answer: answer.trim(), tokens };
		}
	} catch (error) {
		if (options.signal?.aborted) {
			throw new Error(`agy run aborted${progress.sessionId ? ` (session ${progress.sessionId})` : ""}`);
		}
		throw error;
	} finally {
		await connection.close();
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
		`You can read files and run these read-only commands: ${READ_ONLY_COMMANDS}. ` +
			"Everything else, including edits, writes and other commands, is denied.",
		"Nobody can answer questions during this run: make reasonable assumptions, state them, and end with your complete answer.",
		"",
		"Task:",
		options.task,
	].join("\n");
}

function describe(toolCall: PermissionToolCall): string {
	const command = (toolCall.rawInput as { CommandLine?: unknown } | undefined)?.CommandLine;
	if (typeof command === "string") return command;
	return [toolCall.kind, toolCall.title].filter(Boolean).join(" ") || "unknown action";
}

async function isInTempDir(path: string): Promise<boolean> {
	const roots = await Promise.all([tmpdir(), "/tmp", "/var/tmp"].map((root) => realpath(root).catch(() => root)));
	return roots.some((root) => path === root || path.startsWith(root + sep));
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
		createInterface({ input: child.stdout! }).on("line", (line) => {
			try {
				this.receive(line);
			} catch (error) {
				this.fail(new Error(`Unexpected message from agy: ${(error as Error).message}: ${line.slice(0, 200)}`));
				child.kill("SIGTERM");
			}
		});
		child.stderr!.on("data", (chunk) => (this.stderr = (this.stderr + chunk).slice(-2000)));
		child.stdin!.on("error", () => {}); // A dead agy is reported through "exit".
		child.on("error", (error) => this.fail(new Error(`Could not run agy: ${error.message}`)));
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

	/** Stops agy and waits until it has exited. */
	async close(): Promise<void> {
		if (this.child.exitCode !== null || this.child.signalCode !== null) return;
		const exited = new Promise((resolve) => this.child.once("exit", resolve));
		this.child.kill("SIGTERM");
		const timer = setTimeout(() => this.child.kill("SIGKILL"), 5000);
		await exited;
		clearTimeout(timer);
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
		let message: {
			id?: number | string;
			method?: string;
			params?: unknown;
			result?: unknown;
			error?: { code: number; message: string };
		};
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
					(error: Error) => this.send({ id, error: { code: -32603, message: error.message } }),
				);
		} else if (message.method !== undefined) {
			this.handlers.notification(message.method, message.params);
		} else {
			const waiter = this.pending.get(message.id as number);
			this.pending.delete(message.id as number);
			if (message.error) waiter?.reject(new Error(`${message.error.message} (${message.error.code})`));
			else waiter?.resolve(message.result);
		}
	}
}
