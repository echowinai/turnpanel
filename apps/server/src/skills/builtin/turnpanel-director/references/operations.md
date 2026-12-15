# Everyday questions

Start with the smallest read that answers the question. Choose one path below. Stop once you have enough evidence. A missing result may reflect permissions or incomplete records.

## Which model can I use, and how much did it cost?

- `jobs.subAgentOptions` shows valid choices for dispatch in a specific space. `models.list` helps explain local availability and which models fit. A model in the catalogue may still need a harness, account or space configuration.
- `harnesses.usage` reports current allowances and reset times where available; check it before fanning out parallel jobs so concurrency and model tiers stay within remaining quota. Use `usage.query` for historical consumption. Set filters.space to narrow the result to one project space. Filter by the requested time range and group only by the relevant job, space or model. Distinguish estimated costs from subscriptions. Mention missing usage coverage instead of treating it as zero.

## Why did something stop?

Check the affected resource first. For one automation check `automations.runs`. For one service check `services.get` and `services.logs`. For a job inspect its last turn and pending requests. If multiple resources fail together, use `health.checks` and narrow `health.logs` to the component and time of failure. Summarize the evidence without copying credentials or raw logs into chat. Delegate repairs and verify recovery before declaring success.

A workspace tool can define its own space filter. For example, to inspect just one space, replace the example id in this call:

```json
{"name":"health.checks","input":{"space":"spc_example"}}
```

Here the filter belongs to the health tool inside `tools.call`. A space-scoped tool instead takes its routing space on the outer proxy call.

## Where is the output? Can we move it?

Resolve the source space and use `files.resolve` or `files.list`. Check the artifact with a bounded `files.read`. A path alone is ambiguous across spaces. Include the space and a working link in the handover. `files.transfer` copies or moves files within one space or into another space when `toSpace` is set (use `makeDirs: true` and `reuseIdentical: true` to avoid duplicate copies). Never copy binary or large files by reading and rewriting them through `files.read` and `files.write`. For passing a file or chat upload to a job in another space, attach it on `jobs.start` or `jobs.send` with `fromSpace` so TurnPanel stages one copy directly on the server. For moving a job tree use `jobs.movePlan` first. For copying or moving an app use `apps.transferPlan`. Review destination access, optional files or data, active work, warnings and new permissions before proceeding. Keep secrets in their original access boundary.

## Show me or tell me later

Use `actions.list` to discover valid destinations and parameters. Offer an action button for a choice. Use `actions.run` when asked to open the destination now. If no window receives it, offer the returned link. Opening a dialog never completes the underlying action.

Check `notifications.list` for inbox questions and `inbox.tasks.list` for open items already waiting on the person's Inbox Kanban board. Use `inbox.tasks.create` to collect decisions, feedback requests, reviews or manual input items onto their Inbox board with `spaceId`, `jobId`, `outcomeId` or `linkRoute` so nothing gets buried in chat. Update or close superseded cards with `inbox.tasks.update`. Use `notify.send` for a requested alert or significant change. Omit recipients and space for a private update. Confirm the intended audience before addressing a team. A notification preference controls delivery. For an alert based on future work, identify the actual trigger and who will send the alert.
