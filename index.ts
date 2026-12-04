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
	cwd: Type.Optional(
		Type.String({ description: "Directory the task is about. Default: the current working directory" }),
	),
	model: Type.Optional(
		Type.String({
			description: `agy model family such as gemini-4-neon, gemini-4-hydrogen or gemini-4-carbon. Default: ${DEFAULT_MODEL}. Applies to resumed sessions too`,
		}),
	),
	thinking: Type.Optional(StringEnum(THINKING_LEVELS, { description: `Default: ${DEFAULT_THINKING}` })),
	agent: Type.Optional(Type.String({ description: "agy agent name, as listed by `agy agents`" })),
	allowWrites: Type.Optional(
		Type.Boolean({
			description:
				"Approve every permission request: the agent may edit any file and run any command. Default false: read-only",
		}),
	),
	resume: Type.Optional(Type.String({ description: "Session id from an earlier agy_subagent result to continue" })),
});

interface Details extends AgyProgress {
	readOnly: boolean;
	tokens?: number;
	fullOutputPath?: string;
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "agy_subagent",
		label: "agy subagent",
		description:
			"Run a task with an Antigravity CLI (agy) agent, such as Gemini, over the Agent Client Protocol and return its final answer. " +
			"Read-only by default: the agent may read files and run read-only commands (ls, cat, rg, find, git log/diff/show, ...); " +
			"edits, writes and other commands are denied. The agent sees nothing of this conversation, so give it all context. " +
			"The result ends with the agy session id; pass it as resume to continue that conversation, for example to challenge a finding, " +
			"with the same model and thinking, since agy does not keep them across calls. " +
			"Runs have no time limit; long reviews can take 10 to 20 minutes.",
		promptSnippet: "Delegate a task to an Antigravity CLI (agy) agent such as Gemini, read-only by default",
		parameters: Params,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const readOnly = !params.allowWrites;
			const cwd = resolve(ctx.cwd, (params.cwd ?? ctx.cwd).replace(/^@/, ""));
			const result = await runAgy({
				task: params.task,
				cwd,
				model: params.model,
				thinking: params.thinking as string | undefined,
				agent: params.agent,
				allowWrites: params.allowWrites ?? false,
				resume: params.resume,
				signal,
				onProgress: (p) =>
					onUpdate?.({
						content: [{ type: "text", text: progressLine(p.toolCalls, p.lastTool, p.denied.length) }],
						details: { ...p, readOnly },
					}),
			});

			const { answer: _, ...rest } = result;
			const details: Details = { ...rest, readOnly };
			let text = result.answer;
			const truncation = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
			if (truncation.truncated) {
				details.fullOutputPath = join(await mkdtemp(join(tmpdir(), "pi-agy-")), "answer.md");
				await writeFile(details.fullOutputPath, result.answer);
				text =
					truncation.content +
					`\n\n[Answer truncated: ${truncation.outputLines} of ${truncation.totalLines} lines ` +
					`(${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). Full answer: ${details.fullOutputPath}]`;
			}
			const denied = result.denied.length ? ` · denied: ${result.denied.join("; ")}` : "";
			text += `\n\n[${summary(details)}${denied}]`;
			return { content: [{ type: "text", text }], details };
		},
	});
}

function progressLine(toolCalls: number, lastTool: string | undefined, denied: number): string {
	const parts = [`agy running · ${toolCalls} tool calls`];
	if (denied) parts.push(`${denied} denied`);
	if (lastTool) parts.push(`last: ${lastTool.split("\n")[0]!.slice(0, 100)}`);
	return parts.join(" · ");
}

function summary(d: Details): string {
	return [
		`agy session ${d.sessionId}`,
		d.modelId,
		d.readOnly ? "read-only" : "writes allowed",
		`${d.toolCalls} tool calls`,
		`${d.tokens} tokens`,
	].join(" · ");
}
