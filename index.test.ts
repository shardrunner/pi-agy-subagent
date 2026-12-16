import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { resumeSettings } from "./index.ts";

const result = (toolName: string, details: object) =>
	({ type: "message", message: { role: "toolResult", toolName, details } }) as unknown as SessionEntry;

test("resume reuses model and thinking of the latest run of that session on the branch", () => {
	const branch = [
		result("agy_subagent", { sessionId: "s1", model: "carbon", thinking: "low" }),
		result("agy_subagent", { sessionId: "s2", model: "neon" }),
		result("agy_subagent", { sessionId: "s1", model: "hydrogen", thinking: "xhigh" }),
		result("other_tool", { sessionId: "s1", model: "carbon" }),
	];
	assert.deepEqual(resumeSettings(branch, "s1"), { model: "hydrogen", thinking: "xhigh" });
	assert.deepEqual(resumeSettings(branch, "s2"), { model: "neon", thinking: undefined });
	assert.deepEqual(resumeSettings(branch, "unknown"), {});
});
