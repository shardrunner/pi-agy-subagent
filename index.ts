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
	model?: string;
	thinking?: string;
	tokens?: number;
	fullOutputPath?: string;
}

/** Model and thinking of the latest run of an agy session on this branch, which a resume reuses. */
export function resumeSettings(branch: SessionEntry[], sessionId: string): { model?: string; thinking?: string } {
	for (const entry of branch.toReversed()) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		if (entry.message.toolName !== "agy_subagent") continue;
		const details = entry.message.details as Details | undefined;
		if (details?.sessionId === sessionId) return { model: details.model, thinking: details.thinking };
	}
	return {};
}

export default function (pi: ExtensionAPI) {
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
			const result = await runAgy({
				task: params.task,
				cwd: resolve(ctx.cwd, (params.cwd ?? ctx.cwd).replace(/^@/, "")),
				model,
				thinking,
				resume: params.resume,
				signal,
				onProgress: (p) =>
					onUpdate?.({
						content: [{ type: "text", text: `agy running · ${p.toolCalls} tool calls · ${p.lastTool ?? ""}` }],
						details: p,
					}),
			});

			const { answer, ...rest } = result;
			const details: Details = { ...rest, model, thinking };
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
