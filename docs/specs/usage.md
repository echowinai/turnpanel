# Usage observability

Ticket #176 adds historical usage observability. Allowance snapshots remain the source
for subscription limits. Observability measures reported job work, not remaining allowance.
No prompts, messages, tool arguments or credentials are returned.

## Recording and prices

The canonical source is the job event store. In its transaction, usage events project metadata,
disjoint token counts, the price version, costs by type and cache savings into usage_records.
Event IDs deduplicate replay. Every ended turn without reported tokens produces a coverage
gap. Rewinding history never refunds work already performed.

Metadata includes organization, space, job, root, sub-agent, harness, model, harness account,
member, originating automation/app and speed at collection. Unavailable metadata is
explicitly Unknown or None. Backfill must not attribute an old call to today's selected account.
Reasoning is a subset of output. Generic and TTL-specific cache writes are disjoint counts.
Billed tool/search counts are retained when reported.

The cluster's usage_prices table holds immutable versions by model, speed and effective date.
Token prices are USD per million tokens; tool/search prices are USD per call.
usage.setPrice lets organization admins add dated versions and refuses to replace one.
The installed SDK's local catalogue supplies standard API rates without network calls.
Custom-model rates come from existing provider configuration (#151), snapshotted when observed.
Unknown rates, including speed/cache prices, stay unpriced rather than being treated as free.
Stored prices and costs never change when a price changes. An explicit harness-reported USD
cost can be retained under Reported cost (type unknown).

Cache hit rate is cache reads divided by all input tokens, including cache writes.
Cache savings are cache-read tokens times the positive difference between uncached-input
and cache-read rates. Unknown rates do not produce invented savings.

## Rollups and backfill

Hourly UTC rollups use the complete metadata combination, including job, as their key.
Writes increment counts and costs transactionally. Status filters and the Status breakdown use
the job's current lifecycle state: a failed job that restarts moves to Running, including its
historical usage. This intentionally answers "what have the jobs currently in this state cost?"
rather than filtering the running state in which nearly every call was collected.
Status is excluded from the rollup identity and refreshed by job.status events. Stored token
counts, timestamps, price versions and costs remain unchanged. The metadata captured in each
usage record remains immutable; backfill initializes the status filter from the current job row.
Indexed range queries aggregate rollups,
never scan raw job events or reprice calls on the request path. Ranges use complete UTC hours,
with an exclusive end. The page defaults to the last 30 days of completed hours.

Existing events are projected by restartable primary-key batches in the existing background
repair queue, yielding after each batch once the server is listening. Migrations do no data scan.
History stays visibly incomplete until backfill finishes. Missing usage stays a gap. Unknown
historical prices stay unknown rather than applying today's price.

## API and access

usage.query is exposed to sessions, keys, jobs and runs with a member identity. It fans out
in bounded batches through the existing routed registry to the hidden space-scoped
usage.spaceQuery. Home nodes enforce the same broker access. Removed members and credentials
outside their space scope cannot query usage. Admins see their permitted spaces; members see
only their own usage. Shared-space aggregate access is not implicitly enabled. Space-runner
credentials without a member identity cannot read it.

Input includes ISO from/to bounds (at most 366 days), combined metadata filters, groupBy,
stackBy, optional secondDimension and a row limit up to 1000.
Groups include organization, space, harness, model, account, user, automation, app, job, root,
sub-agent, speed, status, day, ISO week, month and token type.
Results contain totals, previous-period totals, breakdown, daily series, harness split, cost
by type/speed, pricing/coverage gaps and incomplete spaces.
Top-N includes an Other row so costs still agree with the headline.
Unavailable nodes are identified as partial. Jobs are counted distinctly per bucket; a job
spanning models can appear in several buckets. Reasoning is excluded from additive token totals.

## Screens

Usage is at /usage and Settings > Usage, with a tab at /spaces/:spaceId/usage.
The Usage widget links to it. Filters, date bounds, stacking and breakdown dimensions are URL
state. CSV and JSON export the authorized result; CSV escapes formula prefixes and quotes.
Job rows link to the job. Charts have keyboard targets, day/series/total tooltips and a text
table. Both themes use existing design tokens.

The organization dashboard also shows the signed-in owner's Director totals from
`director.get`. These use the same hourly rollups and token arithmetic across all chats
in their private Director space, including the current hour. They stay independent of
chart filters and include a lifetime and current UTC month count. Filtering the charts
to Director uses the existing space filter and preserves the selected date range.
Other spaces' delegated jobs stay separate. No second ledger is maintained.

Every estimate is labelled API estimate. Its explanation says subscription accounts are
estimated at API list prices and actual billing may differ. Unknown prices, missing usage,
ongoing backfill and unavailable spaces stay visible. Budgets are a separate step.
