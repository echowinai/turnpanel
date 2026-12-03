# Ticket #128: graphical, compact right sidebar widgets

The four built-in widgets now read like a dashboard. Usage puts each harness on one row (logo and name, the account's email or, with several accounts, the name of the one in use, state words, a burn flame, "+2" other accounts) over thin bars with an icon per window kind. Computer stats and the space VM are a row of rings. Loaded models are one line each. Secondary details (exact resets, emails, sizes, GPU name, fetch times, node and quantisation, other accounts) moved into tooltips and into details that the chevron in each title row expands in place. Every graphic has a screen-reader label that carries the same text as its tooltip, for example a bar labelled "Claude Code 5 hours usage 62%, resets Nov 5, 7:04 AM".

The building blocks are in the App SDK (`WidgetFrame` with `details`, `WidgetBar`, `WidgetRing`/`WidgetRings`, `WidgetStat`, `WidgetIcon`, `WidgetBadge`, `WidgetRow`, `WidgetAvatar`, `WidgetSparkline`, `WidgetAge`, `widgetTone`). They are styled by the same `tp-w*` classes in the host stylesheet and in the base stylesheet apps get, and are documented in `packages/app-sdk/README.md`, `docs/specs/apps.md` and the build-apps skill.

## Before and after

These screenshots use the real components, styles and bundled fonts in Chromium with fictional accounts and readings. Desktop is the 256px column with a mouse. Mobile is a 390px phone page with touch (coarse pointer, 44px targets). Before is `origin/main` at 1c7704c0. Expanded means every details chevron is open after. Before, the only disclosure was "+2 accounts".

| | Before light | After light | Before dark | After dark |
|---|---|---|---|---|
| Desktop, collapsed | ![](before-collapsed-light-desktop.png) | ![](after-collapsed-light-desktop.png) | ![](before-collapsed-dark-desktop.png) | ![](after-collapsed-dark-desktop.png) |
| Desktop, expanded | ![](before-expanded-light-desktop.png) | ![](after-expanded-light-desktop.png) | ![](before-expanded-dark-desktop.png) | ![](after-expanded-dark-desktop.png) |
| Mobile, collapsed | ![](before-collapsed-light-mobile.png) | ![](after-collapsed-light-mobile.png) | ![](before-collapsed-dark-mobile.png) | ![](after-collapsed-dark-mobile.png) |
| Mobile, expanded | ![](before-expanded-light-mobile.png) | ![](after-expanded-light-mobile.png) | ![](before-expanded-dark-mobile.png) | ![](after-expanded-dark-mobile.png) |

## Height and visible words

Measured in the same pages: the widget's rendered height in CSS pixels, and the visible words (rendered text only, so tooltips and screen-reader labels are not counted).

| Widget | Desktop collapsed | Mobile collapsed | Desktop expanded |
|---|---|---|---|
| Usage (2 harnesses, 3 Claude accounts) | 668px, 67 words → 176px, 15 words | 684px → 208px | 1012px, 110 words → 518px, 99 words |
| Computer stats | 473px, 33 words → 104px, 12 words | 473px → 116px | 473px, 33 words → 221px, 43 words |
| Current space VM | 239px, 17 words → 104px, 9 words | 239px → 116px | 239px, 17 words → 179px, 23 words |
| Loaded models (3) | 185px, 27 words → 132px, 10 words | 194px → 164px | 185px, 27 words → 258px, 35 words |

Before, the small widgets had no expanded view; their expanded column repeats their only view. After, opening their details adds lines on request. The collapsed view stays above the details.

## Where the information went

| Before | After |
|---|---|
| Harness name | Logo and name on the row |
| Account email beside the name | The email on the row, truncating, with the whole address on hover |
| Active badge and the name of the account in use | The name on the row after an accent dot, `aria-current`; the Active badge and email in the details |
| "5 hours … 62% used" and a bar per window | An icon per kind (bolt, calendar, chart, plus a word such as "Opus" where needed), bar and percent; the label carries all of it |
| "Resets Nov 5, 7:04 AM" lines | In each bar's label and tooltip; a line per window in the details |
| "At this rate, limit in ~7 min" | Flame and "~7m" on the row, with the window's bar in amber; the sentence and the rate are in its label and in the details |
| "Updated 2 min ago" per harness and account | One clock and "2m" in the title row (the oldest reading, with the exact time on hover; a warning sign once out of date); per-harness and per-account lines in the details |
| Notes, "Checking again after", "Couldn't refresh. Retry", "Sign in again" | **Paused**, **Retry**, **Sign in** and **No data** badges with a glyph, and the note on hover; the full sentences in the details |
| Other accounts: name, Active, Out of usage until, Bills extra usage, Signed out | One row each (avatar, name, banknote icon, **Limited**, **Paused** or **Sign in**), bars, and a line with age, "Out of usage until" and the note |
| GPU speedometer, labelled bars with byte and spec lines | Rings with the percent inside and a short word below; sizes, cores, GHz, GPU name and temperature in labels, tooltips and details, plus a CPU trend line |
| VM status line and bars | Status dot and word in the title row, rings, sizes in the details |
| Model name over "Loaded · studio · 5.40 GB · Q4_K_M" | One row: state dot (Loaded or Loading as its label), name, size or load percent; the full line on hover and in the details |

A first pass showed only an avatar for the account and the logo for the harness, which said too little. The row now names both again, at the same height.

Computer stats and the space VM card were later put back as they were before, with their gauge, labelled bars and size lines; the rings are still available to apps as `WidgetRing`. Grok's "Weekly credits" window shows only the calendar now, without a cut-off "cre…" word.

## Validation

See the commit and the board note for test runs.
