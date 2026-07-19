# DevSpace Output UX Release 1.1.0-fork.2

Status: fork bugfix release candidate

Branch: `fork/output-calibration`

Base release: `1.1.0-fork.1`

## Fixed defects

1. Workspace-card output buttons now call the app-visible `set_output_mode` action rather
   than model-only `write`.
2. Workspace cards correctly select `summary.outputMode` instead of confusing checkout
   mode with output mode.
3. Locally capped output retrieval terminates at the end of the preserved prefix and
   reports `outputStoredCompletely: false` instead of looping forever.
4. Running output never reports retrieval `complete: true` before finalization.
5. Output-mode persistence uses temporary-file plus rename replacement and removes failed
   temporary writes.
6. Metadata mode truthfully reports zero inline characters and all original characters as
   omitted.
7. Malformed percent-encoded virtual output paths fail with a controlled error.
8. Five-tool command controls accept leading whitespace and reject a control-only command.
9. Invalid inline controls are rejected before shell execution or process interaction.
10. An explicit `maxInlineCharacters` is authoritative in `full` mode rather than being
    ignored in favor of the server hard ceiling.
11. Full-output fallback receipts distinguish incomplete/running output from an exceeded
    inline ceiling.
12. Truncation messages use host-neutral conversational retrieval wording.
13. Output settings cards remain attached in `changes` widget mode.
14. Token-load and calibration CLI flags reject missing values and malformed size lists.
15. Calibration and packaged-verification temporary directories are cleaned on normal
    completion and process exit.
16. Chunk retrieval no longer rereads and decodes the entire stored log for every range;
    sequential continuation caches character-to-byte positions and advances directly
    through UTF-8 data.
17. A truncated or corrupt log that is shorter than its metadata now fails explicitly
    instead of producing a non-advancing retrieval loop.

## Retrieval semantics

`complete` means the finalized locally available stream has been exhausted.
`outputStoredCompletely` separately reports whether that locally available stream contains
the entire original output. This allows capped local prefixes to terminate cleanly without
claiming completeness of the original stream.

## Validation requirements

The release candidate must pass:

- TypeScript typecheck;
- complete repository test suite, including process-level release-tool tests;
- production build;
- staged diff validation;
- isolated tarball installation;
- packaged MCP catalog and output-UX verification;
- native SQLite load;
- live five-tool mode, full-cap, metadata, and retrieval checks.

## Custody

This release belongs only to `Reneromero08/devspace`. It does not publish to, merge into,
or open a pull request against `Waishnav/devspace`.
