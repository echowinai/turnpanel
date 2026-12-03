# Mobile tour review (#160)

The tour now owns temporary drawer state while it runs. Step locations choose the left or right drawer, the right page is selected for Recent and Widgets, and the highlight waits for visible, stable geometry. Missing or covered targets are skipped. Finish, Skip and unmount restore the original drawers and right page. Phones get gesture guidance and a Widgets step. The four existing desktop steps remain.

The screenshots below come from `apps/ui/e2e/tour.html`. It uses the production frame, drawer springs, right pager, rail and tour, with deterministic sample page contents and a sample composer. It does not contact a server or accept any consent.

| Screenshot | View |
| --- | --- |
| [Spaces](spaces-320-light.png) | Small phone, 320 × 568, light |
| [Recent](recent-390-light.png) | Phone, 390 × 844, light |
| [Widgets](widgets-390-dark.png) | Phone, 390 × 844, dark |
| [Gestures](gestures-landscape-dark.png) | Landscape, 844 × 390, dark |

Reproduce with Vite running in `apps/ui`:

```sh
node apps/ui/e2e/tour.spec.ts --base http://127.0.0.1:47460 --shots /tmp/tour-shots
```

An optional `--chromium <binary>` uses an installed browser. `--width <pixels>` selects one width for diagnosis. The script checks all steps, viewport containment, target hit testing, card/target separation on mobile, drawer changes, restoration, replay, Skip and actual target clicks/taps. It covers 320×568, 375×667, 390×844, 430×932, 540×720, 768×1024, 1024×768, 900×600, 844×390 and 1440×900 in light and dark. These are Chromium browser emulations, including foldable-sized and tablet windows, not claims of physical iPhone, Android or dual-screen hardware testing. Safari and installed iOS PWA testing still require those devices. Unit tests separately cover notch/home-indicator bounds and landscape insets, where desktop Chromium does not supply real safe-area values.

Validation: typecheck, lint and build pass. The full UI suite passes all 215 files and 1,796 tests, and all twenty browser viewport/theme combinations pass, including real target clicks/taps. The full node suite passes 3,914 tests, with four failures reproduced on untouched main: three harness management tests cannot remove `/opt/harnesses/codex`, and a host-launcher process cleanup test times out with this VM's `ps`. The knowledge-sync tests introduced by a later main commit also pass in a focused rerun. Node tests were run with the available glibc Node 24.22.3 and matching Rolldown binding because the default musl Node cannot load the glibc sqlite-vec extension. No tests were disabled or changed to accommodate these environment issues.
