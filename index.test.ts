import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, type JsonObject } from "@earendil-works/pi-ai";
import {
	type SessionEntry,
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import register, { resumeSettings } from "./index.ts";

const here = dirname(fileURLToPath(import.meta.url));

test("resume reuses model and thinking of the latest run of that session on the branch", () => {
	const record = (data: object) => ({ type: "custom", customType: "agy-session", data }) as unknown as SessionEntry;
	const branch = [
		record({ sessionId: "s1", model: "carbon", thinking: "low" }),
		record({ sessionId: "s2", model: "neon" }),
		record({ sessionId: "s1", model: "hydrogen", thinking: "xhigh" }),
		{ type: "custom", customType: "other", data: { sessionId: "s1", model: "carbon" } } as unknown as SessionEntry,
	];
	assert.deepEqual(resumeSettings(branch, "s1"), { model: "hydrogen", thinking: "xhigh" });
	assert.deepEqual(resumeSettings(branch, "s2"), { model: "neon", thinking: undefined });
	assert.deepEqual(resumeSettings(branch, "unknown"), {});
});

test(
	"a failed session started from a codemode script can be resumed by id with its model and thinking",
	{ timeout: 30_000 },
	async () => {
		const root = mkdtempSync(join(tmpdir(), "agy-codemode-"));
		const oldDir = process.env.PI_CODING_AGENT_DIR;
		const oldLog = process.env.FAKE_AGY_LOG;
		process.env.PI_CODING_AGENT_DIR = root;
		process.env.FAKE_AGY_LOG = join(root, "agy.jsonl");
		try {
			const modelRuntime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStorePath: join(root, "models-store.json"),
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			const faux = fauxProvider({ provider: "agy-test", tokensPerSecond: Infinity });
			modelRuntime.registerNativeProvider(faux.provider);
			const settingsManager = SettingsManager.inMemory({ defaultTools: ["codemode"], compaction: { enabled: false } });
			const loader = new DefaultResourceLoader({
				cwd: root,
				agentDir: root,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				extensionFactories: [
					(pi) => register(pi, [process.execPath, join(here, "test", "fake-agy.mjs")]),
					createCodemodeExtension(),
				],
			});
			await loader.reload();
			const { session } = await createAgentSession({
				cwd: root,
				agentDir: root,
				modelRuntime,
				model: faux.getModel(),
				settingsManager,
				resourceLoader: loader,
				sessionManager: SessionManager.inMemory(root),
			});
			try {
				await session.bindExtensions({});
				const call = (id: string, name: string, args: JsonObject) =>
					fauxAssistantMessage([{ type: "toolCall", id, name, arguments: args }]);
				const toolResultText = (id: string): string => {
					const message = session.messages.find((m) => m.role === "toolResult" && m.toolCallId === id);
					assert.ok(message && message.role === "toolResult", id);
					return JSON.stringify(message.content);
				};
				// A run that ends without an answer can be resumed; the script swallows its error.
				const script = `try { await tools.agy_subagent({ task: "SCENARIO:silent", model: "hydrogen", thinking: "low" }); } catch {} return "filtered";`;
				faux.setResponses([
					call("script", "codemode", { code: script }),
					(context) => {
						// The model reads the id from the codemode result, as it would after a filtering script.
						const id = /\[agy sessions: (\w+)\]/.exec(JSON.stringify(context.messages))![1];
						return call("resume", "codemode", {
							code: `return await tools.agy_subagent({ task: "again", resume: "${id}" });`,
						});
					},
					fauxAssistantMessage("done"),
				]);
				await session.prompt("Run agy from a script");
				const scriptResult = toolResultText("script");
				assert.match(scriptResult, /filtered/);
				assert.match(scriptResult, /\[agy sessions: s1\]/);
				// A script that returns the agent's text already shows its session; it gets no second one.
				const resumeResult = toolResultText("resume");
				assert.match(resumeResult, /final answer/);
				assert.doesNotMatch(resumeResult, /agy sessions:/);
				const setModels = readFileSync(process.env.FAKE_AGY_LOG, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line))
					.filter((entry) => entry.method === "session/set_model")
					.map((entry) => entry.params.modelId);
				assert.deepEqual(setModels, ["gemini-4-hydrogen-low", "gemini-4-hydrogen-low"]);
			} finally {
				session.dispose();
			}
		} finally {
			if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = oldDir;
			if (oldLog === undefined) delete process.env.FAKE_AGY_LOG;
			else process.env.FAKE_AGY_LOG = oldLog;
			rmSync(root, { recursive: true, force: true });
		}
	},
);
