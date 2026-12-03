# Ticket 159: harness sync defaults

Skills and memory sync now default to on for every space. The setting owner is shared by the API, CLI, tools and UI, with no edition or space-kind exception.

Existing-space decision: the old default was never persisted. Only an explicit `harnesses.sync.set` wrote `harness_sync`, so absent settings adopt the new defaults and every saved choice is preserved. This reliably distinguishes untouched defaults from explicit opt-outs; no admin notification or database rewrite is needed.

Native memory remains private unless the document explicitly declares `shareable: true` in frontmatter. Project instruction import stays opt-in, and private `CLAUDE.local.md` also requires the marker. Whole source documents use the existing secret detection before importing facts. Native import locations remain those defined by ticket 73; harnesses without native locations are quietly skipped.

First sync runs before native skills folders are linked. The linker no longer imports unchecked files itself. Different skills with the same name are kept under stable conflict names, tracked with source, owner and hash so subsequent runs and restarts add no copies. Shared skills reach native loaders through the existing links; shared memory reaches every harness through bounded launch guidance, with export names in the report and audit log, without overwriting private files.

Validation includes default-on settings, existing opt-outs, first imports, repeated runs, restart and toggling, conflicts between people's same native paths, private documents, secrets, and a launch integration from Claude Code skills to Codex's linked folder. Settings tests cover on/off switches and the last report.
