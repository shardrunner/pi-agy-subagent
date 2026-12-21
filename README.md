# pi-agy-subagent

Run [Antigravity CLI](https://antigravity.google/docs/cli/acp) (`agy`) agents, such as Gemini, as Pi subagents.
Each call starts `agy acp` and talks to it over the [Agent Client Protocol](https://agentclientprotocol.com):
no time limit, live progress in the tool row, and the agy session id in the result for resuming.

## Install

Requires `agy` on `PATH`, signed in once (`agy` or `agy acp --login`).

```sh
pi install git:git@github.com:shardrunner/pi-agy-subagent
```

## Tool: `agy_subagent`

| Parameter  | Default                | Meaning                                                               |
| ---------- | ---------------------- | --------------------------------------------------------------------- |
| `task`     | required               | Self-contained instructions; the agent sees nothing of the Pi session |
| `cwd`      | Pi's working directory | Working directory of the agent                                        |
| `model`    | `neon`                 | `neon`, `hydrogen` or `carbon`, run as agy model `gemini-4-<model>`   |
| `thinking` | `high`                 | `low`, `medium`, `high` or `xhigh`                                    |
| `resume`   |                        | Session id from an earlier result; continues that conversation        |

- agy runs with `--dangerously-skip-permissions`: the agent can edit files and run commands. Put constraints such
  as "stay read-only" in the task.
- agy does not keep a session's model across processes, so a resume reuses the `model` and `thinking` of the
  session's latest run on the current Pi branch, unless given. Each run records them in an `agy-session` custom
  entry, which the model never sees. Sessions not started from this branch get the defaults.
- When a codemode script or another tool calls `agy_subagent`, the result of that call ends with
  `[agy sessions: <id>]` for every session id it does not already show, so the session can be resumed even when the
  script returns none of its output.
- A run that fails after its session exists, for example without an answer, names the session so it can be resumed.
- To open a session in agy itself: `agy --conversation <session id>`.

## Development

```sh
npm run check   # typecheck, prettier, tests
```

Tests drive [test/fake-agy.mjs](test/fake-agy.mjs), which mimics agy's ACP server.
Findings about agy's ACP server are in [docs/ai/agy-acp.md](docs/ai/agy-acp.md).
