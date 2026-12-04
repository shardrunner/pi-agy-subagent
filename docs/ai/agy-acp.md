---
summary: How agy 1.5.24's ACP server behaves (models, sessions, permissions, settings) as observed while building pi-agy-subagent
read_when:
  - Changing how agy_subagent talks to agy acp
  - Upgrading agy or debugging agy_subagent runs
---

# agy ACP findings (agy 1.5.24, 2026-12-04)

Probed with a raw JSON-RPC client against `agy acp`.

## Protocol

- `initialize` → protocol 1, `loadSession`, `sessionCapabilities` resume/close/load/list/fork. Cached CLI
  credentials work without `authenticate`.
- `session/new` returns `models.availableModels` with combined ids such as `gemini-4-neon-high` (family +
  thinking level; not every family has every level), `modes` and `configOptions`. `session/set_model` takes a
  combined id.
- `session/prompt` returns `{ stopReason, usage }`. Updates: `agent_message_chunk`, `agent_thought_chunk`,
  `tool_call` / `tool_call_update` (`kind`, `title`, `rawInput`), `usage_update`, `session_info_update`.
- `session/resume` works from a new process and keeps the conversation, but not the model: a session created with
  `gemini-4-neon-low` resumed as agy's default `gemini-4-neon-high`. Hence the model is set on every call.
- `run_command` runs commands with bash, even when `$SHELL` is fish.

## Permissions

- With `--dangerously-skip-permissions` agy sends no `session/request_permission`; edits and commands just run.
- Without it: commands ask unless an allow rule matches; reads and writes inside the workspace and temp directories
  never ask, outside it they ask; after a denied command agy usually ends the turn with no message.
- `agy acp` ignores `agentMode` from the CLI settings but applies their command allow rules; `deny` rules for
  `write_file` had no effect. Plan mode is only a prompt. `--sandbox` is unavailable on this host (AppArmor
  restricts unprivileged user namespaces).
- An earlier version enforced read-only through permission requests (scratch workspace, command allowlist). It was
  dropped for simplicity: it needed a bash tokenizer, continuation prompts after denials, and still could not stop an
  agent staging files where agy writes without asking.
