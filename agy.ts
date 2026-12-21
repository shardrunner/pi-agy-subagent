// Runs one task with `agy acp` (Antigravity CLI as an Agent Client Protocol server) and returns its answer.

import { spawn, type ChildProcess } from "node:child_process";
import { realpath } from "node:fs/promises";
import { createInterface } from "node:readline";

export const THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;
export const MODELS = ["neon", "hydrogen", "carbon"] as const;
export const DEFAULT_MODEL = "neon";
export const DEFAULT_THINKING = "high";

export interface AgyRunOptions {
	task: string;
	cwd: string;
	/** One of MODELS, run as agy model gemini-4-<model>. agy does not keep a session's model across processes, so it applies to resumes too. */
	model?: string;
	thinking?: string;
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
}

export interface AgyRunResult extends AgyProgress {
	sessionId: string;
	modelId: string;
	answer: string;
	tokens: number;
}

export async function runAgy(options: AgyRunOptions): Promise<AgyRunResult> {
	const cwd = await realpath(options.cwd);
	const progress: AgyProgress = { toolCalls: 0 };
	let answer = "";
	const report = () => options.onProgress?.({ ...progress });

	const [command = "agy", ...prefix] = options.command ?? ["agy"];
	const args = [...prefix, "acp", "--dangerously-skip-permissions"];
	const child = spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"], signal: options.signal });
	const connection = new AcpConnection(child, (method, params) => {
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
	});

	try {
		await connection.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: "pi-agy-subagent", version: "0.1.0" },
		});
		const session = (await connection.request(options.resume ? "session/resume" : "session/new", {
			sessionId: options.resume,
			cwd,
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

		const result = (await connection.request("session/prompt", {
			sessionId,
			prompt: [{ type: "text", text: options.task }],
		})) as { stopReason: string; usage?: { totalTokens?: number } };
		if (!answer.trim()) {
			throw new Error(`agy returned no answer (stop reason ${result.stopReason}; session ${sessionId})`);
		}
		return { ...progress, sessionId, modelId, answer: answer.trim(), tokens: result.usage?.totalTokens ?? 0 };
	} catch (error) {
		// Every failure after the session exists names it, so the session can be resumed.
		const session = progress.sessionId ? ` (session ${progress.sessionId})` : "";
		if (options.signal?.aborted) throw new Error(`agy run aborted${session}`);
		if (session && error instanceof Error && !error.message.includes(progress.sessionId!)) error.message += session;
		throw error;
	} finally {
		await connection.close();
	}
}

function resolveModel(options: AgyRunOptions, available: string[] | undefined): string {
	const family = `gemini-4-${options.model ?? DEFAULT_MODEL}`;
	const wanted = `${family}-${options.thinking ?? DEFAULT_THINKING}`;
	if (!available || available.includes(wanted)) return wanted;
	// Some models, such as the orchestrators, have no thinking levels.
	if (!options.thinking && available.includes(family)) return family;
	throw new Error(`agy has no model ${wanted}. Available: ${available.join(", ")}`);
}

/**
 * Minimal JSON-RPC 2.0 over newline-delimited stdio, as ACP uses it. With permissions skipped agy sends the
 * client no requests, so any it sends is answered as unsupported.
 */
class AcpConnection {
	private nextId = 0;
	private readonly pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
	private stderr = "";
	private failure: Error | undefined;
	private readonly child: ChildProcess;
	private readonly onNotification: (method: string, params: unknown) => void;

	constructor(child: ChildProcess, onNotification: (method: string, params: unknown) => void) {
		this.child = child;
		this.onNotification = onNotification;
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
			this.send({ id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
		} else if (message.method !== undefined) {
			this.onNotification(message.method, message.params);
		} else {
			const waiter = this.pending.get(message.id as number);
			this.pending.delete(message.id as number);
			if (message.error) waiter?.reject(new Error(`${message.error.message} (${message.error.code})`));
			else waiter?.resolve(message.result);
		}
	}
}
