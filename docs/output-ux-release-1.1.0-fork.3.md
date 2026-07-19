# DevSpace Output UX Release 1.1.0-fork.3

Status: card-interaction bugfix release

Branch: `fork/output-calibration`

Base release: `1.1.0-fork.2`

## Fixed defect

Clicking **Auto**, **Full**, **Preview**, or **Metadata** successfully changed the
persistent mode, but ChatGPT then displayed:

```text
MCP error -32000: MCP Resource not found
```

The embedded card called the model-facing `set_output_mode` tool. That tool advertised
the workspace card `resourceUri`, so the host attempted to mount a second MCP App resource
for the nested button call. The state change succeeded, but the nested resource mount
failed.

## Corrected architecture

- `get_output_mode` and `set_output_mode` are model-only tools and may advertise the
  settings card resource when invoked conversationally.
- `set_output_mode_ui` is a dedicated app-only tool.
- `set_output_mode_ui` deliberately has no `resourceUri` and returns no result-card
  metadata.
- The existing embedded card consumes the structured result and updates its own active
  mode, header summary, and settings text in place.
- The app-only control cannot write arbitrary files and is narrower than exposing the
  general `write` action to the iframe.

## Regression coverage

Tests require:

- model-facing settings tools to have visibility `["model"]`;
- the UI control tool to have visibility `["app"]`;
- the UI control tool to have no `resourceUri`;
- app-only mode calls to return no `_meta` card payload;
- output-mode request routing to use `set_output_mode_ui`;
- workspace cards to preserve checkout mode while updating `outputMode`;
- settings cards to update mode text and inline ceilings in place;
- the isolated packaged tarball to preserve the same visibility and resource contract.

## Custody

This release belongs only to `Reneromero08/devspace`. It does not modify, publish to, or
open a pull request against `Waishnav/devspace`.
