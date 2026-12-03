# #150: Organization title bar colour

An admin can choose Default or one of twelve named gradients in Settings > Organization. Personal exposes the same shared setting in Settings > Instance. Hovering or focusing a swatch previews it; picking saves it through the existing admin-only settings tool. Pending saves disable the picker, failures are shown, and Default restores the original bar.

The directory stores the preset, audits saves and publishes settled local or replicated changes through the existing WebSocket. The initial subscription snapshot covers reconnects and the query/subscription race. Members read public appearance without access to private settings. All clients render the same shared UI, including desktop and installed web apps.

The design tokens own light/dark endpoints, neutral inks, translucent wells, hover, focus and status colours. The bar scopes those tokens to its contents. Long job titles now use the remaining flex space instead of overlapping search and the attention chip. The update indicator links to Updates when an update is available. Native macOS traffic lights retain their reserved inset and system appearance; browser theme-colour and native overlay tint remain unchanged.

## Visual evidence

The fixtures render the real title bar, including the long title, Needs you, update indicator, search, history, notifications and Windows caption buttons. Each preset has separate light and dark captures. The galleries also show the settings picker and live preview.

| Preset | Light | Dark |
| --- | --- | --- |
| Default | [Screenshot](screenshots/default-light.png) | [Screenshot](screenshots/default-dark.png) |
| Ocean | [Screenshot](screenshots/ocean-light.png) | [Screenshot](screenshots/ocean-dark.png) |
| Sunset | [Screenshot](screenshots/sunset-light.png) | [Screenshot](screenshots/sunset-dark.png) |
| Forest | [Screenshot](screenshots/forest-light.png) | [Screenshot](screenshots/forest-dark.png) |
| Aurora | [Screenshot](screenshots/aurora-light.png) | [Screenshot](screenshots/aurora-dark.png) |
| Berry | [Screenshot](screenshots/berry-light.png) | [Screenshot](screenshots/berry-dark.png) |
| Ember | [Screenshot](screenshots/ember-light.png) | [Screenshot](screenshots/ember-dark.png) |
| Lagoon | [Screenshot](screenshots/lagoon-light.png) | [Screenshot](screenshots/lagoon-dark.png) |
| Lavender | [Screenshot](screenshots/lavender-light.png) | [Screenshot](screenshots/lavender-dark.png) |
| Citrus | [Screenshot](screenshots/citrus-light.png) | [Screenshot](screenshots/citrus-dark.png) |
| Slate | [Screenshot](screenshots/slate-light.png) | [Screenshot](screenshots/slate-dark.png) |
| Rose | [Screenshot](screenshots/rose-light.png) | [Screenshot](screenshots/rose-dark.png) |
| Midnight | [Screenshot](screenshots/midnight-light.png) | [Screenshot](screenshots/midnight-dark.png) |

![Light gallery](screenshots/light-gallery.png)
![Dark gallery](screenshots/dark-gallery.png)

To reproduce, start Vite in `apps/ui` on an unused port, then from the repository root:

```sh
node apps/ui/e2e/title-bar.spec.ts --base http://127.0.0.1:47550 --shots docs/tickets/150/screenshots --chromium /usr/bin/chromium
```

The browser check also verifies actual element ink matches the contrast-tested tokens, plus visible hover/focus states. The unit checks sample 101 points for all twelve presets in each theme, testing ink and muted ink on the gradient, composited wells and hover surfaces, status surfaces, caption-button hover text, and focus/status glyph contrast.

## Design decisions

Default is unchanged and selected for existing organizations. Preview changes no shared state; clicking is the explicit save. The picker shows save progress and failures without moving the layout. This is reversible and changes no permissions or external services. There is no paid action, upsell or new privacy choice. The design contract now permits gradients only for this optional identity surface. No base image release is needed.

## Validation

TypeScript project checks and the production build pass. All changed code passes Biome. Focused backend, storage, stream, Personal and contrast tests pass (63 tests), as do the setting, title bar and live member UI tests. The browser fixture produced 26 preset screenshots and two galleries without page errors.

The full UI run passes 1,723 tests; one unrelated HarnessUsageCard test expects the word Limited and fails identically on fresh origin/main. The full server run was attempted with the matching glibc Node 24.22.1 because the VM's musl Node cannot load the packaged SQLite vector extension. Browser renderer/service/WebMCP and process-cleanup failures are recorded separately from this ticket's passing tests. Repository rules still reject the unchanged direct environment read in `apps/server/src/models/llama-engine.real.test.ts:11`. No tests were removed, skipped or weakened.

Physical macOS/Windows and installed PWA runs were unavailable; the shared web UI and Windows caption controls were exercised in Chromium, and native macOS inset behaviour remains covered by the existing title bar tests.

### Colour refinement

The follow-up palette increases brightness and colour separation in both themes. Each preset has a stronger hue identity and a clearer transition between its endpoints, while preserving the existing foreground and control tokens. The 25 contrast checks, nine focused title bar/picker tests, TypeScript checks and production build pass; all screenshot evidence above is refreshed for this palette.

### Space below coloured title bars

Coloured presets add an extra 8px of frame-coloured space below the title bar, making the rounded panel and sheet edges clearer. Default keeps its existing spacing. Browser checks verify both cases for every preset and theme; 44 title bar, frame and contrast tests pass, along with TypeScript, the production build and changed-file Biome checks.

[Light spacing preview](screenshots/spacing-light.png) · [Dark spacing preview](screenshots/spacing-dark.png)
