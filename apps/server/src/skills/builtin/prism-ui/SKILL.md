---
name: prism-ui
description: TurnPanel's Prism Substrate visual design system for agents building or polishing TurnPanel apps, UI views, dashboards, web pages, and interactive surfaces. Defines the Obsidian (default dark) and Luminous Pearl (light) surface ramps, icon-native semantic spectrum, 1px specular optical craft, typography pairing, Operate vs Persuade guardrails, and visual verification workflow.
triggers: prism ui, prism substrate, ui design, design system, style refresh, dark mode, obsidian, luminous pearl, redesign ui, polish ui, frontend craft, turnpanel style
---

# Prism Substrate: TurnPanel UI Design System

Use this skill whenever you design, build, or refresh a TurnPanel UI surface, custom TurnPanel App SDK app, Generative UI surface (`ui_show`), dashboard, landing page, or interactive prototype. It encodes the single unified visual craft shared across TurnPanel's web app (`apps/ui`), Generative UI (`apps/ui/src/surfaces`), `@turnpanel/app-sdk/react`, `apps/server/src/apps/base-stylesheet.ts`, and `@turnpanel/tokens`.

## 1. Visual Thesis

**Icon-native obsidian depth in dark (default), Luminous Pearl in light.**

TurnPanel's color and light language pairs cool blue-gray obsidian surfaces in dark mode with a crisp porcelain **Luminous Pearl** light mode, accented by its iridescent mark hues: **Aurora Cyan**, **Sky Prism**, **Periwinkle Violet**, and **Warm Champagne-Peach**.

- **Default to Obsidian Dark** unless the surface explicitly follows a user's `light` or `system` theme preference.
- **Scale expression to the mode:**
  - **Operate mode** (app views, transcripts, tables, settings, internal tools): precision and restraint come first. Gradients and aurora light stay strictly on chrome edges, `1px` specular highlights, and the single primary action. Dense work surfaces remain calm and ultra-readable (`>= 7:1` primary text, `>= 4.5:1` metadata).
  - **Persuade mode** (landing pages, onboarding welcomes, hero empty states): fuller atmospheric expression with subtle obsidian aurora light fields, `Instrument Serif` italic emphasis words wearing the prism text gradient, and interactive product visuals.

## 2. Surface Depth Ramp

Dark mode uses OLED-tuned dark blue-grays over pure black: true pixel-off `#000000` on outer chrome, `#0b0d12` on sidebars, `#12151c` on the scrolling work sheet and sidebar cards (preventing OLED black smear and giving clear pane separation), and `#1b1f29` on elevated wells, with anti-halation cool inks:

| Role | Token (`apps/ui` / `@turnpanel/tokens`) | Obsidian Dark (Default) | Luminous Pearl (Light) | Use |
|---|---|---|---|---|
| Chrome / Rail | `--color-rail` / `--tp-color-rail` | `#000000` | `#e9eef8` | Title bar, outer space rail, true OLED black backdrop |
| Frame / Panel | `--color-frame` / `--tp-color-frame` | `#0b0d12` | `#f2f5fc` | Space sidebar panel, behind the floating sheet |
| Work Sheet | `--color-sheet` / `--tp-color-sheet` | `#12151c` | `#ffffff` | Primary floating work canvas, dialogs, menus |
| Elevated Well | `--color-well` / `--tp-color-well` | `#1b1f29` | `#f5f7fd` | Cards on sheet, inputs, code blocks, pills |
| Hover Wash | `--color-wash` / `--tp-color-wash` | `rgba(255, 255, 255, 0.07)` | `rgba(18, 30, 74, 0.045)` | Hover ground on any interactive row or button |
| Optical Hairline | `--color-line` / `--tp-color-line` | `rgba(255, 255, 255, 0.12)` | `rgba(20, 34, 80, 0.095)` | `1px` crisp neutral borders, card edges, meter tracks |

### Ink Ramp (WCAG AA/AAA verified on `sheet` and `well`)

| Role | Token | Obsidian Dark | Luminous Pearl |
|---|---|---|---|
| Primary | `--color-ink` / `--tp-color-ink` | `#eef1f7` | `#0f152b` |
| Secondary | `--color-ink-muted` / `--tp-color-ink-muted` | `#b0b7c6` | `#46506e` |
| Meta / Labels | `--color-ink-subtle` / `--tp-color-ink-subtle` | `#8f97a9` | `#5c6687` |

## 3. Icon-Native Semantic Spectrum

Each hue owns **one clear operational job**; do not reassign hues or scatter rainbow accents:

| Hue | Token | Obsidian Dark | Luminous Pearl | Operational Job |
|---|---|---|---|---|
| **Aurora Cyan** | `--color-accent` / `-accent-deep` | `#4be8d2` / `#72f7e4` | `#0b9e8a` / `#087a6b` | Running work, healthy status, synced skills, `TurnPanel.` mark dot |
| **Sky Prism** | `--color-sky` / `--color-primary-ink` | `#58c4ff` / `#8cd6ff` | `#1e74d9` / `#165db3` | Active space halo, focus rings, selected rows, Cloud & info |
| **Periwinkle** | `--color-indigo` | `#8b7cff` (ink `#b7acff`) | `#6246ea` (ink `#4e34cc`) | Reasoning, helper sub-agents, skills, tool execution traces |
| **Champagne-Peach** | `--color-warning` / `-warning-ink` | `#ffc48c` / `#ffd5ad` | `#d96b27` / `#a84a10` | **Needs a person**: approvals, questions, waiting actions |
| **Coral Rose** | `--color-error` / `-error-ink` | `#ff7b89` / `#ffa4ae` | `#d93e52` / `#b3263a` | Errors and destructive actions only |

- Use `10–14%` translucent washes (`color-mix(in oklab, var(--tp-color-accent) 13%, transparent)`) with a `25–34%` matching border for badges, chips, and approval surfaces.
- Always use `-ink` / `-deep` variants whenever colour carries text on `sheet` or `well`.

## 4. Optical Craft & Signature Details

These details separate Prism Substrate from generic dark-mode UIs:

1. **Refractive `1px` specular top sheen (`--tp-prism-line`):**
   - Crown the main floating Sheet, featured cards, approval panels, and floating overlays (`⌘K` palette) with a whisper-thin `1px` top specular edge (subtle neutral white sheen in Obsidian Dark, soft prism highlight in Luminous Pearl) over a `1px` `var(--tp-color-line)` border.
2. **One prismatic primary CTA per view (`--tp-prism-btn`):**
   - Obsidian Dark: `linear-gradient(118deg, #6af4df 0%, #6ccbff 52%, #c4b4ff 100%)` with crisp `#000000` dark ink (`600` weight).
   - Luminous Pearl: `linear-gradient(120deg, #10162e 0%, #1f2a56 54%, #312566 100%)` with crisp `#f7f9ff` light ink.
   - Reserve it strictly for the screen's single primary action (`New job`, `Approve & run`, `Save`, `Create`). Every other button is calm neutral (`well`), `tonal`, or `ghost`.
3. **TurnPanel brand lockup:**
   - Rounded TurnPanel mark paired with `Bricolage Grotesque 600` (`-0.02em`) `TurnPanel.` where the trailing `.` wears Aurora Cyan (`#4be8d2` dark / `#0b9e8a` light).
4. **Approval & Attention Cards:**
   - Warm Champagne-Peach stands out unmistakably against blue-gray obsidian or pearl without harsh red alarm noise. Use a full translucent border (`color-mix(..., var(--color-warning) 34%, var(--color-line))`) + subtle top specular highlight; **never** a thick one-sided vertical bar down the left edge of a rounded card.
5. **Clean, cool dark chrome:**
   - Keep Obsidian dark chrome (`rail`, `frame`, `sheet`, `well`) low-chroma blue-grays over pure black with crisp contrast and zero blue ambient fog behind chrome, transcripts, or tables.
6. **Focus-lit inputs & composer:**
   - At rest, keep hairlines neutral (`var(--tp-color-line)`). On focus, shift the `1px` hairline to active splash/sky (`48%`) with a soft `4px` halo (`14%` splash). Never remove `:focus-visible` outlines.

## 5. Typography Pairing (Self-Hosted & Offline Safe)

- **Display & Headings:** `Bricolage Grotesque` (weights `500`, `600`, tight tracking `-0.02em` to `-0.03em`).
- **Body & UI:** `Instrument Sans` (weights `400`, `500`, `600`; readable `13px–15px`; prose capped near `65–72ch`).
- **Data, Telemetry & Code:** `IBM Plex Mono` (`400`, `500`, `font-variant-numeric: tabular-nums`), for counts, durations, paths, shortcuts (`⌘K`), and code only (never decorative uppercase labels inside Operate screens).
- **Editorial Accent (Welcome / Marketing Heroes only):** `Instrument Serif` italic (`400`) on one accented word with `--tp-prism-text` gradient clip. Never use serif italic inside dense operational transcripts or forms.
- **No text below `12px`.** Never use Inter, Roboto, Arial, or unstyled `system-ui` as the primary face.

## 6. Anti-Patterns to Refuse

- Blue-tinted dark surfaces (`#0b0f1e`, `#101529`, `#151c34`), low-contrast muddy grays that fail 4.5:1 text contrast, or generic stock blue (`#3b82f6`, `#6366f1`) primary buttons.
- Multiple competing prismatic gradient buttons on the same screen.
- One-sided colored bars down the left side of rounded cards.
- Eyebrow/kicker micro-labels stacked above ordinary app page titles.
- **Emoji confetti or emoji-only controls without labels** (purposeful single emojis are welcome as object, tile, or category anchors beside words; keep chrome actions on crisp outline SVG icons from `@turnpanel/app-sdk/react` `Icon` or Heroicons).
- Hard-coded colors in TurnPanel apps instead of `var(--tp-color-*)` and `var(--tp-prism-*)` tokens.

## 6b. Shared Component Grammar (Generative UI & App SDK)

TurnPanel uses the same Prism Substrate components across agent-emitted Generative UI (`ui_show`) and interactive App SDK apps (`@turnpanel/app-sdk/react`), so every surface and app feels like one product:

| Pattern | Generative UI (`ui_show`) | App SDK (`@turnpanel/app-sdk/react`) |
|---|---|---|
| Bento / Sheet container | Root `layout: "tiled" \| "single"` + `pane` (`span: 3..12`) | `<SurfacePane>` + `<Pane span={3..12}>` |
| KPI + sparkline | `metric` (`sparkline`, `change`, `tone`, `icon`) | `<MetricCard />` |
| Interactive SVG charts (13 variants) | `chart` (`bar`, `bar-grouped`, `bar-stacked`, `area`, `line`, `pie`, `donut`, `scatter`, `radar`, `heatmap`, `funnel`, `gauge`, `range`) | `<Chart variant="..." />` |
| Searchable / sortable table | `table` (`filterKey`, `detailKey`, `exportable`) | `<DataTable />` |
| Side-by-side comparison | `compare` (`recommended`, `specs`, `action`) | `<CompareMatrix />` |
| Kanban + Checklist board | `board` (`defaultView`, `items`) | `<KanbanBoard />` |
| Date & slot scheduler | `calendar` (`year`, `month`, `slots`) | `<CalendarPicker />` |
| What-if calculator | `simulator` (`controls`, `outputs`) | `<Simulator />` |
| Multi-day weather | `weather` (`location`, `days`) | `<WeatherCard />` |
| Quick vote / poll | `poll` (`question`, `options`) | `<PollCard />` |
| Patch / code viewer | `diff` (`tabs`) | `<DiffViewer />` |
| Interactive map | `map` (OpenFreeMap vector + offline grid) | `<MapView />` (offline CSP-safe Prism coordinate map) |
| Compact sidebar meters | `progress`, `metric` | `WidgetFrame`, `WidgetBar`, `WidgetRing`, `WidgetStat`, `WidgetBadge`, `WidgetSparkline`, `WidgetAge` |

## 7. Verification Loop (Required Before Finishing)

Whenever you build or update UI:
1. Render the real UI (via `apps.test` with `theme: "both"` for TurnPanel apps, or headless browser screenshots at desktop `1440×900` and mobile `390×844` in both **Obsidian Dark** and **Luminous Pearl Light**).
2. Open and visually inspect every screenshot before reporting done: check contrast (`>= 4.5:1`), alignment, overflow, icon crispness, truncation, and whether Obsidian and Pearl both look intentional and cohesive.
3. For a program that opens in the member's Desktop, also check it at `791×762`, `489×471` and `302×291`. Desktop tiles windows at the golden ratio, so a third window is rarely wider than 489 pixels.
4. Fix every visual flaw in a focused polish pass and verify once more.
