# Output Modes and ChatGPT UX

DevSpace separates command execution from how much output is inserted into a chat turn.
Command output is preserved locally up to the configured storage ceiling while the MCP
response uses a full view, a bounded preview, or metadata only.

## Output modes

Output mode is a persistent DevSpace setting, not something users must attach to every
command. The active mode is stored under the DevSpace state directory and survives later
tools, workspaces, ChatGPT conversations, and DevSpace restarts.

| Mode | Behavior | Best use |
| --- | --- | --- |
| `auto` | Complete output below the soft ceiling; otherwise a bounded head/tail preview plus an `outputId`. | Default behavior. |
| `full` | Complete inline output when the available complete output fits under the applicable ceiling. An explicit per-call `maxInlineCharacters` becomes the ceiling for that call; otherwise the server hard ceiling applies. DevSpace falls back explicitly and reports `fullInlineRefused: true`. | Evidence that must be visible in one turn. |
| `preview` | Bounded head/tail preview plus an `outputId` for locally preserved output. | Verbose builds, audits, and long-running sessions. |
| `metadata` | Status, original counts, digest, retention, and `outputId` without the output body. Inline characters are reported as zero and all original characters as omitted. | Quiet automation and polling. |

## Full MCP and frozen five-tool hosts

DevSpace supports both host shapes without requiring users to learn different language.

A full MCP host can expose these dedicated actions:

```text
get_output_mode
set_output_mode
read_output
```

Some ChatGPT app installations retain a frozen snapshot containing only the original
five DevSpace tools:

```text
open_workspace
read
write
edit
bash
```

For those hosts, DevSpace implements the same behavior through virtual paths handled by
the existing `read` and `write` actions. No real file is created at these paths.

### Persistent mode through the five-tool interface

Set the mode with `write`:

```json
{
  "workspaceId": "ws_...",
  "path": "devspace://settings/output-mode",
  "content": "full"
}
```

Read the current mode with `read`:

```json
{
  "workspaceId": "ws_...",
  "path": "devspace://settings/output-mode"
}
```

The `open_workspace` result teaches the model these exact routes. The user still says
only “Set DevSpace to full,” “run normally,” “use preview,” or “run quietly.”

### One-command override through the five-tool interface

A leading control assignment changes presentation for one command without changing the
persistent mode:

```text
DEVSPACE_OUTPUT_MODE=full <command>
```

An optional per-command inline ceiling can be included:

```text
DEVSPACE_OUTPUT_MODE=preview DEVSPACE_MAX_INLINE_CHARACTERS=40000 <command>
```

DevSpace parses and removes these assignments before passing the remaining command to
the shell. Full MCP clients can instead use the optional `outputMode` and
`maxInlineCharacters` input fields directly.

## Selection policy in ChatGPT

Users control DevSpace with ordinary language. They do not need to know MCP enum names,
JSON arguments, virtual paths, or configuration-file paths.

| User wording | Persistent or one-call behavior |
| --- | --- |
| “Set DevSpace to full.” | Persist `full`; later reads and commands inherit it. |
| “Set DevSpace to auto” or “run normally.” | Persist `auto`. |
| “Use preview mode” or “do not flood the chat.” | Persist `preview`. |
| “Run quietly” or “metadata only.” | Persist `metadata`. |
| “What output mode is DevSpace using?” | Report the active mode and configured ceilings. |
| “Show the complete untruncated output for this command only.” | Use a one-command `full` override and leave the persistent mode unchanged. |
| “Show at most 40,000 characters for this command.” | Use a one-command inline ceiling. |
| “Show the next chunk” or “continue the output.” | Retrieve the next bounded range from the preserved output. |

The server instructions and every `open_workspace` result explicitly teach the model
both the dedicated-action route and the five-tool compatibility route.

## Stored-output retrieval

When a command returns an `outputId`, a full MCP host can call `read_output` with a
zero-based character offset:

```json
{
  "workspaceId": "ws_...",
  "outputId": "out_...",
  "offset": 0,
  "limit": 12000
}
```

A five-tool host calls `read` with a virtual output path. For this virtual path only,
`offset` is a 1-based character offset and `limit` is a character count:

```json
{
  "workspaceId": "ws_...",
  "path": "devspace://outputs/out_...",
  "offset": 1,
  "limit": 12000
}
```

Both routes return `nextOffset`, `complete`, the digest, retention metadata, and storage
status. `complete: true` means the finalized locally available stream has been exhausted.
`outputStoredCompletely: true` separately means that locally available stream contains
the entire original output. When the storage ceiling was reached, retrieval terminates
cleanly at the end of the preserved prefix with `outputStoredCompletely: false` rather
than looping forever. A running stream never reports `complete: true`. Repeating from
`nextOffset` reconstructs the locally preserved stream exactly. The output ID is
restricted to the workspace that created it. Expired, malformed, unknown, and
cross-workspace IDs fail explicitly.

## Card behavior

Every workspace card is expandable, even when the project has no AGENTS files or skills.
The expanded workspace card displays **Auto**, **Full**, **Preview**, and **Metadata**
buttons and visibly identifies the active mode. Card buttons call the app-only
`set_output_mode_ui` action. That action deliberately has no `resourceUri`, so a click
updates the existing card in place instead of asking the host to mount a second widget.
This remains separate from the model-facing frozen five-tool snapshot: conversational
mode changes still use the virtual `write` route when the model cannot see the dedicated
action.

Dedicated `get_output_mode` and `set_output_mode` results use the same settings card in
both `full` and `changes` widget modes. Output widgets receive a bounded preview even in
`full` mode so the same large result is not duplicated into both the model transcript
and the embedded card.

## Defaults are not host limits

The defaults are policy values, not measured ChatGPT limits:

```json
{
  "outputMode": "auto",
  "inlineOutputCharacters": 12000,
  "hardInlineOutputCharacters": 500000,
  "outputRetentionHours": 24,
  "maxStoredOutputBytes": 104857600
}
```

Pi's existing Bash backend has a separate 50 KiB internal preview boundary. DevSpace
uses Pi's full temporary log when that boundary is crossed, so Pi's preview size is not
the DevSpace inline limit.

## Calibration

Run the local MCP calibration dataset generator:

```bash
npm run calibrate:output -- --repetitions 3 --output-dir <directory>
```

It tests a matrix of output sizes, modes, and widget settings and records:

- tool-call latency;
- serialized MCP response size;
- inline, structured, and widget payload sizes;
- output-mode selection;
- local heap deltas;
- complete-output storage status;
- dedicated and five-tool chunk reconstruction;
- SHA-256 verification.

The generated `local-mcp-summary.json` is valid evidence about DevSpace's local MCP
implementation. Calibration-created workspace, state, and config directories are removed
on normal completion and process exit. The requested output directory is preserved. The
dataset is not evidence about ChatGPT's private web-app thresholds.

The generator also creates `chatgpt-soak-cases.jsonl`. That file is an observation
template for end-to-end tests after the exact build is installed. The ChatGPT dataset
must record delivery failures, browser behavior, and repeated-call latency separately
from the local MCP dataset.
