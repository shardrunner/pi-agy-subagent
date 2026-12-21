// Fake `agy acp` for tests. Mimics what agy 1.5.24 does over ACP; the prompt text picks a scenario.
// Every received message is appended to $FAKE_AGY_LOG as one JSON line.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (entry) => appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(entry) + "\n");
log({ argv: process.argv.slice(2), cwd: process.cwd() });

const models = ["gemini-4-neon-high", "gemini-4-neon-low", "gemini-4-hydrogen-high", "gemini-4-hydrogen-low"].map(
	(modelId) => ({ modelId }),
);
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });

async function prompt(sessionId, text) {
	const usage = { totalTokens: 17 };
	if (text.includes("SCENARIO:silent")) return { stopReason: "end_turn", usage };
	if (text.includes("SCENARIO:hang")) await new Promise(() => {});
	if (text.includes("SCENARIO:error")) throw new Error("boom");
	update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me look." } });
	update(sessionId, { sessionUpdate: "tool_call", toolCallId: "t1", kind: "read", title: "File a.txt" });
	update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final " } });
	update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } });
	return { stopReason: "end_turn", usage };
}

function handle({ method, params }) {
	switch (method) {
		case "initialize":
			return { protocolVersion: 1 };
		case "session/new":
			return { sessionId: "s1", models: { availableModels: models } };
		case "session/resume":
			if (params.sessionId !== "s1") throw Object.assign(new Error("session not found"), { code: -32002 });
			return {};
		case "session/set_model":
			return {};
		case "session/prompt":
			return prompt(params.sessionId, params.prompt.map((p) => p.text).join(""));
	}
}

createInterface({ input: process.stdin }).on("line", async (line) => {
	const message = JSON.parse(line);
	log(message);
	try {
		send({ id: message.id, result: (await handle(message)) ?? null });
	} catch (error) {
		send({ id: message.id, error: { code: error.code, message: error.message } });
	}
});
