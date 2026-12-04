# pi-agy-subagent

Run [Antigravity CLI](https://antigravity.google/docs/cli/acp) (`agy`) agents, such as Gemini, as Pi subagents.
Pi talks to `agy acp` over the [Agent Client Protocol](https://agentclientprotocol.com): one `agy acp` process per
call, with no time limit, live progress in the tool row, and the agy session id in the result so a later call can
resume the conversation.

## Install

Requires `agy` on `PATH`, signed in once (`agy` or `agy acp --login`).

```sh
pi install git:git@github.com:shardrunner/pi-agy-subagent
```

## Tool: `agy_subagent`

| Parameter     | Default                | Meaning                                                                       |
| ------------- | ---------------------- | ----------------------------------------------------------------------------- |
| `task`        | required               | Self-contained instructions; the agent sees nothing of the Pi session         |
| `cwd`         | Pi's working directory | Directory the task is about                                                   |
| `model`       | `gemini-4-neon`        | agy model family (`gemini-4-hydrogen`, `gemini-4-carbon`, ...)                |
| `thinking`    | `high`                 | `low`, `medium`, `high` or `xhigh`; combined with `model` into agy's model id |
| `agent`       | agy's default          | agy agent name, see `agy agents`                                              |
| `allowWrites` | `false`                | Let the agent edit files and run any command in `cwd`                         |
| `resume`      |                        | Session id from an earlier result; continues that conversation                |

agy does not keep a session's model across processes, so `model` and `thinking` apply on every call:
pass the same values when resuming.
A run that ends without an answer fails, naming the session so it can be resumed.

## Read-only runs

agy asks its client before reading or writing outside its workspace and before every shell command.
Read-only runs use that:

- agy's workspace is an empty scratch directory; `cwd` stays outside it, so every access to it needs approval.
- Reads and searches are approved. A shell command is approved only if each part of it (split at `;`, `&&`,
  `||`, `|`) is a known read-only program with safe arguments: `ls`, `cat`, `rg`, `find` without
  `-exec`/`-delete`, `git log/diff/show/...` and similar (see [policy.ts](policy.ts)). Unquoted backslashes,
  comments, newlines, substitutions, redirections other than to `/dev/null`, and everything else are denied.
- agy ends its turn after a denial, so the extension tells it what was denied and asks it to continue (up to 10 times).
- agy runs with its own app data directory, `~/.gemini/antigravity-pi`, so allow rules from your normal agy
  settings, such as `command(cp)`, do not apply. Rules in the shared `~/.gemini/config/config.json` still would.
- agy writes to temp directories without asking, so read-only runs refuse a `cwd` under `/tmp`, `/var/tmp`
  or `$TMPDIR`.

This stops every change agy asks permission for, which covers an agent that tries to edit, write or run something
by mistake. It is not a sandbox against an agent that sets out to escape it: agy writes to its workspace and temp
directories without asking, so such an agent could stage files there (for example a git config with `core.fsmonitor`,
or files named like options for an unquoted glob) and trigger them with an approved command. Nor is it
confidentiality: the agent may read any file.

To open a session in agy itself: `agy --app-data-dir antigravity-pi --conversation <session id>`.

## Development

```sh
npm run check   # typecheck, prettier, tests
```

Tests drive [test/fake-agy.mjs](test/fake-agy.mjs), which mimics agy 1.5.24's ACP behaviour.
Findings about agy's ACP server are in [docs/ai/agy-acp.md](docs/ai/agy-acp.md).
