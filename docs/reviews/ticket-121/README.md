# Ticket #121: right sidebar widgets

Usage refresh already wrote its response to the query cache, but did not protect that response from an older in-flight read. Confirmed widget data now cancels that read before updating the cache. The expanded accounts list previously rendered the entire server list, including the active account already shown above it. It now excludes active accounts and counts only the others, in one render, for every harness.

SDK tool queries previously had no pushed invalidation topics. Usage is now exposed to apps through the existing registry and broker, with an explicit manifest grant. The existing viewer-filtered account stream forwards only empty invalidation signals to permitted app frames. SDK usage queries follow those signals automatically; other queries can specify topics. `useAction(action, [query])` re-queries affected loads after success while keeping last good data and exposing progress and error state. No remount or new polling channel is involved.

The SDK owns `WidgetFrame`, used by all four built-in widgets and available to custom apps. Its compact title row, spacing and flat surfaces use Daylight tokens. Usage bars use theme colours, numbers are mono and tabular, names truncate with full titles, and account status uses a word and a dot. Model ejection now shows inline errors and Retry, with a quiet action spinner respecting reduced motion.

## Built-in action audit

| Widget | Action | Result |
|---|---|---|
| Usage | Refresh and Retry | Fixed: confirmed data wins over older reads; the last snapshot stays on errors; the control shows progress. |
| Usage | Other accounts disclosure | Fixed: only inactive accounts, correct count; expansion and focus survive pushed rotation. |
| Usage | Sign in again | Navigation, not a mutation. The existing account stream refreshes numbers after sign-in. |
| Computer stats | Toggle GPU name | Not affected: synchronous local state; remains in place. |
| Current space VM | None | Not affected: existing runtime subscription supplies metrics and status. |
| Loaded models | Eject | Existing targeted invalidation retained; inline error, Retry and pending control added. |
| Widgets page | Edit, reorder, remove, restore | Not affected: synchronous persisted preferences; stable widget ids retained. |

## Visual evidence

Real components and bundled fonts/styles in Chromium at a narrow 256 CSS pixel sidebar width, with fictional accounts. Before uses the base revision's component. Both variants use the same data. Screenshots cover collapsed, expanded, failed refresh with last good numbers, and an out-of-date snapshot. No sign-in or policy consent is involved.

| State | Before light | After light | Before dark | After dark |
|---|---|---|---|---|
| Collapsed | ![](before-collapsed-light.png) | ![](after-collapsed-light.png) | ![](before-collapsed-dark.png) | ![](after-collapsed-dark.png) |
| Expanded | ![](before-expanded-light.png) | ![](after-expanded-light.png) | ![](before-expanded-dark.png) | ![](after-expanded-dark.png) |
| Error | ![](before-error-light.png) | ![](after-error-light.png) | ![](before-error-dark.png) | ![](after-error-dark.png) |
| Out of date | ![](before-out-of-date-light.png) | ![](after-out-of-date-light.png) | ![](before-out-of-date-dark.png) | ![](after-out-of-date-dark.png) |

## Design review

Defaults and widget ordering stay under the person's control. Actions show progress in place and preserve last good values on retry. Names and account data remain subject to the same viewer and broker permissions; events contain no account data. This change adds no commitment, paid option, destructive flow or consent choice.

## Validation

Type checking and the production build pass. All 1,576 tests in the full UI run passed, followed by focused rechecks after the final UI edits. The SDK, app bridge and usage server tests pass (110 tests). Coverage includes an action response racing an older cache read, post-action SDK re-query, pushed usage and account changes, stable focus and expanded state during rotation, no duplicate account, a single-account disclosure, permission-filtered SDK event forwarding, and inline eject failure and retry.

The compatible full server/package run passed 3,008 tests, with 23 failures in the existing real Chromium renderer/browser suites and the host-launcher process cleanup test. The VM's default musl Node cannot load the packaged SQLite extension, so server checks used a compatible Node runtime and native bundler binding. The full lint command passes Biome with two existing warnings, then reports the existing forbidden `process.env` read in `apps/server/src/models/llama-engine.real.test.ts:11`; the same repository-rule failure is reproduced on the base revision. No tests are removed or disabled.

After rebasing onto current `main`, type checking and the production build pass again. The full UI run passes 1,592 tests, followed by a passing 20-test usage recheck that also covers the final refresh/timestamp regression. The full server/package run passes 3,036 tests with 22 failures and two pipe errors, all reproduced by running the affected suites on the clean base revision. An additional browser cache-clear failure in the first broad run passed in isolation on both the base and the candidate. The repository lint-rule failure is unchanged on the clean base. This change touches no base-image content.
