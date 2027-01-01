# Design language

> Read this before making any visual or UI decision. Fonts, colours, spacing, radius, motion and component rules are defined here. If code disagrees with this document, the code is wrong; if the document needs to change, change it in the same pull request and say why.

This is the visual contract for the web UI (`apps/ui`) and for anything the desktop shell, apps and surfaces draw. What each screen contains is in [specs/screens.md](specs/screens.md); the words for things ("space", "job", "harness", "node") are in [specs/README.md](specs/README.md) and are used the same way in UI copy.

## Product context

- **What it is:** TurnPanel is an organization where people and AI harnesses work together in spaces. A person opens a space, starts a job with a harness, answers its approvals and questions, and keeps the space's files, memory, skills, apps and automations beside it.
- **Who it is for:** teams and individuals who want serious AI capability with their data on their own machines by default. Anything that leaves the machine is a deliberate, visible choice.
- **Where it runs:** the same UI is served by every node to browsers (desktop, tablet, phone) and is wrapped by the desktop shell. It works with no outside service reachable (air-gapped mode), so every font, icon and asset is bundled.
- **The memorable thing:** "This much capability, running on my machine." The UI feels like a bright, precise instrument: calm at rest, clearly alive when something is happening.

## Design thesis

**Prism Substrate: Obsidian by default, Luminous Pearl in light.** TurnPanel's visual language pairs cool blue-gray Obsidian depth in dark mode with crisp Luminous Pearl in light mode, accented by its iridescent mark hues: Aurora Cyan, Sky Prism, Periwinkle Violet, and Warm Champagne-Peach. Clean readability always wins in Operate mode; optical craft lives in precise details rather than clutter.

- **Decoration level:** restrained and optical. Surfaces separate cleanly through cool blue-gray tone steps in dark mode (`rail` -> `frame` -> `sheet` -> `well`) backed by crisp `1px` neutral hairlines (`line`) and a whisper-thin `1px` specular highlight along the top edge of the main sheet, approval cards, and floating overlays. Transcripts, code diffs, and dense tables stay calm, high-contrast, and clean.
- **Primary action:** one signature prismatic gradient button per view (`New job`, `Approve & run`, primary submits) with dark ink on Obsidian and midnight-indigo prism on Luminous Pearl. Secondary controls stay quiet neutral well surfaces.
- **The one-sentence test:** if a screen needs loud gradients or heavy borders to be understood, its hierarchy is wrong. Fix the spacing or the tone first.

## Principles

These outrank any single component rule below.

1. **Functional units, not components.** Think "the unit that lets a person decide which model a job uses", not "a card and a list". Every element earns its place by doing a job the person can name; anything removable without the screen losing meaning is removed.
2. **Readability first.** Colour, shape and motion exist to make things more legible. Text contrast is at least 4.5:1 (3:1 at display sizes and for UI glyphs), no text under 12px, measures capped near 72ch. If a hue or animation costs legibility, it loses.
3. **Show, don't write.** Prefer structure, icons, figures and live state to prose. A screen explains itself in one sentence; a control earns a label, not a paragraph; anything longer moves to a tooltip or the docs. UI copy is plain words, sentence case, and says what happened and what to do next.
4. **Motion is information.** A thing animates because its state changed, because it arrived, or because work is happening. Nothing loops for atmosphere.
5. **Use the canvas you are given.** Layouts scale to the window: evidence beside decision on wide screens, one column on narrow, with readable measures and no stretched prose.
6. **Stable geometry above all.** A box is settled before its data arrives, and no state change may move what the person is looking at:
   - *Skeleton parity:* a loading state is the loaded state's exact structure with bones in the value slots, never a different-height placeholder.
   - *Reserved lines:* status, error and footnote rows that appear conditionally are always rendered at fixed height, empty when unused (the sign-in form's error line is one).
   - *Stacked swaps:* panels that alternate crossfade in one grid cell so the region keeps the tallest panel's height.
   - *Values over boxes:* async data changes glyphs, dimming or fill, never the container.
   - Also: no contrast failures, no missing focus states, no spinners where progress is knowable, no text truncating its only meaning.
7. **Honest states.** A node that is offline, a feature the platform cannot offer, a step only someone else can take: say so in one plain sentence, with what the person can do about it ("Ask Ada to add you to a space."). A part that is not built is left out of the product, never shown as a placeholder: no "Coming in this build" (`scripts/check-repo.mjs` refuses it). Never fake progress, never hide a limit.
8. **Make the UI modern.** Every screen should look like it was designed this year, held against the best current tools, not against the last version of itself. In practice:
   - *Content first, chrome recedes:* the work (a transcript, a browser, an app, a file) gets the space, edge to edge where it can; headers, toolbars and frames shrink to what is needed or fold into the content's own surface.
   - *Controls appear where and when they are used:* quiet icon buttons with tooltips over labelled boxes; secondary actions reveal on hover or focus (always shown on touch) instead of standing in a row.
   - *Act in place:* decide, approve, rename or edit where the thing is (in the chat, on the row) rather than sending the person to another page.
   - *Fewer, larger, clearer:* fewer lines of chrome, generous whitespace, one strong name per view with the supporting facts in quieter type beside it.
   - *Soft and precise:* ranked rounded corners, tone instead of borders, tabular figures for numbers, spring motion that settles; no bevels, heavy outlines, boxed panels, dense grids of form fields or dialog-on-dialog.
   - When in doubt, remove a line, a border or a label and see whether the screen still reads.

## UX psychology: help people succeed, never pressure them

Apply this framework when building or changing any flow. The goal is successful work with less effort and more control, not conversion or retention at any cost. These are hypotheses to check in context, not laws.

1. **Smart defaults.** Preselect sensible, reversible choices from the actual machine and the person's existing preferences, show what was chosen and make it easy to change. A default is a recommendation, never permission: nothing silently enables paid work, online processing, broader access or destructive actions.
2. **Real progress toward a useful outcome.** Name the finish line, show finished milestones and the next action. Downloads show measured progress; jobs with unknown totals show stages or status, not invented percentages. Never fabricate a head start or hide required steps.
3. **Value before commitment.** Offer a working result before asking for an account, an integration or an upgrade. Ask where the capability needs it and say why. Refusing stays easy; real gates (consent, credentials, permissions, payment) stay real.
4. **Ownership.** Let people shape what belongs to them: a space's name, icon and colour, rail order, drafts. Say whether something is saved. Ownership means control and portability, never sunk-cost pressure or lock-in.
5. **Protect real work without fear.** Before a restart, a stop, an overwrite or a move, state what is affected (how many jobs are running and what will happen to them) and offer a safe alternative. No manufactured urgency, scarcity or countdowns. Decline labels are neutral: "Not now", "Cancel".
6. **Honest comparison.** Put capability, fit, speed, privacy and price beside the decision they inform, in like-for-like units, with recurring costs disclosed and measured values told apart from estimates. Paid options sit beside the free ones with their plan stated.

### The review gate

Before implementation and again in review, answer each applicable question in the change description. Mark non-applicable items with a reason; do not add a progress bar, personalisation or upsell to tick a box.

- **Defaults:** what can be safely preselected, and can the person see and change it?
- **Progress:** what real outcome and milestones are visible, and what survives a retry?
- **Value first:** what useful result precedes the next commitment, and why is the ask needed?
- **Ownership:** what can the person shape, keep and control?
- **Protection:** what could actually be lost, and is the warning factual with a safe exit?
- **Context:** are trade-offs and costs comparable, complete and sourced?
- **Trust:** can the person decline, go back and cancel, and understand privacy and cost, without pressure?

A purely visual change applies this review to existing behaviour but does not authorise changing it; propose behaviour changes separately. [specs/screens.md](specs/screens.md) §9 holds the answers for the v2 screens.

## Typography

| Role | Font | Why |
|---|---|---|
| Display and headings | **Bricolage Grotesque** | A characterful grotesque, warm and distinctive at display sizes. Weights 500 and 600 only. |
| Body and UI | **Instrument Sans** | Open and highly legible at 13 to 15px; the readability workhorse. Weights 400, 500, 600. |
| Data, ids, code | **IBM Plex Mono** | A clean mono for readouts, ids, timestamps, keyboard keys and code. Weights 400, 500. |

- **Loading:** all three are bundled as `woff2` through `@fontsource/*` and imported in `apps/ui/src/main.tsx`, so the UI looks right offline. All three are SIL OFL 1.1, which allows bundling in the shipped app.
- **Never use** Inter, Roboto, Arial or `system-ui` as a primary face. No font under 12px anywhere. One approved exception: the two initials on a person's avatar at 20px or smaller may be 9px, because they read as a glyph and the name is always in the accessible label.

### Scale (1.25 ratio, 16px root)

| Token | Size | Use |
|---|---|---|
| `text-display` | 2.44rem (39px) | Start and about screens |
| `text-h1` | 1.95rem (31px) | Hero headings only (setup, sign-in hero) |
| `text-h2` | 1.56rem (25px) | Page titles |
| `text-h3` | 1.25rem (20px) | Section headings inside a page, a space's name in its header |
| `text-body` | 0.94rem (15px) | Primary content, transcript text |
| `text-ui` | 0.81rem (13px) | Buttons, labels, rows |
| `text-micro` | 0.75rem (12px) | Timestamps, counts, badges, meta |

Each token carries its line height: 1.25 for headings, 1.6 for body, 1.4 for UI. A transcript column is 72ch to 860px wide.

**Labels are sentence case.** Section and group labels are `text-micro` or `text-ui` in the body face, weight 600, `ink-subtle` ("Recent", "People"), never uppercase tracked mono. Mono is for what is genuinely a readout: numbers, units, code, ids, keys.

## Colour

Every theme-dependent token is one `light-dark(pearl, obsidian)` pair in `apps/ui/src/index.css` and `packages/tokens/src/index.ts`, so **Luminous Pearl (light)** and **Obsidian (dark)** sit side by side and cannot drift. New sessions default to **Obsidian (dark)**; `<html data-theme="light|dark">` pins an explicit choice, and choosing **System** in Appearance follows the OS. Tints use `color-mix(in oklab, ...)`.

### Surfaces: obsidian depth & luminous pearl

| Token | Luminous Pearl (Light) | Obsidian (Dark, Default) | Use |
|---|---|---|---|
| `sheet` | `#ffffff` | `#12151c` | The work: page bodies, transcript, floating overlays; crowned with a `1px` specular top line (OLED-friendly charcoal with clear separation from the frame and zero black smear when scrolling) |
| `frame` | `#f2f5fc` | `#0b0d12` | Behind the sheet: the space panel, right sidebar and recessed code blocks |
| `rail` | `#e9eef8` | `#000000` | The chrome: title bar and rail of spaces, true OLED black |
| `well` | `#f5f7fd` | `#1b1f29` | Inputs, chips, code, cards and table grounds on the sheet |
| `wash` | `rgba(18, 30, 74, 0.045)` | `rgba(255, 255, 255, 0.07)` | Hover on any surface; the only hover fill |
| `line` | `rgba(20, 34, 80, 0.095)` | `rgba(255, 255, 255, 0.12)` | Crisp optical `1px` hairlines, card edges, floating layer borders, meter tracks |
| `scrim` | `rgba(15, 21, 43, 0.30)` | `rgba(0, 0, 0, 0.78)` | Behind a dialog or drawer |

| Ink token | Luminous Pearl (Light) | Obsidian (Dark) | Use |
|---|---|---|---|
| `ink` | `#0f152b` | `#eef1f7` | Primary text; deep midnight-ink in light, soft off-white in dark to reduce OLED halation |
| `ink-muted` | `#46506e` | `#b0b7c6` | Secondary text |
| `ink-subtle` | `#5c6687` | `#8f97a9` | Meta, labels, placeholders; at least 4.5:1 on both sheet and well |
| `title-ink` | `#0f152b` | `#eef1f7` | The `TurnPanel.` wordmark (with Aurora Cyan `.`) and titles in the title bar |
| `rail-active` | `#165db3` | `#8cd6ff` | Ink for a selected item when the splash is the default |

### Spectrum (icon-native; each hue owns one job)

| Token | Light (Pearl) | Dark (Obsidian) | Job |
|---|---|---|---|
| `accent` (Aurora Cyan) | `#0b9e8a` | `#4be8d2` | Live running work, healthy status, synced skills, `TurnPanel.` mark dot |
| `sky` (Sky Prism) | `#1e74d9` | `#58c4ff` | Active space halo, focus rings, default splash, cloud & ambient info |
| `indigo` (Periwinkle) | `#6246ea` | `#8b7cff` | Reasoning, helper sub-agents, skills, tool traces |
| `warning` (Champagne-Peach) | `#d96b27` | `#ffc48c` | Approvals, questions, anything waiting on a person |
| `error` (Coral Rose) | `#d93e52` | `#ff7b89` | Errors and destructive actions only |
| `nova` (Rose) | `#c94c78` | `#ff7b9c` | Rare emphasis only |
| `highlight` (Gold) | `#b88214` | `#ffd27a` | Document identity and active retrieval |

**Rules of use**

- Colour is functional first. A screen at rest is obsidian (or pearl), hairline and ink; colour appears where something is live, active, or needs a person.
- **Splashes, not floods.** Full-strength colour lives on small areas: a status dot, an icon, one prismatic primary button, a meter. Surfaces take 10–14% translucent tints.
- **Prismatic primary, quiet glass everywhere else.** Only the single recommended primary action (`--prism-btn`) carries the prismatic gradient; secondary and neutral actions stay calm tinted glass/well buttons.
- **Signal hierarchy.** A state that needs a person (Champagne-Peach) is the warmest and loudest thing on the cool obsidian/pearl canvas; autonomous running work (Aurora Cyan) breathes quietly. Under reduced motion ambient dots hold the bright end of their swing.

## Spacing

- **Base unit:** 4px. **Density:** comfortable; an organization for long sessions.
- **The five steps that do the work:** `8` between related things (icon and label, chip and chip), `12` inside a control or row, `16` inside a compact card or panel, `24` card padding and between groups, `48` between page sections. `4`, `32` and `64` exist for rare cases; `2`, `6`, `10` and `14` do not exist as spacing.
- **One idea per row.** A row carries a title, at most one line of detail and one trailing control or status. Secondary actions appear on hover and stay visible under `hover: none`.
- Rows are 36 to 40px on pointer devices and at least 44px under `pointer: coarse` (the `coarse:` variant in `index.css`).

## Layout

- **Structure:** a title bar (40px), the rail of spaces (72px), the space panel (240px), and one rounded sheet. Pages outside a space (organization pages, setup, sign-in) use the sheet or a centred sheet on the frame, with no panel.
- **No header bands.** Columns do not open with a band closed by a hairline; titles and controls sit in open space on the frame, aligned to the sheet's top edge.
- **Responsive shell** (one owner per breakpoint, never ad hoc):
  - Layout uses CSS viewport width, never a user agent, touch capability or PWA installation status. Below **768px** the rail and panel are one drawer. From **768px** the rail docks; through **960px** its panel floats when opened. Above that the panel docks. Below **1024px** the right sidebar is a drawer; from **1024px** both sidebars dock, respecting remembered collapse choices.
  - CSS `md` (48rem) and `lg` (64rem) agree with the frame's media queries. **640px** remains the phone composer/dialog breakpoint. Touch targets stay at least 44px and fields at least 16px even in the docked layout; actions stay available without hover.
  - Viewport, orientation and supported fold/segment changes switch live without remounting the sheet or composer. Drawer intent and sidebar page selection survive folding. Safe areas remain clear. A reported vertical hinge separates navigation from work, with a narrow phone shell confined to the first segment; a horizontal hinge limits the app to the upper segment.
- **Member desktop.** One desktop, no workspace number or switcher. Windows tile at the golden ratio (about 61.8 to 38.2) along the longer side of the tile they split, edge to edge with 1px borders. No tile is narrower than 300px or shorter than 200px. Windows that no longer fit share a tile as tabs, each with its name and close mark. The bottom panel holds apps on the left, the focused title in the middle and only the clock on the right. Behaviour is in specs/services.md.
- **Radius scale, soft and ranked** (rounder is bigger and further out): `xs` 6px for inline marks and keys, `sm` 10px for buttons, inputs and rows, `md` 14px for cards, menus and popovers, `lg` 20px for the sheet, dialogs and the composer, `xl` 28px for hero surfaces, `full` for avatars, dots and chips. Nothing a person clicks has a corner under 10px.
- **Elevation: none.** Anything that floats over content (menu, popover, tooltip, dialog, palette, toast) gets exactly one 1px hairline in `line` (`shadow-float`). A dialog's scrim is a light ink wash, never a blur.

## The rail of spaces

The rail is the one piece of chrome with its own rules (screens.md §1).

- **A tile per space.** Draw the icon or initial directly on the rail. Keep a 44px box on phones and 48px on desktop, with 4px vertical padding and 4px between tiles. A plain plus follows the spaces outside the scroll area. Put the sidebar toggle in the title bar after the organization name. Inbox starts the rail on every page.
- **Selection** uses a rounded inset border and subtly tinted tile background. It travels between spaces on a spring. In expanded lists with names the selected row keeps a static tint.
- **Markers** follow the signal hierarchy: a **solid warning dot** (with a count when more than one) for a waiting approval or question; a **hollow accent ring** that pulses quietly for running work; nothing when idle. Colour is never the only signal: every tile's accessible name says what the marker means ("Marketing, 2 waiting for you", "Marketing, work running").
- **Offline** spaces dim and say so in their name; the tooltip says which node and since when.
- **The Super Space** is the first space in the scroll area, only for admins, with a host marker on its tile and on everything inside it.
- **Scroll edges** use the rail surface and a soft, static primary-colour glow to indicate more spaces. Every space tile is a focusable link with a tooltip label.

## Motion

Motion is a material, not a garnish. A thing moves because it arrived, because its state changed, or because work is happening.

- **The kit:** the `motion` library, consumed only through `apps/ui/src/motion.tsx`, never imported from `motion/react` elsewhere. The kit loads the lean feature set (`LazyMotion` with `strict`, so a full import throws in development), applies `reducedMotion="user"` globally and owns the physics:
  - `springs.micro`: hover and press feedback, crisp, never bouncy.
  - `springs.card`: panels, cards and travelling selection arriving; a quick settle with a hint of life.
  - `springs.gentle`: hero elements, unhurried.
  - `rise` and `staggerGroup`: the standard entrance, a 12px rise and fade with siblings 60ms apart in reading order.
  - `pop`: small elements scaling into place.
  - `fold` and `fill`: disclosure (below).
- **Layout-shift rule (hard):** animate `transform` and `opacity` only. `layout` and `layoutId` are not loaded; anything that changes real geometry reserves its space first (fixed-height status lines, minimum-height stages, `invisible` instead of unmounting).
- **Disclosure** is the one geometry that moves: a pane a person folds open or shut animates its own height (`fold`) or flex-grow (`fill`), on `springs.card` with a fade, under `AnimatePresence initial={false}`, clipped while travelling. The rule above bans geometry moving under someone; here the change of space is the information they asked for. Under reduced motion the geometry snaps and the fade stays.
- **Travelling selection.** A selection indicator (the panel's raised pill, the rail's rounded highlight) is one element that moves to the chosen item on a spring, positioned with `transform` from measured or fixed offsets. It never vanishes in one place and reappears in another.
- **Three durations, two curves:** 140ms for hover, press and colour; 240ms for fades and focus rings; 420ms for anything that travels. Curves are `cubic-bezier(.22, 1, .36, 1)` (out) or a gentle spring (`cubic-bezier(.34, 1.56, .64, 1)`, or the kit's `springs.card`). Press feedback is `scale(.97)`; hover never lifts.
- **Drawers and sheets** slide 24px and fade in; they never bounce.
- **CSS keyframes** stay for ambient state that outlives a render (the working ring, skeleton pulse). Interactive and entrance motion belongs to the kit.
- **Signature moments** (the only expressive motion): a harness's thinking indicator is an aqua dot on a 1.2s breathing curve; streamed text appears as it arrives, with no caret (v1 drew none, and after a paragraph it sat on a line of its own) and no per-character fades; a first-run screen rises 12 to 14px and settles once, never on re-render.
- Honour `prefers-reduced-motion` everywhere: the kit collapses transform motion, and CSS animations hold still at their bright end.

## Components

Primitives live in `apps/ui/src/design/`. Extend one before inventing one.

- **Buttons.** *Primary* is the screen's one recommended action: flat `primary` with `primary-content` text, `radius-sm`, 40px tall, darkening about 12% on hover. *Tonal* is the splash tint with its ink, for a second emphasised action. *Neutral* is `well`. *Ghost* is text only with `wash` hover. No outline-only buttons (an outline reads as disabled on white). *Danger* is a coral tint with coral ink; a filled coral button only for a confirmed destructive step. All carry a visible `focus-visible` ring and `scale(.97)` press. An icon-only button always has an accessible label.
- **Inputs.** `well` fill, no border at rest, `radius-sm`, 40px tall; hover steps to `wash`; focus turns the fill to `sheet` with a splash hairline and a 3px splash ring at about 28%. Every input has a visible or accessible label.
- **Links.** A link inside text (a reply's markdown, a path, "Open settings" in a sentence, a help link under a field) is the `.link` class: `--color-link` ink with an underline that is always there, 1px at about 45% of the ink and offset 0.2em, which comes to full strength on hover and keyboard focus. The underline is what marks a link, so it never depends on colour alone (WCAG 1.4.1); the colour is a second hint. `--color-link` follows the space's splash, but each swatch's link ink must stand at least 0.15 from `ink` in OKLab, and a swatch that falls short takes another shade (`--color-swatch-<name>-link` in `index.css`: in dark, azure's and mint's links use the swatch itself, amber's a deeper peach, and slate links are azure). Rows, menu items, tiles and buttons read as clickable by their shape and take no underline. `scripts/check-repo.mjs` refuses a link made from `text-splash-ink` and an underline.
- **Selects, checkboxes, radios and switches.** Radix primitives styled in `apps/ui/src/design/controls.tsx`; the native controls are not used in product screens. A select is an input (well fill, 40px, or 32px in a filter bar) with a menu in the floating-layer style; a checkbox or radio is a 20px mark in a tint of ink that fills with the splash when chosen; a switch is for a setting that takes effect as it is flipped. A short filter (Everyone or Mine) is a segmented radio group, not tabs.
- **Pages and settings.** Every page opens with the one header (`Page`: title, at most one line of description, actions on the right with the primary last). Sections are `Group`s 48px apart; a setting is a `SettingRow` (name and one hint line left, one control right) in a `SettingsList` on a `well`, with no hairlines. Empty states say what is missing and offer the one action that helps; errors say what happened and offer Try again.
- **Lists and rows.** Full-width text rows with the raised-pill selection; no hairline between rows. A job row shows its status (a glyph and its word, in the signal hierarchy), a title, one line of detail and a time in mono.
- **Job transcript** (when built). The person's message is a splash-tinted bubble (corners 20, 20, 6, 20), right-aligned, at most 75% wide (90% on phones). The harness has no bubble: a small tile, its name and the time above flat prose. Tool calls and reasoning are quiet 13px lines (a 20px tinted glyph, a title, a muted summary, right-aligned mono meta) that expand with no box; the only tinted card in a transcript is an approval, because it needs a person.
- **Approval card.** A warm `warning` tint at about 11% with a 3px warning edge, the command in a `sheet`-filled mono well, risk chips, then the actions: Deny, primary Allow, tonal "Allow for this job", ghost settings. On phones the actions form a two-by-two grid. For the person who can answer it, the request takes the composer's place instead (screens.md, "Requests in the composer's place"): one `sheet` panel with the hairline ring in the composer's column, an eyebrow naming what is asked beside a small warning tile, a clear heading, content that scrolls (wells in `well`, choices as tappable rows that fill with the splash when picked), and the actions pinned below it with the one primary at the right, across the bottom on phones; the chat keeps a one-line record.
- **Composer.** One floating `sheet` pill with a 28px radius, a subtle sky-to-violet wash and a single hairline. The planet from New job marks replies. Director shows one live action beside Stop while regular jobs retain their activity dock. Composer focus adds the splash ring. By default it is one line of input that grows as the person types (up to 280px, 144px on a phone, then it scrolls), with send (or voice) beside it as the one flat `primary`. Every other control (tools, attach, permission, folder, host marker, model, and a refused send's reason) sits in an always-visible panel above the input, a tray of `well` mixed into `sheet`, rounded on all sides, so the two read as a shade apart in the flow without hover auto-hiding (updated 2026-12-05). Controls are 36px ghost icons. The model control also shows the selected model name, truncating it to fit the available space. On phones the activity stack collapses into one status strip and the input is a single row (+, field, send) whose + opens every other control as a bottom sheet, so nothing depends on hover (decided 2026-12-04).
- **Status and vitals.** Node health, model names, memory and token counts are IBM Plex Mono at `text-micro` with a coloured dot per state, visible without opening a menu.
- **Menus, popovers, dialogs, tooltips.** Radix primitives (`radix-ui`): `sheet` fill, `radius-md` (menus) or `radius-lg` (dialogs, palette), one hairline, 8px inner padding, 36px rows with `wash` highlight and `radius-sm` corners. Tooltips never hold the only copy of important information. On phones a dialog becomes a bottom sheet.
- **The command palette.** Cmd/Ctrl+K and Cmd/Ctrl+P open the same search across accessible spaces, including message text. Alt+P opens fuzzy navigation for spaces, apps, page links and actions. Both filter as you type and open the highlighted result on Enter. Every new page is registered in it.
- **Icons.** `@heroicons/react`, 24px outline in rows and buttons, 16px solid for small marks. Director has its own circular SVG mark in the rail to distinguish the coordinator from individual spaces. Emoji appear only where a person chose them (a space's icon); never in readouts, errors or button labels.
- **Skeletons.** Built from the same geometry as the loaded state (`.skeleton` bones in the value slots).
- **Errors.** Plain words that say what happened and what to do next, in `error-ink` on the sheet, in a reserved line or a `role="alert"` block with a retry.

## Building a new component: checklist

Answer in order. Review flags any "no".

1. **Is there already a primitive?** Buttons, fields, float layers, menu rows, tooltips and avatars come from `design/`; motion from `motion.tsx`. Extend one before inventing one.
2. **Which surface is it on, frame or sheet?** Pick its fill from the surface table. No border to separate it.
3. **Spacing from the five steps** and a radius from the ranked scale. No arbitrary pixel values that duplicate a token.
4. **No shadow, no gradient, no outline button.** Floating? `shadow-float`.
5. **Text roles only:** `text-body`, `text-ui`, `text-micro` or headings; sentence-case labels; mono only for readouts; nothing under 12px.
6. **Colour by job:** splash for "where you are", primary for the one action, semantic hues only for their meaning; tints through `color-mix(in oklab, ...)`.
7. **States:** hover (`wash`), focus-visible ring, pressed, disabled, loading with skeleton parity, empty, error, and both themes.
8. **Responsive:** works at the shell breakpoints; targets of at least 44px under `pointer: coarse`; hover-only affordances stay visible under `hover: none`; nothing scrolls sideways.
9. **Keyboard and assistive technology:** reachable and operable by keyboard, a name for every control, state in words as well as colour.
10. **Motion** through the kit or the three durations; transform and opacity only; reduced motion honoured.
11. **Every platform:** no assumption that the viewer is on one operating system, browser or input method.
12. **UX review gate:** answer the questions above for new and rebuilt flows. A visual-only change must not silently change behaviour.

## Anti-patterns (hard bans)

- Gradients of any kind in product UI (buttons, avatars, meters, headings, canvases, washes).
- Floating layers get one hairline and resting surfaces get tone. Reserve a soft red icon glow for unread notifications in the main and space Inbox icons, keeping count badges out of the navigation.
- A bordered box inside a bordered box; a card around a single control; a hairline between every row.
- Corners under 10px on anything clickable; one radius on everything.
- `line` (or any grey step) as a hover or selected fill.
- Uppercase, wide-tracked mono as section headings.
- Header bands closed by a hairline at the top of every column.
- Outline-only secondary buttons.
- Full-saturation colour over more than about 10% of a screen; `nova` outside rare emphasis.
- Tints mixed in oklch toward white or black (they drift magenta).
- Glassmorphism, blurred panels, noise textures, neon text glow.
- Layout shift from async content or animation.
- Looping motion on idle surfaces.
- Direct `motion/react` imports; per-component easing inventions.
- Dark-by-default "AI product" styling.
- Colour as the only carrier of a state.
- Inter, Roboto or `system-ui` as a primary face.
- Copy that invents urgency, scarcity or guilt; em dashes in any prose, comment or UI copy.

## Implementation map

| Concern | Where |
|---|---|
| Tokens (colour, type scale, radius, elevation, easing, breakpoints) | `apps/ui/src/index.css`, Tailwind CSS 4 `@theme` |
| Fonts | `@fontsource/*` imports in `apps/ui/src/main.tsx` |
| Motion kit | `apps/ui/src/motion.tsx` |
| Buttons, fields, float layers, tooltips, avatars | `apps/ui/src/design/` |
| A space's splash colour | `apps/ui/src/design/splash.ts` |
| Text links | `.link` and `--color-swatch-<name>-link` in `apps/ui/src/index.css` |
| Rail, shell, palette, job list | `apps/ui/src/rail/`, `shell/`, `palette/`, `jobs/` |

## Decisions log

| Date | Decision | Rationale |
|---|---|---|
| 2026-10-25 | Ported from v1's design language for v2: Daylight, the splash, the motion kit and the UX review gate are kept; product-specific sections from v1 are dropped. Terms follow the shared terms (space, job, harness, node). | v2 is a rebuild around spaces; the visual system worked and carries over by behaviour, not by code. |
| 2026-10-25 | Theme tokens are `light-dark()` pairs on `:root`, with `data-theme` pinning a theme; there is no component library with its own theme layer. | One definition per token keeps light and dark from drifting and removes a second owner of colour. |
| 2026-10-25 | Radius scale follows Daylight's ranked scale (6, 10, 14, 20, 28), not v1's code values (6, 8, 10, 14, 20). | The v1 document and v1 code disagreed; the document is the contract. |
| 2026-10-25 | Shell breakpoints are 640px (rail becomes a drawer) and 960px (the panel's contents move above the sheet). | Matches screens.md §1 for phones; the 960px step keeps the sheet readable on tablets without a second drawer. |
| 2026-10-25 | A space's colour is derived from its id until the API carries one. | The rail needs a splash per space today; `design/splash.ts` is the single place to change when a colour field exists. |
| 2026-10-25 | Product screens use Radix-based Select, Check, Switch and RadioGroup from `design/controls.tsx`; one page header, one section and one settings row pattern in `design/kit.tsx`. | The screens had drifted into native controls and per-page headers; one owner per pattern keeps them from drifting again. |
| 2026-11-01 | "Make the UI modern" is a principle (Principles, 8), for TurnPanel's own screens and, through the build-apps skill, for apps agents build. | The user asked for it; it names the direction recent changes took (edge-to-edge browser and apps, hover-revealed controls, approvals in the chat) so new screens follow it without being asked. |
| 2026-12-05 | Text links are one `.link` class with an underline always shown, and their ink is its own token (`--color-link`) that follows the splash unless the splash is too close to body text. | In a slate space in dark mode links were `#c4cfe8` beside `#f2f5ff` text with no underline until hover, so they read as plain text; about 40 links were each styled by hand. |
| 2026-12-05 | Switched Obsidian dark surfaces, hairlines, hovers and ink ramp from blue-tinted midnight-indigo to OLED-tuned pure neutral shades of black and gray (`#000000` rail, `#101010` frame, `#181818` sheet, `#242424` well) with anti-halation neutral inks (`#f0f0f0`, `#b4b4b4`, `#969696`), and removed the blue-cyan shell wash and blue resting outlines in dark mode. | Gives OLED displays true pixel-off black on outer chrome, strong contrast across adjacent sidebar panes (`#000000` rail, `#101010` panel, `#181818` cards/sheet, `#242424` wells), prevents scrolling black smear and text halation, and exceeds WCAG AA/AAA text contrast on every surface. |
| 2026-12-05 | Gave Obsidian dark surfaces and inks a slight cool blue tint and took the surfaces a step darker (`#000000` rail, `#0b0d12` frame, `#12151c` sheet, `#1b1f29` well; `#eef1f7`, `#b0b7c6`, `#8f97a9` inks). | The flat neutral grays read as faintly warm on OLED panels; a low-chroma blue keeps them reading as cool black without returning to the old indigo. The rail stays pure black for pixel-off chrome. |
| 2027-01-01 | The member desktop has one desktop and golden ratio tiles. The workspace indicator is gone. | A lone "1" in the panel explained nothing, and a second workspace would hide windows from the person and the job. Golden tiles keep one window clearly primary, where even splits made every window too narrow. |

## Organization title bar identity (ticket #150)

The main title bar always retains the active theme's rail surface and ink tokens so its controls, search pill, job title and status chips never conflict with an accent colour. When an organization or Personal instance selects one of the twenty-four solid shade presets (`packages/tokens/src/title-bar.ts`, light/dark pairs with no gradients), a flat 10px edge-to-edge colour strip sits directly across the top of the window above the main title bar (extending into `--safe-top` on notched screens). Default shows no top strip. Components read those tokens, never choose colours.

Every shade is a flat sRGB colour tuned to read clearly against both the OLED dark rail (`#000000`) and the light rail (`#e9eef8`). Because the main title bar keeps standard theme colours, all text, icons, focus rings and status chips retain full theme contrast automatically. Long job titles truncate in the space left by the brand, organization, search and window controls, keeping Needs you visible. The logo keeps its opaque tile; native macOS traffic lights keep their system appearance and reserved inset.
