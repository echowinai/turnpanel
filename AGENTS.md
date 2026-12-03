# Repository guidance

- Read the relevant file in `docs/specs/` before changing a part it covers. A spec is the contract; if the code needs to differ, change the spec in the same change and say why.
- One owner per concern: one API contract (`packages/api`), one storage layer, one tool registry, one broker that decides access, one job event model. Don't add a second.
- Port features from v1 by behaviour, with behavioural tests. Don't copy compatibility code, migrations or old names; the only code that knows v1's formats is the first-start importer (`docs/specs/v1-migration.md`).
- Every outside call (telemetry, model providers, update checks) goes through the config module and can be turned off. Calls to TurnPanel's own services (the account, hosted models, its web search, the tunnel, the marketplace) live only in the separate add-on (`docs/specs/addon.md`); no TurnPanel host name appears in this repository.
- Everything works on Apple-silicon macOS and Linux to the extent each platform allows (`docs/specs/README.md`, "Platforms").
- Fixtures and examples use fictional people, emails, paths and addresses only.
- Visual work follows TurnPanel's `design.md` (to be ported from v1) and `docs/specs/screens.md`.
- Don't use em dashes in prose, comments or UI copy.

- For Development board `base_image_release` reports, use `scripts/base-image-release.mjs flag` with the changed paths. `config/base-image.json` is the shared input policy for both ticket flags and release detection; do not maintain a second path list.
