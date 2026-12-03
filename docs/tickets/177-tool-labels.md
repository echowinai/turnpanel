# Ticket 177: friendly tool activity

The shared API presentation registry normalises harness tool spellings and supplies running,
finished and failed labels, key arguments and built-in icon keys. Dynamic registry definitions
supply app and connection display identity. Existing events resolve missing identity on read;
raw names and full arguments remain available in expanded rows and debugging tooltips.

![Tool activity across states, apps and connections](../screenshots/ticket-177-tool-labels.png)

![Expanded tool with raw identifier and full arguments](../screenshots/ticket-177-expanded-tool.png)

Screenshots render the real ToolRow component with fictional fixtures and the production stylesheet.

Validation after independent review corrections:

- TypeScript project build, Biome/repository lint and the workspace build pass.
- All 831 affected tests pass (815 core regressions cleanly), covering real Pi `tools.call` and Cursor ACP envelopes,
  production connection display labels, OpenCode prefixes, Pi tool discovery, metadata lookup caching/errors, annotation titles,
  common-tool copy and app-icon status styling. The app-program suite still emits its existing EPIPE errors.
- The full suite passed 5,843 tests. Ten unrelated failures reproduce on pristine `origin/main`:
  six onboarding end-to-end expectations, three harness-removal/repair tests blocked by the
  environment's protected installation folder and one host-process timeout. Existing app-program
  EPIPE errors also reproduce on pristine main. No tests were skipped or disabled by this change.
- This Alpine VM's default musl Node cannot load the glibc SQLite extension. Tests and builds
  use an isolated Node 24.22.3 with matching glibc native bindings, using the image's glibc
  loader detection shim. Dependency adaptations are confined to untracked worktree dependencies.

The shared base-image policy flags packages/api changes, since that package is bundled into
space tools. A base image release is required for its updated tool contract and presentation registry.
