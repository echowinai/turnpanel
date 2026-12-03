# Ticket #176 verification

The screenshots exercise the shipped UsagePage component with synthetic usage metadata.
They contain no customer records, prompts, messages or credentials.

- [Light desktop, 1440px](light-desktop.png)
- [Dark desktop, 1440px](dark-desktop.png)
- [Light mobile, 390px](light-mobile.png)
- [Dark mobile, 390px](dark-mobile.png)

The table scrolls within its container on mobile. Charts provide keyboard activation,
day/series/total titles and a daily text table; theme tokens supply both palettes.

Behavioral tests cover transactional recording and replay, dated price versions, manual
cost calculation, disjoint caches and reasoning, inherited app/automation metadata,
member privacy, filters and all grouping dimensions, previous-period comparison,
backfill, gaps, fork/hosted deduplication, status filters, CSV escaping and URL state.

The 90-day load fixture represents one million calls across 10,000 hourly dimension
combinations. Its complete query (totals, comparison, breakdown, series, types and speed)
must run in under one second and use the hourly index.

Baseline checks at db24e5cb reproduce failures in server setup (the Personal session
endpoint on Server Edition), harness removal under the read-only /opt/harnesses directory,
and subprocess cleanup with this VM's BusyBox ps. Real-Chromium validation also has
environment-sensitive startup/viewport timing failures. These are not disabled or changed.
