# Web search and page fetching

Two registry tools give every harness the web, including harnesses that have no web tools of their own (pi with provider models, most ACP agents).

## 1. The tools

| Tool | Input | Output | Needs |
|---|---|---|---|
| `web.search` | `{ query, recency?: "day" \| "week" \| "month" \| "any", site?, max?: 1–10 }` | `{ answer?, results: { title, url, snippet, publishedAt? }[], provider }` | A search provider (§2) |
| `web.fetch` | `{ url, format?: "markdown" \| "text" \| "html", maxBytes? }` | `{ url, finalUrl, title, content, truncated, contentType }` | Nothing beyond network access |

Both are category `fetch` in job events, exposed to jobs, runs and apps (apps only where their manifest declares them), and both mark their results as outside content so harnesses treat them as data, never as instructions.

## 2. Search providers

Decided 2026-10-25: **web search works like TurnPanel-hosted models.** The default provider is TurnPanel's own, available only when the organization has a connected TurnPanel account (config-and-air-gap.md §4).

| Provider | Available when | Billed |
|---|---|---|
| **TurnPanel** (default) | The account connection reports `features.webSearch.available` | Free and Pro allowances on the account, as today's metered search proxy; usage shows on the Account connection page |
| **Bring your own key** | An admin adds a key for Brave Search, Tavily, Exa, SearXNG (a URL, no key) or Gemini with grounding | By that provider, to that key |
| **None** | Neither is set, or air-gapped mode | `web.search` is not listed to harnesses at all, so no agent tries it |

- An organization admin chooses the provider in Settings → Web, and which spaces may use it. A space admin can pick a different bring-your-own provider for their space with a space secret.
- Keys are secrets with proxy delivery bound to the provider's host (secrets.md): the tool calls through the broker, so keys never enter a VM.
- **The TurnPanel provider goes through the add-on** (addon.md §6): `web.search` calls `POST /v1/web/search` on the TurnPanel add-on with the organization's account token, and the add-on calls TurnPanel's metered search, so it is always on the account's free or Pro rung; v2 never sends an install id, so there is no anonymous rung. The account readout's `features.webSearch` says whether it is available and may carry `allowance: { usedPct, resetAtUtc, limited, tier }`, a percentage only, never money. When `limited` is true, or the add-on answers `rate_limited`, `web.search` answers `quota_exceeded` with the reset time. Without the add-on the provider is unavailable with "This needs the TurnPanel add-on, which comes with TurnPanel's official builds." (addon.md §9), and Settings, Web says so.
- Results are normalised to the one output shape above, whatever the provider, so switching providers changes no prompts.

## 3. Fetching pages

- `web.fetch` runs on the server for now, not in the VM, so it does not go through a space's egress proxy. It resolves the name first and refuses private, loopback, link-local, carrier-grade NAT and cloud metadata addresses (and rechecks every redirect and connects to the address it checked) unless the space's network policy allows that host. Running it in the VM through the guest agent, so it follows the space's network policy exactly, is still the goal.
- HTML is reduced with Readability and converted to Markdown with turndown (as in v1). PDFs and other documents go through the one document parser (15.3 in the proposal). Pages that need JavaScript are out of scope for `web.fetch`: the tool says so and suggests Chromium on Desktop (browser.md).
- Defaults: 10 seconds, 5 redirects, 2 MB downloaded, 50,000 characters returned, with `truncated` set when cut.

## 4. Harnesses that already search

Harness built-in search is the no-setup baseline where supported. TurnPanel search is an optional enhanced pipeline included with the connected account's daily allowance, with no API key needed. Bring-your-own providers are optional. Claude Code, Codex and others keep their own web tools; TurnPanel doesn't hide them. Their requests go through the egress proxy and appear in the audit log as network connections. `context.get` lists `web.search` only where it's available.

## 5. Audit and privacy

`web.search` is recorded as `tool.called` (the provider and result count are not yet in the event). **Queries are content:** they're kept in the job's events like any tool input, never in the audit log or telemetry. With the TurnPanel provider, TurnPanel's service stores only usage counts and cost for the allowance, not queries.

## 6. From v1

v1's metered Gemini search proxy stays behind the TurnPanel provider, reached through the add-on. v1's search settings and any Gemini key move to the organization's bring-your-own provider during the first-start import (v1-migration.md).

## 7. Settings and fallback

Settings presents Harness built-in, TurnPanel search (recommended), and Your own provider as explicit choices. The last alone shows provider credentials. `none` means no TurnPanel registry search tool; it does not disable a harness's own search. The in-use readout uses the resolved provider, never a selected default's description with a different effective provider. Organization inheritance is explained in words.

When the account readout says `not_connected`, no organization account connection is stored. Harness authentication and the tunnel do not establish this connection. Settings offers the existing account device connection flow to admins, refreshes search settings on completion, and explains that supported harnesses still search without a key. Missing add-on, unreachable service, reconnect and air-gap states say why; air-gap mode never promises external search. Test search is shown only when the registry search provider is available. Save distinguishes saved, unsaved and saving states; validation errors are shown rather than leaving a changed form silently disabled.

Agent guidance and unavailable or exhausted search errors direct agents to their harness's built-in search where supported, without asking for a key. They must respect air-gapped mode and network policy. Harnesses without native search cannot use this fallback; fetching a known public address still works when network policy allows it.

## Director public reads

For `web.fetch` with `delegated: true` (director.md §5.1), only canonical anonymous HTTPS GETs to an exact trusted origin qualify. No wildcard, credentials, IP literals, custom ports, query, fragment, escaped or ambiguous paths. Check path segments and delimited words so /authors, /payload and /guides/remove-duplicates are readable. Reject sensitive path markers and all redirects before the next request. Existing public-address checks and air-gap policy still apply. Trust only origins intended for public reading. A server controls the semantics of its paths.
