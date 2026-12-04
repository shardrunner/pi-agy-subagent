import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runAgy, type AgyRunOptions } from "./agy.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fake = [process.execPath, join(here, "test", "fake-agy.mjs")];

async function run(options: Partial<AgyRunOptions>) {
	const logFile = join(await mkdtemp(join(tmpdir(), "fake-agy-")), "log.jsonl");
	process.env.FAKE_AGY_LOG = logFile;
	const progress: string[] = [];
	const result = runAgy({
		task: "review",
		cwd: here,
		allowWrites: false,
		command: fake,
		onProgress: (p) => progress.push(p.lastTool ?? ""),
		...options,
	});
	const log = async () =>
		(await readFile(logFile, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	return { result, log, progress };
}

test("read-only run uses a scratch workspace, denies writes and continues after a denial", async () => {
	const { result, log, progress } = await run({ task: "SCENARIO:deny" });
	const r = await result;
	assert.equal(r.answer, "final answer");
	assert.equal(r.sessionId, "s1");
	assert.equal(r.modelId, "gemini-4-neon-high");
	assert.deepEqual(r.denied, ["touch x"]);
	assert.equal(r.usage.totalTokens, 34);
	assert.ok(progress.includes("touch x"));

	const entries = await log();
	const start = entries[0];
	assert.notEqual(start.cwd, here, "agy must not run with the target as its workspace");
	assert.deepEqual(start.argv.slice(-3), ["acp", "--app-data-dir", "antigravity-pi"]);
	assert.ok(!start.argv.includes("--dangerously-skip-permissions"));
	assert.equal(entries.find((e) => e.method === "session/new").params.cwd, start.cwd);
	assert.deepEqual(entries.find((e) => e.permission).permission, {
		outcome: { outcome: "selected", optionId: "deny" },
	});
	const prompts = entries.filter((e) => e.method === "session/prompt").map((e) => e.params.prompt[0].text);
	assert.equal(prompts.length, 2);
	assert.match(prompts[0], new RegExp(`read-only[\\s\\S]*${here}[\\s\\S]*SCENARIO:deny`));
	assert.match(prompts[1], /denied: touch x/);
});

test("write run works in the target directory and approves permission requests", async () => {
	const { result, log } = await run({ task: "SCENARIO:deny", allowWrites: true, agent: "minimal" });
	const r = await result;
	assert.equal(r.answer, "final answer");
	assert.deepEqual(r.denied, []);
	const entries = await log();
	assert.equal(entries[0].cwd, here);
	assert.ok(entries[0].argv.join(" ").endsWith("--agent minimal"));
	assert.deepEqual(entries.find((e) => e.permission).permission, {
		outcome: { outcome: "selected", optionId: "allow" },
	});
});

test("model and thinking select the combined agy model id", async () => {
	const { result, log } = await run({ model: "gemini-4-hydrogen", thinking: "high" });
	assert.equal((await result).modelId, "gemini-4-hydrogen-high");
	const setModel = (await log()).find((e) => e.method === "session/set_model");
	assert.deepEqual(setModel.params, { sessionId: "s1", modelId: "gemini-4-hydrogen-high" });
});

test("an unknown model fails and lists the available ones", async () => {
	const { result } = await run({ model: "gemini-4-neon", thinking: "xhigh" });
	await assert.rejects(result, /no model gemini-4-neon-xhigh.*gemini-4-neon-high, gemini-4-neon-low/);
});

test("resume continues an existing session without changing its model", async () => {
	const { result, log } = await run({ resume: "s1" });
	assert.equal((await result).sessionId, "s1");
	const entries = await log();
	assert.ok(entries.some((e) => e.method === "session/resume" && e.params.sessionId === "s1"));
	assert.ok(!entries.some((e) => e.method === "session/new" || e.method === "session/set_model"));
	await assert.rejects((await run({ resume: "nope" })).result, /session not found/);
});

test("a run without an answer fails and names the session", async () => {
	await assert.rejects((await run({ task: "SCENARIO:silent" })).result, /no answer.*session s1/);
});

test("abort cancels the session", async () => {
	const controller = new AbortController();
	const { result, log } = await run({ task: "SCENARIO:hang", signal: controller.signal });
	setTimeout(() => controller.abort(), 300);
	await assert.rejects(result, /aborted/);
	assert.ok((await log()).some((e) => e.method === "session/cancel"));
});

test("read-only runs refuse targets in temp directories, where agy writes without asking", async () => {
	const target = await mkdtemp(join(tmpdir(), "target-"));
	await assert.rejects((await run({ cwd: target })).result, /temp directory/);
	await assert.rejects((await run({ cwd: join(here, "missing") })).result, /ENOENT/);
});
