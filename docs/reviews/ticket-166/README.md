# Ticket #166: Add a harness from New job

The final harness tile opens the existing installation, authentication, multiple-account and custom-provider UI over the new job page. Successful setup selects the harness and keeps the composer draft and working folder. Actions follow the existing broker capability hints; account additions use the existing account method information.

## Screenshots

Deterministic review fixture using the real New job page and setup components, with fictional accounts and no external authentication calls. Screenshots cover desktop and phone in both themes.

| | New job | Setup choices |
| --- | --- | --- |
| Desktop, light | ![New job](desktop-light-page.png) | ![Setup](desktop-light-setup.png) |
| Desktop, dark | ![New job](desktop-dark-page.png) | ![Setup](desktop-dark-setup.png) |
| Phone, light | ![New job](phone-light-page.png) | ![Setup](phone-light-setup.png) |
| Phone, dark | ![New job](phone-dark-page.png) | ![Setup](phone-dark-setup.png) |

## Validation

- New job, Tools settings and Models settings: 31 tests passed, including installation, sign-in, adding another account, custom-provider saving, draft preservation, selection, permission filtering and keyboard focus after cancellation.
- Playwright: desktop and phone in light and dark passed; keyboard activation, 44px target, setup choices, authentication completion, retained draft and selection, no horizontal overflow and no runtime errors.
- Typecheck, Biome, repository rules and production build passed.
- The complete Vitest run encountered existing environment failures, including sqlite-vec's native library failing to load on Alpine ARM. The database failure also reproduces on unchanged origin/main; complete baseline comparison is recorded in the ticket's completion report.

To reproduce the screenshots, start Vite in apps/ui and run:

```sh
node apps/ui/e2e/new-job-harness.spec.ts --base http://127.0.0.1:7466 --shots docs/reviews/ticket-166 --chromium /usr/bin/chromium
```

No base-image inputs changed.
