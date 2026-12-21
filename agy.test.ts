import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runAgy, type AgyRunOptions } from "./agy.ts";

const here = dirname(fileURLToPath(import.meta.url));

async function run(options: Partial<AgyRunOptions>) {
	const logFile = join(await mkdtemp(join(tmpdir(), "fake-agy-")), "log.jsonl");
	process.env.FAKE_AGY_LOG = logFile;
	const result = runAgy({
		task: "review",
		cwd: here,
		command: [process.execPath, join(here, "test", "fake-agy.mjs")],
		...options,
	});
	const log = async () =>
		(await readFile(logFile, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	return { result, log };
}

test("runs agy in cwd without permission prompts and returns the text after the last tool call", async () => {
	const { result, log } = await run({});
	const r = await result;
	assert.equal(r.answer, "final answer");
	assert.equal(r.sessionId, "s1");
	assert.equal(r.modelId, "gemini-4-neon-high");
	assert.equal(r.tokens, 17);
	const entries = await log();
	assert.equal(entries[0].cwd, here);
	assert.deepEqual(entries[0].argv.slice(-2), ["acp", "--dangerously-skip-permissions"]);
	assert.equal(entries.find((e) => e.method === "session/new").params.cwd, here);
});

test("model and thinking select the combined agy model id", async () => {
	const { result, log } = await run({ model: "hydrogen", thinking: "high" });
	assert.equal((await result).modelId, "gemini-4-hydrogen-high");
	const setModel = (await log()).find((e) => e.method === "session/set_model");
	assert.deepEqual(setModel.params, { sessionId: "s1", modelId: "gemini-4-hydrogen-high" });
	await assert.rejects((await run({ thinking: "xhigh" })).result, /no model gemini-4-neon-xhigh.*gemini-4-neon-high/);
});

test("resume continues a session and sets the model again, which agy does not keep", async () => {
	const { result, log } = await run({ resume: "s1", thinking: "low" });
	assert.equal((await result).sessionId, "s1");
	const entries = await log();
	assert.ok(entries.some((e) => e.method === "session/resume" && e.params.sessionId === "s1"));
	assert.ok(!entries.some((e) => e.method === "session/new"));
	assert.equal(entries.find((e) => e.method === "session/set_model").params.modelId, "gemini-4-neon-low");
	await assert.rejects((await run({ resume: "nope" })).result, /session not found/);
});

test("a run without an answer fails and names the session", async () => {
	await assert.rejects((await run({ task: "SCENARIO:silent" })).result, /no answer.*session s1/);
});

test("a failure after the session exists names the session", async () => {
	await assert.rejects((await run({ task: "SCENARIO:error" })).result, /boom.*\(session s1\)$/);
});

test("abort stops agy", async () => {
	const controller = new AbortController();
	const { result } = await run({ task: "SCENARIO:hang", signal: controller.signal });
	setTimeout(() => controller.abort(), 300);
	await assert.rejects(result, /aborted \(session s1\)/);
});
