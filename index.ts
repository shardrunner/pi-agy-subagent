import { StringEnum } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	type ExtensionAPI,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import { DEFAULT_MODEL, DEFAULT_THINKING, MODELS, runAgy, THINKING_LEVELS, type AgyProgress } from "./agy.ts";

const Params = Type.Object({
	task: Type.String({
		minLength: 1,
		description: "Complete instructions; the agent sees nothing of this conversation",
	}),
	cwd: Type.Optional(Type.String({ description: "Default: current working directory" })),
	model: Type.Optional(StringEnum(MODELS, { description: `Default: ${DEFAULT_MODEL}` })),
	thinking: Type.Optional(StringEnum(THINKING_LEVELS, { description: `Default: ${DEFAULT_THINKING}` })),
	resume: Type.Optional(Type.String({ description: "Session id from an earlier result" })),
});

interface Details extends AgyProgress {
	tokens?: number;
	fullOutputPath?: string;
}

/** Custom entry recording each run's settings. Calls from codemode scripts leave no tool result in the transcript. */
const SESSION_ENTRY = "agy-session";

interface SessionRecord {
	sessionId: string;
	model?: string;
	thinking?: string;
}

/** Model and thinking of the latest run of an agy session on this branch, which a resume reuses. */
export function resumeSettings(branch: SessionEntry[], sessionId: string): { model?: string; thinking?: string } {
	for (const entry of branch.toReversed()) {
		if (entry.type !== "custom" || entry.customType !== SESSION_ENTRY) continue;
		const record = entry.data as SessionRecord;
		if (record.sessionId === sessionId) return { model: record.model, thinking: record.thinking };
	}
	return {};
}

/** @param command Command that runs agy; tests substitute a fake. */
export default function (pi: ExtensionAPI, command?: string[]) {
	// A tool such as codemode reports only what its script returns, so the ids of sessions run
	// inside it are collected here, by calling tool, and appended to the top-level result.
	const nestedIds = new Map<string, string[]>();
	pi.on("tool_result", (event) => {
		const ids = nestedIds.get(event.toolCallId) ?? [];
		nestedIds.delete(event.toolCallId);
		if (event.parentToolCallId !== undefined) {
			const id = event.toolName === "agy_subagent" ? (event.details as Details | undefined)?.sessionId : undefined;
			if (id !== undefined) ids.push(id);
			if (ids.length > 0)
				nestedIds.set(event.parentToolCallId, [...(nestedIds.get(event.parentToolCallId) ?? []), ...ids]);
			return;
		}
		if (ids.length === 0) return;
		// The model already knows ids it wrote into the call or that the result shows.
		const text = event.content.map((block) => (block.type === "text" ? block.text : ""));
		const shown = [JSON.stringify(event.input), ...text].join("\n");
		const missing = [...new Set(ids)].filter((id) => !shown.includes(id));
		if (missing.length === 0) return;
		return { content: [...event.content, { type: "text", text: `[agy sessions: ${missing.join(", ")}]` }] };
	});
	pi.on("session_shutdown", () => nestedIds.clear());

	pi.registerTool({
		name: "agy_subagent",
		label: "agy subagent",
		description:
			"Run a task with an Antigravity CLI (agy) agent and return its final answer. " +
			"It can edit files and run commands without prompts; put limits such as read-only in the task. " +
			"To continue, pass the session id from the result as resume; model and thinking carry over.",
		promptSnippet: "Delegate a task to an Antigravity CLI (agy) agent such as Gemini (neon, hydrogen, carbon)",
		parameters: Params,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const previous = params.resume ? resumeSettings(ctx.sessionManager.getBranch(), params.resume) : {};
			const model = (params.model as string | undefined) ?? previous.model;
			const thinking = (params.thinking as string | undefined) ?? previous.thinking;
			let progress: AgyProgress | undefined;
			let result;
			try {
				result = await runAgy({
					task: params.task,
					cwd: resolve(ctx.cwd, (params.cwd ?? ctx.cwd).replace(/^@/, "")),
					model,
					thinking,
					resume: params.resume,
					signal,
					command,
					onProgress: (p) => {
						// Record the settings once the session exists, so a run that fails later can be resumed with them.
						if (progress?.sessionId === undefined && p.sessionId !== undefined) {
							pi.appendEntry<SessionRecord>(SESSION_ENTRY, { sessionId: p.sessionId, model, thinking });
						}
						progress = p;
						onUpdate?.({
							content: [{ type: "text", text: `agy running · ${p.toolCalls} tool calls · ${p.lastTool ?? ""}` }],
							details: p,
						});
					},
				});
			} catch (error) {
				if (progress?.sessionId === undefined) throw error;
				// A thrown error would lose the details, and with them the session id of a nested call.
				const text = error instanceof Error ? error.message : String(error);
				return { content: [{ type: "text", text }], details: progress, isError: true };
			}

			const { answer, ...rest } = result;
			const details: Details = rest;
			let text = answer;
			const truncation = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
			if (truncation.truncated) {
				details.fullOutputPath = join(await mkdtemp(join(tmpdir(), "pi-agy-")), "answer.md");
				await writeFile(details.fullOutputPath, answer);
				text =
					truncation.content +
					`\n\n[Answer truncated: ${truncation.outputLines} of ${truncation.totalLines} lines ` +
					`(${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). Full answer: ${details.fullOutputPath}]`;
			}
			text += `\n\n[agy session ${result.sessionId} · ${result.modelId}]`;
			return { content: [{ type: "text", text }], details };
		},
	});
}
