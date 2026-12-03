# Ticket #162: space header avatar spacing

The people row used a negative 10px top margin, pulling it into the name row. When faces are present it now uses Tailwind's `mt-2`, the UI's existing 8px spacing token, matching the unchanged `pb-2` below. The header grows by 18px. Invite-only rows retain their existing margin; with neither faces nor Invite the component returns nothing.

## Visual evidence

Captured from the real SpaceSelector, SpacePresenceLine and SpaceToolbar components with fictional data, the repository stylesheet and a simulated presence stream. Before captures restore the original negative margin in the browser; after captures use the changed component. Mobile captures use a touch viewport. The shared header is the same component used in the drawer.

| View | Before | After |
| --- | --- | --- |
| Desktop, light | ![Before](screenshots/desktop-light-before.png) | ![After](screenshots/desktop-light-after.png) |
| Desktop, dark | ![Before](screenshots/desktop-dark-before.png) | ![After](screenshots/desktop-dark-after.png) |
| Mobile, light | ![Before](screenshots/mobile-light-before.png) | ![After](screenshots/mobile-light-after.png) |
| Mobile, dark | ![Before](screenshots/mobile-dark-before.png) | ![After](screenshots/mobile-dark-after.png) |

`geometry.json` records 16 combinations: desktop/touch, light/dark, and 0, 1, 3 or 20 avatars. Assertions check the exact header height and following content delta (18px with faces, zero without), an 8px top margin, and unchanged geometry while the picker is hovered open. Many avatars wrap; the current component has no +N overflow. This ticket's verification covered the shared UI. See [current edition support](../../specs/editions.md#0-server-edition).

## Design review

This changes whitespace only. Existing controls, defaults, navigation, permissions and consent stay unchanged. All behavioral psychology review items are otherwise inapplicable to a spacing correction.

## Validation

- Type checking, lint and build pass.
- Presence and SpacePanel tests: 65 passed, including the new browser spacing test and removal of the empty row.
- Browser capture assertions: all 16 configurations pass.
- Full suite: 951 failed, 4287 passed, 228 skipped. The original component reproduces the unrelated suite failures (primarily the container's sqlite-vec native extension load error). The new browser test fails against the original component as expected. The two additional full-run failures (base-image download and composer focus timing) pass on focused rerun: 53 tests passed.
- Base image release policy: false; no image contents changed.
