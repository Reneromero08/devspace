# Bounded Bash Output Retrieval

When Pi truncates a large Bash result, DevSpace preserves the complete output in
its private output store and keeps the initial MCP response small. The response
contains a bounded head/tail preview plus complete-output dimensions, SHA-256,
expiration, and an opaque `outputId`. The ID is workspace-bound and is not a
filesystem path.

Use `search_output` first when looking for specific evidence. Use `read_output`
only for the line or byte range needed by the current task, including first or
final chunks for boundary markers. Do not automatically paginate or repeatedly
read chunks to reconstruct an entire stored output inside a conversation. A
returned chunk is not necessarily the complete output.

Defaults are deliberately conservative:

- initial preview: at most 3 KiB and 80 source lines, split between the head and tail
- `read_output`: at most 100 lines and 8 KiB by default
- `search_output`: at most 20 matches and 8 KiB by default

Callers may explicitly request up to the hard ceilings of 200 lines and 32 KiB
for reads, or 50 matches and 32 KiB for searches. Requests above a hard ceiling
are rejected rather than silently clamped. Stored output expires after the
retention period reported by the tool.

## Deployment And ChatGPT Schema Refresh

After this change is approved for deployment:

1. Deploy the exact tested local package.
2. Restart only DevSpace.
3. Refresh or rescan the DevSpace app's actions in ChatGPT.
4. Reapprove changed tools if prompted.
5. Start a new standard Chat conversation.
6. Select DevSpace before the first message.
7. Confirm `read_output` and `search_output` appear before testing.
8. Do not use Agent mode for this validation.
9. Do not assume an old conversation has refreshed tool schemas.
