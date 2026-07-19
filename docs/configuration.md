# Configuration Reference

DevSpace can be configured through `devspace init`, persisted config files, or
environment variables.

The default files are:

```text
~/.devspace/config.json
~/.devspace/auth.json
```

Use another config directory with:

```bash
DEVSPACE_CONFIG_DIR=/path/to/config npx @waishnav/devspace serve
```

## Commands

```bash
npx @waishnav/devspace init
npx @waishnav/devspace serve
npx @waishnav/devspace doctor
npx @waishnav/devspace config get
npx @waishnav/devspace config set publicBaseUrl https://devspace.example.com
```

## Core Environment Variables

| Variable | Purpose |
| --- | --- |
| `HOST` | Local bind host. Defaults to `127.0.0.1`. |
| `PORT` | Local port. Defaults to `7676`. |
| `DEVSPACE_ALLOWED_ROOTS` | Comma-separated local roots that workspaces may open. |
| `DEVSPACE_PUBLIC_BASE_URL` | Public origin for the server, without `/mcp`. |
| `DEVSPACE_ALLOWED_HOSTS` | Optional Host header allowlist override. |
| `DEVSPACE_OAUTH_OWNER_TOKEN` | Owner password for OAuth approval. Must be at least 16 characters. |
| `DEVSPACE_WORKTREE_ROOT` | Directory for managed Git worktrees. Defaults to `~/.devspace/worktrees`. |
| `DEVSPACE_STATE_DIR` | Directory for SQLite state. Defaults to `~/.local/share/devspace`. |
| `DEVSPACE_OUTPUT_MODE` | Default inline behavior for text-heavy tools: `auto`, `full`, `preview`, or `metadata`. Defaults to `auto`. |
| `DEVSPACE_INLINE_OUTPUT_CHARACTERS` | Soft inline ceiling used by `auto` and `preview`. Defaults to `12000`. |
| `DEVSPACE_HARD_INLINE_OUTPUT_CHARACTERS` | Maximum output that `full` may return inline. Defaults to `500000`. |
| `DEVSPACE_OUTPUT_RETENTION_HOURS` | Hours preserved command output remains available through `read_output`. Defaults to `24`. |
| `DEVSPACE_MAX_STORED_OUTPUT_BYTES` | Maximum bytes retained for one command output. Defaults to `104857600` (100 MiB). |

## OAuth

DevSpace uses a single-user OAuth approval flow.

| Variable | Default |
| --- | --- |
| `DEVSPACE_OAUTH_ACCESS_TOKEN_TTL_SECONDS` | `3600` |
| `DEVSPACE_OAUTH_REFRESH_TOKEN_TTL_SECONDS` | `2592000` |
| `DEVSPACE_OAUTH_SCOPES` | `devspace` |
| `DEVSPACE_OAUTH_ALLOWED_REDIRECT_HOSTS` | `chatgpt.com,localhost,127.0.0.1` |

MCP clients discover metadata from:

```text
/.well-known/oauth-protected-resource/mcp
/.well-known/oauth-authorization-server
```

## Tool Modes

`DEVSPACE_TOOL_MODE` controls the tool surface.

| Value | Behavior |
| --- | --- |
| `minimal` | Default. Exposes `open_workspace`, `read`, `write`, `edit`, and `bash`. Clients use `bash` with tools such as `rg`, `find`, and `ls` for inspection. |
| `full` | Exposes the minimal tools plus dedicated `grep`, `glob`, and `ls` tools. |
| `codex` | Experimental. Exposes `open_workspace`, `read`, `apply_patch`, `exec_command`, and `write_stdin`. Existing mutation and shell tools are hidden. |

`DEVSPACE_MINIMAL_TOOLS` remains a backward-compatible alias when
`DEVSPACE_TOOL_MODE` is unset: `1` selects `minimal` and `0` selects `full`.
The `codex` mode must be selected through `DEVSPACE_TOOL_MODE` and always uses
its fixed short tool names regardless of `DEVSPACE_TOOL_NAMING`.

Codex-mode commands run without a PTY by default. Set `tty: true` on
`exec_command` for interactive terminal programs. PTY support uses the optional
`node-pty` dependency; `write_stdin` can send input, poll output, and resize PTY
sessions.

## Command Output Retention and Inline Modes

Shell and process tools preserve stdout and stderr locally up to the configured storage
ceiling before constructing the MCP response. The response can then expose the available
output in one of four modes without making the local log the conversation transcript.

| Mode | Behavior |
| --- | --- |
| `auto` | Return complete output below the soft inline ceiling; otherwise return a bounded head/tail preview plus an `outputId`. |
| `full` | Request complete inline output. An explicit per-call `maxInlineCharacters` is the ceiling for that call; otherwise the server hard ceiling applies. If the applicable ceiling is exceeded or complete output is not yet available, DevSpace returns a preview plus an `outputId`. |
| `preview` | Return a bounded head/tail preview and preserve output under an `outputId` up to the storage ceiling. |
| `metadata` | Omit the output body and return status, original counts, digest, retention metadata, and an `outputId`. Inline characters are zero and omitted characters equal the original count. |

Full MCP hosts expose persistent UX actions:

```text
get_output_mode
set_output_mode
read_output
```

`set_output_mode` changes the active default immediately and stores it in
`<stateDir>/output-mode.json`. It survives later workspaces, chats, and server restarts.
The configured `outputMode` below is the initial fallback when no persistent selection
exists.

Hosts limited to the original five DevSpace tools use virtual paths through the existing
`read` and `write` actions. These paths are intercepted by DevSpace and are not real
filesystem locations:

```text
devspace://settings/output-mode
devspace://outputs/<outputId>
```

Write one of `auto`, `full`, `preview`, or `metadata` to the settings path to change the
persistent mode. Read the same path to report it. Read a virtual output path to retrieve
preserved command output; for that path only, `offset` is a 1-based character offset and
`limit` is a character count.

`bash`, `exec_command`, and `write_stdin` accept optional per-call fields in full MCP
hosts:

```json
{
  "outputMode": "preview",
  "maxInlineCharacters": 20000
}
```

A five-tool host can apply the same override to one `bash` command by prefixing the
command string. DevSpace removes these assignments before shell execution:

```text
DEVSPACE_OUTPUT_MODE=preview DEVSPACE_MAX_INLINE_CHARACTERS=20000 <command>
```

The per-call ceiling cannot exceed the server hard ceiling. When the output is stored,
the result includes an `outputId`, SHA-256 digest, original byte/character/line counts,
retention deadline, and whether storage was complete.

Retrieve stored output in bounded character chunks:

```json
{
  "workspaceId": "ws_...",
  "outputId": "out_...",
  "offset": 0,
  "limit": 12000
}
```

The dedicated `read_output` action and the five-tool virtual `read` route both return
`nextOffset` and `complete`. `complete: true` means the finalized locally preserved stream
has been exhausted; `outputStoredCompletely` separately indicates whether it contains the
entire original output. A capped preserved prefix therefore terminates cleanly with
`complete: true` and `outputStoredCompletely: false`, while a running stream remains
incomplete. Output IDs are bound to the workspace that created them.

Configure initial defaults in `~/.devspace/config.json`:

```json
{
  "outputMode": "auto",
  "inlineOutputCharacters": 12000,
  "hardInlineOutputCharacters": 500000,
  "outputRetentionHours": 24,
  "maxStoredOutputBytes": 104857600
}
```

Equivalent environment variables are listed above. A mode selected through the dedicated
action or five-tool virtual settings path takes precedence at runtime and is reported by
either `get_output_mode` or the virtual settings read. Stored logs live under the
configured DevSpace state directory in `outputs/`. If an individual result exceeds
`maxStoredOutputBytes`, DevSpace records `outputStoredCompletely: false` rather than
silently claiming that the complete output is available.

`read`, `grep`, `glob`, and `ls` also accept the inline mode controls, but they do not
create command-output records. Their native path, line, and pattern controls remain the
preferred way to narrow large inspection results.

When widgets are set to `changes` or `off`, text-heavy tools omit unused card payloads
instead of sending another preview to the UI. `changes` mode still attaches the workspace
and settings cards so output-mode controls remain interactive; `off` disables all cards.

See [`output-modes-and-chatgpt-ux.md`](output-modes-and-chatgpt-ux.md) for natural-language
selection rules, ChatGPT behavior, `read_output`, and calibration.

## Widgets

`DEVSPACE_WIDGETS` controls ChatGPT Apps iframe usage.

| Value | Behavior |
| --- | --- |
| `full` | Default. Widget UI is attached to exposed workspace, file, edit, and shell tools. |
| `changes` | Enables the aggregate `show_changes` tool and attaches widget UI to `open_workspace`, output settings, and `show_changes`. |
| `off` | Disables widget UI. |

## Skills

| Variable | Purpose |
| --- | --- |
| `DEVSPACE_SKILLS` | Set to `0` to hide skills. Enabled by default. |
| `DEVSPACE_SUBAGENTS` | Set to `1` to expose configured agent profiles as Subagents. Experimental and disabled by default. |
| `DEVSPACE_AGENT_DIR` | Defaults to `~/.codex`; its `skills` child is loaded for compatibility. |
| `DEVSPACE_SKILL_PATHS` | Optional comma-separated additional skill directories. |

DevSpace discovers standard Agent Skills from:

- `~/.agents/skills`
- project `.agents/skills`
- `~/.devspace/skills`

It also keeps compatibility with:

- the bundled `subagent-delegation` skill when `DEVSPACE_SUBAGENTS=1`, unless `~/.devspace/skills/subagent-delegation/SKILL.md` exists
- `DEVSPACE_AGENT_DIR/skills`, defaulting to `~/.codex/skills`
- additional paths from `DEVSPACE_SKILL_PATHS`

When Subagents are enabled, DevSpace discovers agent profiles
from:

- `~/.devspace/agents/*.md`
- project `.devspace/agents/*.md`

`open_workspace` returns a compact catalog containing profile names,
descriptions, providers, and optional models/thinking levels so the host model can choose an
agent without reading provider-specific launch details. `devspace agents ls`
lists existing subagent sessions for the current workspace, scoped by the
workspace environment injected into shell commands. The `subagent-delegation`
skill teaches the model to use only the minimal `devspace agents ls`,
`devspace agents run`, and `devspace agents show` workflow.

Starter profile templates are available under `examples/agents/`. Copy or adapt
them into one of the active profile directories before use.

Legacy project paths such as `.pi/skills` can be added through `DEVSPACE_SKILL_PATHS` when needed.

Example:

```bash
DEVSPACE_SKILL_PATHS="$HOME/.claude/skills,$HOME/company/skills" \
npx @waishnav/devspace serve
```

## Logging

| Variable | Default |
| --- | --- |
| `DEVSPACE_LOG_LEVEL` | `info` |
| `DEVSPACE_LOG_FORMAT` | `json` |
| `DEVSPACE_LOG_REQUESTS` | `1` |
| `DEVSPACE_LOG_ASSETS` | `0` |
| `DEVSPACE_LOG_TOOL_CALLS` | `1` |
| `DEVSPACE_LOG_SHELL_COMMANDS` | `0` |
| `DEVSPACE_TRUST_PROXY` | `0` |

Set `DEVSPACE_LOG_FORMAT=pretty` for local debugging.

Set `DEVSPACE_LOG_SHELL_COMMANDS=1` only when you intentionally want command
previews in logs.

## Env-Only Example

```bash
DEVSPACE_OAUTH_OWNER_TOKEN="$(openssl rand -base64 32)" \
DEVSPACE_ALLOWED_ROOTS="$HOME/personal,$HOME/work" \
DEVSPACE_PUBLIC_BASE_URL="https://devspace.example.com" \
DEVSPACE_WORKTREE_ROOT="$HOME/.devspace/worktrees" \
DEVSPACE_TOOL_MODE="minimal" \
DEVSPACE_WIDGETS="full" \
npx @waishnav/devspace serve
```

The environment assignments must be part of the same command invocation, or
exported first.
