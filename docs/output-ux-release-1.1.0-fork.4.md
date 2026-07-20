# DevSpace Output UX Release 1.1.0-fork.4

Status: host-compatibility bugfix

Branch: `fork/output-calibration`

Base release: `1.1.0-fork.3`

## Confirmed host failure

ChatGPT displayed `MCP error -32000: MCP Resource not found` whenever an output-mode
button inside the embedded DevSpace card was clicked. Live DevSpace logs showed no mode
change tool call for the click, proving that the failure occurred inside the host before
the request reached the MCP server.

The failure persisted with both model/app-visible and app-only tool designs. Interactive
mode controls inside the custom-app iframe are therefore not treated as a reliable host
capability for this installation.

## Fix

- Remove Auto, Full, Preview, and Metadata buttons from workspace and settings cards.
- Remove the app-only `set_output_mode_ui` action.
- Keep cards read-only and instruct users to change modes through ordinary chat language.
- Keep persistent mode switching through `set_output_mode` in full MCP hosts and the
  virtual `write` route in frozen five-tool hosts.
- Version the MCP App resource URI as
  `ui://devspace/workspace-app-1.1.0-fork.4.html` so a reconnect cannot reuse the older
  cached iframe identified by the previous unversioned URI.

## Compatibility boundary

This release intentionally chooses a smaller reliable UX over unsupported embedded
controls. Output-mode selection remains fully functional through natural language and
persists across workspaces, chats, and server restarts. The card only reports state.

## Custody

This release applies only to `Reneromero08/devspace`. It does not update, merge, publish
to, or open a pull request against `Waishnav/devspace`.
