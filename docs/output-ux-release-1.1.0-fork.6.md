# DevSpace Output UX Release 1.1.0-fork.6

Status: production release candidate

Branch: `local/release-1.1.0-fork.6`

Production base: `d3379b405f05a531547a860e958d0d6fffb2b0d6`

This release packages the active bounded-output and cancellation-propagation
lineage. It does not install or merge the historical fork.5 implementation.

## Output contract

- Small command output remains complete inline.
- Large Pi output is preserved outside the immediate ChatGPT context.
- The initial large-output response uses a conservative bounded head/tail
  preview and compact `structuredContent`.
- Complete stored output is identified by an opaque, workspace-bound output
  ID.
- `read_output` returns only bounded requested ranges.
- `search_output` returns only bounded matches.
- Complete byte count, line count, and SHA-256 describe the stored output.
- Initial responses and structured content never reconstruct or duplicate the
  complete large payload.

## Process handling

- Timeout cleanup terminates the attributable process tree and leaves DevSpace
  immediately reusable.
- Genuine MCP cancellation signals are propagated through DevSpace into Pi's
  existing process cancellation path.
- ChatGPT's **Stop answering** control did not emit a usable MCP cancellation
  signal in the tested custom-app workflow. This release does not claim that
  the Stop button terminates remote operations.

Operational rule:

```text
ChatGPT Stop answering is not a supported remote-process cancellation control.
DevSpace timeouts remain the reliable safeguard.
Genuine MCP cancellation signals are correctly propagated when a client sends them.
```

## Production validation

- Bounded large-output storage, compact metadata, first/final bounded reads,
  exact marker searches, dimensions, and SHA-256 passed through the real
  ChatGPT web app.
- Timeout cleanup and immediate reuse passed in production.
- Pre-release baseline `FINAL_PHASE_BASELINE_OK` passed through a fresh
  standard ChatGPT conversation with exit code zero.
- Pre-release final reuse `FINAL_REUSE_OK` passed with no service restart or
  lingering child.
- Background-child live test:
  `NOT RUN — SOURCE TEST NOT SAFELY DRIVABLE THROUGH CHATGPT`. The exact source
  regression uses an injected fake child-process lifecycle rather than a safe
  shell reproduction.
- Late-stream live test:
  `NOT RUN — NOT RELIABLY DRIVABLE THROUGH CHATGPT`. The exact source
  regression injects stream errors and teardown races into fake streams.
- The source-level safe-Bash, bounded-output, output-store, compact-result,
  OAuth, and cancellation suites remain release gates.

## Dependency status

The locked production dependency tree currently reports eight advisories:
one high and seven moderate. This release does not change dependencies, alter
the lockfile dependency graph, or attempt advisory remediation.

## Custody

This release is built locally from `Reneromero08/devspace`. It does not publish,
push, merge into, or create a remote release for `Waishnav/devspace` or any
historical fork branch.
