# Ticket #163: viewport layout verification

The CSS `lg` breakpoint was 960px while the frame hook used 1024px, and a second right-column fold kept the sidebar collapsed through 1180px. CSS and the hook now agree at 1024px, with both sidebars docked above that threshold unless the person collapsed them. The 768px navigation-rail and 960px floating-panel thresholds remain. Input type and installation status do not select the layout.

Viewport, orientation, visual viewport and supported segment/spanning changes refresh layout media queries. Visual viewport width is deliberately not used as layout width, so pinch zoom and keyboard occlusion do not select the phone form. Drawer intent, right-column page selection and persisted collapse choices survive transitions. The sheet and composer stay mounted; disabling native scroll anchoring on the sheet prevents a width reflow from changing its scroll offset.

Shared button, icon button, field and menu primitives retain at least 44px touch targets at every width. Text fields, including contenteditable fields, stay at least 16px on coarse input. Existing hover-independent sidebar actions and swipe gestures remain separate from layout selection.

## Reproducible browser evidence

Run after `pnpm install` and `pnpm typecheck`:

```sh
CHROMIUM_PATH=/usr/bin/chromium node scripts/smoke-foldable-layout.mjs
```

Omit `CHROMIUM_PATH` to use Playwright's installed Chromium. The script starts its own Vite server, closes it and its browser in `finally`, and saves the screenshots beside this file. It uses production Frame, Sheet, layout hook, motion and input primitives with fictional job content. It does not require an account, create jobs or accept a policy.

- [Outer screen, 390 × 844](outer.png): the same draft and sheet offset, with both sidebars in drawers.
- [Inner screen, 1024 × 900](inner.png): both sidebars docked with the draft and sheet offset preserved.
- [Reported vertical hinge, 1104 × 900](hinge.png): navigation before x=540, work after x=564, leaving the reported 24px hinge clear. The title bar stays in the first segment. Horizontal-hinge assertions keep the shell in the upper segment; a narrow split viewport keeps the phone shell within the first segment. CDP captures this screenshot directly to retain segment emulation.

The browser test exercises 390, 768, 844, 1023, 1024, 1180, 1366 and 1440px widths, including portrait/landscape transitions, an iPhone user agent with touch and both values of the iOS standalone flag, and mouse-driven windows. It checks actual computed visibility, target height and field font size, absence of horizontal overflow, draft identity/value, sheet identity/offset, drawer restoration, safe-area padding and CSS segment geometry.

This is Chromium emulation of the shared layout behavior. Physical iPhone Duo, iPad, Galaxy Z Fold and Pixel Fold hardware, Safari/WebKit and installation of a real PWA were not available in this environment. The standalone flag check does not claim an installed-PWA or Safari test.

## Automated checks

`responsive.test.tsx` adds 20 behavioral cases for threshold selection, media/resize/orientation/visualViewport/screen/segment/spanning events, keyboard/zoom independence, drawer and page preservation, stable sheet/draft nodes and listener cleanup. Existing shell, frame and per-space column tests also run.

A complete rebased run passes all 1,785 UI tests across 215 files, including the 70 focused shell cases. A later run after concurrent ticket #166 reports 1,791 passes and one composer text-selection timing failure; all 45 composer tests pass when rerun in isolation without edits. The browser smoke test passes. Typecheck, lint and the workspace build pass. The broad test run encounters an environment failure loading the glibc sqlite-vec ARM64 extension on Alpine. A fresh `origin/main` baseline reproduces the storage test's same six failures and six passes, without this change. The node suite reports 2,526 passing, 950 failing and 228 skipped tests across 353 files, including other unchanged server failures and cascading teardown errors. The full suite is therefore not claimed green. An AppFrame test that failed in a concurrent broad run passes all 37 cases when rerun alone.
