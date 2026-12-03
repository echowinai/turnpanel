# Ticket #170: foldable sidebar modes

The 768px rail breakpoint now selects the entire frame mode: phone drawers below it and docked, resizable sidebars above it. This replaces the floating tablet panel and separate right-column threshold because they mixed navigation models on inner screens. Existing saved column choices still apply; mobile drawer intent remains separate and returns on folding.

Docked touch gestures use the touched half to disambiguate closing when both columns are open. Rightward opens left or closes right; leftward opens right or closes left. Resize handles and horizontal content keep their gestures, app frames retain their existing gesture arbitration, and the outermost 16px remains available to browser/system navigation in docked browser windows (installed mode accepts true edge starts). Changing mode cancels an unfinished swipe. Docked gestures never page sidebar apps.

## Recordings

- [Browser](browser.webm): outer screen, rotations, inner screen, hamburger resize, both swipe directions and fold/unfold.
- [Installed mode flag](installed.webm): the same sequence with the standalone flag.
- [Inner screen](inner.png), [outer screen](outer.png), [reported hinge](hinge.png).

Run `CHROMIUM_PATH=/path/to/chromium node scripts/smoke-foldable-layout.mjs` after `pnpm typecheck`. The production Frame and hook render fictional content without account setup or policy consent. Assertions cover iPhone browser/standalone, iPad and Android user agents at phone, foldable and tablet widths, mouse desktop at the same thresholds, hinge/safe-area geometry, actual content resizing, and stable draft/scroll nodes. These are Chromium emulations, not physical Safari, iPad or Android hardware results.

## Validation and design review

The complete UI run passes 1,853 tests across 218 files after rebasing onto ticket #171. Shell regressions pass, including layout boundaries, both hamburger modes, saved choices, swipe mapping, content scrolling, touch resize and canvas ownership, browser-edge priority and cancellation during folding. The complete UI suite, TypeScript project check, repository lint and production build pass. The full repository run initially hit the VM's musl/glibc sqlite-vec mismatch. For validation only, the same sqlite-vec 0.1.9 source was compiled for musl into this worktree's untracked installed dependency. The node suite then passed 3,888 tests with 10 failures in three unchanged server suites and four EPIPE errors. An unchanged origin/main snapshot reproduced exactly those counts and failures (server.e2e, harnesses/host-launcher and harnesses/tools). No tests were disabled or changed to conceal those failures.

Defaults: existing saved choices win, with both docked columns open for a new person. Ownership/protection: folding keeps page, scroll, draft and independent drawer choices. Trust: collapse, reopen and scroll remain reversible. Progress, purchases and consent are unchanged and do not apply to this navigation fix.
