import { StringEnum } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import { DEFAULT_MODEL, DEFAULT_THINKING, runAgy, THINKING_LEVELS, type AgyProgress } from "./agy.ts";

const Params = Type.Object({
	task: Type.String({ minLength: 1, description: "Complete, self-contained instructions for the agy agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory. Default: the current working directory" })),
	model: Type.Optional(
		Type.String({
			description: `agy model family such as gemini-4-neon, gemini-4-hydrogen or gemini-4-carbon. Default: ${DEFAULT_MODEL}`,
		}),
	),
	thinking: Type.Optional(StringEnum(THINKING_LEVELS, { description: `Default: ${DEFAULT_THINKING}` })),
	agent: Type.Optional(Type.String({ description: "agy agent name, as listed by `agy agents`" })),
	resume: Type.Optional(Type.String({ description: "Session id from an earlier agy_subagent result to continue" })),
});

interface Details extends AgyProgress {
	tokens?: number;
	fullOutputPath?: string;
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "agy_subagent",
		label: "agy subagent",
		description:
			"Run a task with an Antigravity CLI (agy) agent, such as Gemini, and return its final answer. " +
			"Use this tool, not subagent, for the Gemini models neon, hydrogen and carbon (gemini-4-neon, gemini-4-hydrogen, gemini-4-carbon). " +
			"The agent sees nothing of this conversation, so give it all context. agy's permission prompts are skipped: " +
			"the agent can edit files and run commands, so state constraints such as read-only in the task. " +
			"The result ends with the agy session id; pass it as resume, with the same model and thinking, to continue the conversation. " +
			"Runs have no time limit.",
		promptSnippet: "Delegate a task to an Antigravity CLI (agy) agent such as Gemini (neon, hydrogen, carbon)",
		parameters: Params,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const result = await runAgy({
				task: params.task,
				cwd: resolve(ctx.cwd, (params.cwd ?? ctx.cwd).replace(/^@/, "")),
				model: params.model,
				thinking: params.thinking as string | undefined,
				agent: params.agent,
				resume: params.resume,
				signal,
				onProgress: (p) =>
					onUpdate?.({
						content: [{ type: "text", text: `agy running · ${p.toolCalls} tool calls · ${p.lastTool ?? ""}` }],
						details: p,
					}),
			});

			const { answer, ...details }: Details & { answer: string } = result;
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
			text += `\n\n[agy session ${result.sessionId} · ${result.modelId} · ${result.toolCalls} tool calls · ${result.tokens} tokens]`;
			return { content: [{ type: "text", text }], details };
		},
	});
}
