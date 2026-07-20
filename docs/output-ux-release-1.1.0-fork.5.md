# DevSpace Output UX Release 1.1.0-fork.5

Status: installed fork bugfix candidate

Branch: `fork/output-calibration`

Base release: `1.1.0-fork.4`

## Trigger

After the DevSpace app was removed and recreated, ChatGPT accepted the tool catalog but
showed `Error loading app: Failed to fetch template` for the dotted versioned resource
URI:

```text
ui://devspace/workspace-app-1.1.0-fork.4.html
```

The source checkout and globally installed package both passed direct MCP
`resources/list` and `resources/read` calls for that URI. This isolated the failure to
ChatGPT's live handling of the changed template identifier rather than missing DevSpace
HTML or assets.

## Changes

- Restore the primary tool template URI that previously rendered successfully in
  ChatGPT:

  ```text
  ui://devspace/workspace-app.html
  ```

- Continue serving the `fork.4` dotted URI as a compatibility alias for already-scanned
  clients.
- Keep output-mode cards read-only. Mode changes remain conversational through the
  existing MCP tools.
- Add permanent integration and packaged-build tests that call both `resources/list`
  and `resources/read`, verify the MCP App MIME type, and verify valid HTML for the
  primary and compatibility URIs.

## Validation requirement

A release is not considered host-ready until all of the following pass:

1. source MCP resource listing and reading;
2. installed-package MCP resource listing and reading;
3. production build and package hash verification;
4. a fresh ChatGPT app registration rendering a new card through the primary stable URI.

## Custody

This release belongs only to `Reneromero08/devspace`. It does not publish to or modify
`Waishnav/devspace`.
