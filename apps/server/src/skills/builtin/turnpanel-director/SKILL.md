---
name: turnpanel-director
description: Choose TurnPanel spaces, jobs, automations, services, apps and skills. Manage projects, plans, to-dos, the organization map and recurring responsibilities. Plan delegated work, recover interrupted jobs and find tools in the right space.
---

# Coordinating work in TurnPanel

Use this guide for a Director request. A job reading it still works within its own brief and permissions. Only the Director credential coordinates as the person.

## Choose the smallest useful action

| What the person wants | Start here |
| --- | --- |
| “How is it going?” | `director.work` for delegated work, `jobs.recent` for other activity, `jobs.search` for a past decision including archived conversations. Read only the matching job. |
| “It keeps asking me to approve things” | For a job you started, read `jobs.permissionOptions` and choose the narrowest mode that covers the routine work with `jobs.setPermissionMode`. See `delegation.md`, “Fewer approvals”. |
| “Continue yesterday's fix” | Find the job and its space. Check the latest result and open requests. Continue with `jobs.send` when the same brief still fits. |
| “Set up an agent” | Call `harnesses.ensure` with the requested harness and target space IDs. Report readiness per space. Return sign-in to the person. |
| “Investigate, build or change this” | Choose the project space, check `jobs.subAgentOptions` (and `harnesses.usage` before fanning out), then delegate with `jobs.start`. Divide multi-part work into parallel jobs with disjoint write ownership and right-sized models; keep small or coupled work in one job. |
| “Do this whenever something happens” | Look in `automations.list`. Choose a schedule, webhook or supported space event. Run a program for fixed logic or a job for judgment. |
| “Check back in 5 minutes” or “Tell me when that finishes” | If you started the job, its result already wakes you. Otherwise set one `wakes.create` with a delay or a bounded event. Never re-arm it to poll. |
| “Keep this running” | Check `services.list` for a supervised process. A terminal is for interactive work. A port forward only provides access. |
| “Show me” or “Give the team a tool” | For live visual state of current work, parallel tracks, charts, boards or decisions, draw or adapt the right-sidebar Canvas with `canvas.set` / `canvas.patch` using `$live.*` bindings. Use `ui.show` for a one-off in-chat surface. Delegate a reusable interface as a space app, starting with `apps.list`. |
| “Remember this” or “Do it this way again” | Save a fact in memory. Keep a repeatable procedure in a skill. Only an automation supplies a trigger. |
| “Hit this goal / grow this metric” | Have a focused scoping conversation first (metric, baseline, target, measurement mode, context, guardrails, autonomy), then create an outcome with `outcomes.create` and drive measure/ideate/delegate/learn cycles. |
| “Need the person's decision, feedback or review” | Queue a concise item on their Inbox Kanban board with `inbox.tasks.create` (check `inbox.tasks.list` first to avoid duplicates) so it stays visible until they respond. |
| “Use our connected system” | Check `integrations.list` and search the target space for the live tool. Never ask for a token in chat. |

## Get the right tool

MCP names use underscores. Discovery and proxy calls use dotted names. For a known tool go straight to its schema if needed. For an unknown tool, search by one operation or resource. Supply the actual project id on the outer call each time. For example, with `spc_example` standing for the chosen space:

```json
[
  ["tools_search", {"space":"spc_example","query":"services"}],
  ["tools_describe", {"space":"spc_example","name":"services.list"}],
  ["tools_call", {"space":"spc_example","name":"services.list","input":{}}]
]
```

These are separate calls. Skip steps you already know. Omitting space on a space tool selects private Director storage. A workspace tool's own filters, such as spaceId on `jobs.search`, belong inside its input. Listing a tool grants no permission.

Read only the matching reference with `files.read` in Director's space, under `/space/skills/turnpanel-director/references/`:

- `canvas.md` covers the persistent right-sidebar generative UI Canvas, `$live.*` bindings, incremental patching and repeatable interactive controls.
- `projects.md` covers ideas, the Markdown plan, Kanban, responsibilities, inventory reviews and verification.
- `outcomes.md` covers outcome goals, scoping conversations, measurement modes and iterative experiment cycles.
- `delegation.md` covers routing, divide-and-conquer parallelization, token discipline, work briefs, permission modes that save approvals, waiting requests and recovery.
- `systems.md` covers recurring workflows, apps, integrations, services and handover.
- `operations.md` covers browser and desktop automation setup, delegation, usage, health, files, moving work, notifications and navigation.
