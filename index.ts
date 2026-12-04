import { StringEnum } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import { DEFAULT_MODEL, DEFAULT_THINKING, runAgy, THINKING_LEVELS, type AgyUsage } from "./agy.ts";

const Params = Type.Object({
	task: Type.String({ minLength: 1, description: "Complete, self-contained instructions for the agy agent" }),
	cwd: Type.Optional(
		Type.String({ description: "Directory the task is about. Default: the current working directory" }),
	),
	model: Type.Optional(
		Type.String({
			description: `agy model family such as gemini-4-neon, gemini-4-hydrogen or gemini-4-carbon. Default for new sessions: ${DEFAULT_MODEL}`,
		}),
	),
	thinking: Type.Optional(StringEnum(THINKING_LEVELS, { description: `Default: ${DEFAULT_THINKING}` })),
	agent: Type.Optional(Type.String({ description: "agy agent name, as listed by `agy agents`" })),
	allowWrites: Type.Optional(
		Type.Boolean({
			description: "Let the agent edit files and run any command in cwd. Default false: read-only",
		}),
	),
	resume: Type.Optional(Type.String({ description: "Session id from an earlier agy_subagent result to continue" })),
});

interface Details {
	sessionId?: string;
	modelId?: string;
	readOnly: boolean;
	toolCalls: number;
	lastTool?: string;
	denied: string[];
	done: boolean;
	durationMs?: number;
	usage?: AgyUsage;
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
			"The result ends with the agy session id; pass it as resume to continue that conversation, for example to challenge a finding. " +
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
				allowWrites: !readOnly,
				resume: params.resume,
				signal,
				onProgress: (p) =>
					onUpdate?.({
						content: [{ type: "text", text: progressLine(p.toolCalls, p.lastTool, p.denied.length) }],
						details: { ...p, readOnly, done: false },
					}),
			});

			const details: Details = { ...result, readOnly, done: true };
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

		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const model = `${args.model ?? (args.resume ? "" : DEFAULT_MODEL)}${args.thinking || !args.resume ? `-${args.thinking ?? DEFAULT_THINKING}` : ""}`;
			let line = theme.fg("toolTitle", theme.bold("agy ")) + theme.fg("accent", model || "resumed model");
			line += args.allowWrites ? theme.fg("warning", " writes") : theme.fg("muted", " read-only");
			if (args.resume) line += theme.fg("dim", ` resume ${args.resume}`);
			const task = (args.task ?? "").split("\n").find((l) => l.trim()) ?? "";
			text.setText(`${line}\n${theme.fg("dim", task.length > 120 ? `${task.slice(0, 117)}...` : task)}`);
			return text;
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const details = result.details as Details | undefined;
			const body = result.content.find((c) => c.type === "text")?.text ?? "";
			if (isPartial || !details?.done) {
				text.setText(theme.fg("muted", body));
				return text;
			}
			const head = theme.fg(details.denied.length ? "warning" : "success", summary(details));
			const answer = body.replace(/\n\n\[[^\n]*\]$/, "");
			const lines = answer.split("\n");
			if (expanded || lines.length <= 8) {
				text.setText(`${head}\n${answer}`);
			} else {
				const more = context.keyHint("app.tools.expand", `to show ${lines.length - 8} more lines`);
				text.setText(`${head}\n${lines.slice(0, 8).join("\n")}\n${theme.fg("dim", "... ")}${more}`);
			}
			return text;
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
	const seconds = Math.round((d.durationMs ?? 0) / 1000);
	const parts = [
		`agy session ${d.sessionId}`,
		d.modelId ?? "resumed model",
		d.readOnly ? "read-only" : "writes allowed",
		`${Math.floor(seconds / 60)}m ${seconds % 60}s`,
		`${d.toolCalls} tool calls`,
	];
	if (d.usage?.totalTokens) parts.push(`${d.usage.totalTokens} tokens`);
	return parts.join(" · ");
}
