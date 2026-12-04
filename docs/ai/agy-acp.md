---
summary: How agy 1.5.24's ACP server behaves (models, permissions, workspace, settings, sessions) and why the extension is built the way it is
read_when:
  - Changing the read-only policy, permission handling or workspace setup
  - Upgrading agy or debugging agy_subagent runs
---

# agy ACP findings (agy 1.5.24, 2026-12-04)

Probed with a raw JSON-RPC client against `agy acp`.

## Protocol

- `initialize` → protocol 1, `loadSession`, `sessionCapabilities` resume/close/load/list/fork, auth methods
  `oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`. Cached CLI credentials just work,
  also with a separate `--app-data-dir`.
- `session/new` returns `models.availableModels` with combined ids such as `gemini-4-neon-high`
  (family + thinking level; not every family has every level), `modes` (`default`, `accept-edits`, `plan`) and
  `configOptions` (model, thought_level, mode). `session/set_model` takes a combined id.
- `session/prompt` returns `{ stopReason, usage }`. Updates: `agent_message_chunk`, `agent_thought_chunk`,
  `tool_call` / `tool_call_update` (with `kind`, `title`, `rawInput`), `usage_update`, `session_info_update`.
- `session/resume` works from a new process with a different workspace `cwd` and keeps the conversation, but not
  the model: a session created with `gemini-4-neon-low` resumed as agy's default `gemini-4-neon-high`.
- `run_command` runs commands with bash, even when `$SHELL` is fish; policy.ts parses bash syntax.
- Tool kinds seen: `read` (read_file), `edit` (write_file, edit_file), `execute` (run_command, rawInput.CommandLine).
  The `minimal` agent (user-defined in `~/.gemini/config/agents`) has no list or grep tool: it uses `ls` and `rg`.

## Permissions

- `session/request_permission` options: `allow` (`allow_once`) and `deny` (`reject_once`).
- Commands always ask unless an allow rule matches. Reads and writes inside the workspace and temp directories
  never ask, in every mode. Reads and writes outside the workspace ask.
- After a denied command agy usually ends the turn with no message ("Do not attempt to circumvent this denial").
  After a denied write it sometimes continues.
- `agy acp` does not read `agentMode` from the CLI settings (reports `default`), but the default app data
  directory's command allow rules did apply (`git log` ran without asking). A separate `--app-data-dir` had none.
- `deny: ["write_file(*)"]` in `<app-data-dir>/settings.json` had no effect on ACP writes, also with
  `--cli_dir_name`. Hence the scratch-workspace design instead of agy deny rules.
- Plan mode is only a prompt: the agent writes an implementation plan artifact and asks for approval.
- `--sandbox` is unavailable here: AppArmor restricts unprivileged user namespaces.
- Advertising client `fs` capabilities did not route agy's writes through the client.
