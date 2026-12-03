# Ticket 184: readable tool activity

Dotted MCP names now share the existing normalizer with double-underscore, colon,
underscored, ACP provider/tool and Pi tools.call envelopes. Tool rows and request
headings share the sentence component. Permission prompts and their resolved
receipts use shared permission wording rather than claiming the operation is
running. Linked calls can include readme.md; standalone approval receipts without
arguments fall back to “Allow reading a file using TurnPanel”. Native harness
approvals keep their original permission headings. Short groups use the same phrases and
emphasized objects with one final “using TurnPanel”. Large groups or missing
arguments retain the count. File names carry full-path tooltips, app operations
resolve installed and draft names, and expanded details retain raw IDs and input.

![Desktop tool group](desktop.png)
![Phone tool group](phone.png)

The screenshots use production components with deterministic fictional calls.
Run Vite on port 7418, then `node apps/ui/e2e/tool-labels.spec.ts`. The browser
check asserts readable collapsed rows, file tooltips, no horizontal overflow,
no raw IDs before expansion, and raw IDs after expansion. It does not accept
agreements or contact model providers. Replay fixtures in the API tests cover
Claude Code, Codex, Cursor, Gemini, Grok, OpenCode and Pi protocol shapes. These
are sanitized replay shapes based on the repository adapters, not seven live
vendor sessions. OpenCode is not installed in this space.

Validation:

- All 1,899 original UI tests passed; new permission regressions additionally
  cover pending, resolved and automatically allowed receipts.
- API presentation tests cover dotted names, encoded arguments, state wording,
  foreign servers, app name metadata and group summaries.
- The server event-page tests, including separate app argument lookups, passed.
- Type checking, lint and the production build passed. Existing lint warnings
  and bundle-size notices remain.
- The broad Node run using the installed glibc Node runtime passed 4,060 tests;
  10 failed and 155 were skipped. All 10 failures reproduced on untouched
  origin/main at 38c8a539 in a separate baseline worktree: six server sign-in
  E2E assertions, three harness-management assertions and one process-cleanup
  timeout (BusyBox ps lacks the requested options). A transient browser-suite
  failure in the broad run passed in the baseline retry.
- The default musl Node cannot load the installed glibc sqlite-vec extension.
  For the server run, a temporary config used the repository's same Node-test
  include/exclude patterns with Cursor's installed Node 24.22.1 and the matching
  temporary glibc Rolldown binding. No tests or assertions were disabled.

Find searches rendered labels. Sub-agent transcripts use the same rows. The
notification system shows generic approval/status titles and job titles rather
than tool IDs; job search results show message snippets rather than tool rows.
No new tool-label registry was introduced for those surfaces. The release-policy script flags `packages/api` as a base-image input, so this
change needs a base-image release for bundled API presentation and event metadata.
