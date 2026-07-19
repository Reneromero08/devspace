# DevSpace Output UX Release 1.1.0-fork.1

Status: fork release candidate

Branch: `fork/output-calibration`

Scope: persistent and retrievable tool-output presentation for ChatGPT and other MCP
hosts, including compatibility with ChatGPT app snapshots that expose only the original
five DevSpace tools.

## User-facing behavior

Users can say:

```text
Set DevSpace to auto.
Set DevSpace to full.
Set DevSpace to preview.
Set DevSpace to metadata.
What output mode is DevSpace using?
Show the complete output for this command only.
Continue the saved output.
Show the complete saved output in chunks.
```

The persistent setting survives workspaces, chats, and server restarts. Workspace cards
show the active mode and provide Auto, Full, Preview, and Metadata controls.

## Host compatibility

Full MCP hosts use:

```text
get_output_mode
set_output_mode
read_output
```

Frozen five-tool hosts use the existing actions with virtual paths:

```text
write devspace://settings/output-mode
read  devspace://settings/output-mode
read  devspace://outputs/<outputId>
```

One-command overrides use leading compatibility assignments that DevSpace strips before
shell execution:

```text
DEVSPACE_OUTPUT_MODE=full DEVSPACE_MAX_INLINE_CHARACTERS=40000 <command>
```

## Safety and invariants

- Virtual paths never resolve to or create filesystem entries.
- Output IDs remain workspace-bound and expire under the configured retention policy.
- `full` falls back explicitly when the hard inline ceiling is exceeded.
- Complete stored output carries SHA-256, byte, character, line, and expiration metadata.
- Persistent mode changes are atomic and stored under the DevSpace state directory.
- Existing five-tool schemas remain backward-compatible.

## Version decision

The fork version is `1.1.0-fork.1`. The minor bump reflects a new persistent UX and
retrieval interface. The `fork.1` prerelease suffix prevents this local fork build from
being confused with an upstream `@waishnav/devspace` release.

## Custody

This release is for `Reneromero08/devspace`. It does not update, merge, publish to, or
open a pull request against `Waishnav/devspace`.
