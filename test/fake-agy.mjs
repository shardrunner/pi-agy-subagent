// Fake `agy acp` for tests. Mimics what agy 1.5.24 does over ACP; the prompt text picks a scenario.
// Every received message is appended to $FAKE_AGY_LOG as one JSON line.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (entry) =>
	process.env.FAKE_AGY_LOG && appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(entry) + "\n");
log({ argv: process.argv.slice(2), cwd: process.cwd() });

const models = ["gemini-4-neon-high", "gemini-4-neon-low", "gemini-4-hydrogen-high"].map((modelId) => ({
	modelId,
	name: modelId,
}));
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const say = (sessionId, text) =>
	update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

let nextId = 0;
const waiting = new Map();
const ask = (method, params) =>
	new Promise((resolve) => {
		const id = String(++nextId);
		waiting.set(id, resolve);
		send({ id, method, params });
	});
let cancel;
let turns = 0;

async function prompt(sessionId, text) {
	turns++;
	const usage = { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, thoughtTokens: 2, totalTokens: 17 };
	if (text.includes("SCENARIO:silent")) return { stopReason: "end_turn", usage };
	if (text.includes("SCENARIO:hang")) {
		update(sessionId, {
			sessionUpdate: "tool_call",
			toolCallId: "t1",
			kind: "read",
			title: "File a.txt",
			status: "in_progress",
		});
		await new Promise((resolve) => (cancel = resolve));
		return { stopReason: "cancelled" };
	}
	if (text.includes("SCENARIO:deny") && turns === 1) {
		say(sessionId, "Let me look around.");
		const toolCall = { toolCallId: "t2", kind: "execute", title: "touch x", rawInput: { CommandLine: "touch x" } };
		update(sessionId, { sessionUpdate: "tool_call", ...toolCall, status: "pending" });
		const answer = await ask("session/request_permission", {
			sessionId,
			toolCall,
			options: [
				{ optionId: "allow", name: "Allow", kind: "allow_once" },
				{ optionId: "deny", name: "Deny", kind: "reject_once" },
			],
		});
		log({ permission: answer });
		// agy ends the turn without a message after a denial.
		if (answer.outcome.optionId === "deny") return { stopReason: "end_turn", usage };
	}
	update(sessionId, {
		sessionUpdate: "tool_call",
		toolCallId: "t3",
		kind: "read",
		title: "File a.txt",
		status: "in_progress",
	});
	say(sessionId, "final ");
	say(sessionId, "answer");
	return { stopReason: "end_turn", usage };
}

async function handle(message) {
	const { id, method, params } = message;
	switch (method) {
		case "initialize":
			return { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] };
		case "session/new":
			return { sessionId: "s1", models: { availableModels: models, currentModelId: models[0].modelId } };
		case "session/resume":
			if (params.sessionId !== "s1") throw Object.assign(new Error("session not found"), { code: -32002 });
			return {};
		case "session/set_model":
			if (!models.some((m) => m.modelId === params.modelId))
				throw Object.assign(new Error("unknown model"), { code: -32602 });
			return {};
		case "session/prompt":
			return prompt(params.sessionId, params.prompt.map((p) => p.text).join(""));
		case "session/cancel":
			cancel?.();
			return undefined;
		default:
			throw Object.assign(new Error(`unknown method ${method}`), { code: -32601 });
	}
}

createInterface({ input: process.stdin }).on("line", async (line) => {
	const message = JSON.parse(line);
	log(message);
	if (message.method === undefined) {
		waiting.get(message.id)?.(message.result);
		return;
	}
	try {
		const result = await handle(message);
		if (message.id !== undefined) send({ id: message.id, result: result ?? null });
	} catch (error) {
		send({ id: message.id, error: { code: error.code ?? -32603, message: error.message } });
	}
});
