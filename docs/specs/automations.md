# Automations

Automations are work a space does on its own: on a schedule, when a webhook is called, or when something happens in the space. **They belong to the space**: they live in its folder, move with it, run in it, and keep running when the person who created them is away or leaves.

## 1. What an automation is

| Part | Where |
|---|---|
| **The definition** (trigger, action, policies) | A file in the space: `/space/automations/<name>.toml` |
| **Its state** (next run, last run, enabled, webhook secret) | The space's database (`automations`, data-schemas.md §3) |
| **Its runs** (each run's status, output, the job it created) | The space's database (`automation_runs`) and Activity |

Definitions are files for the same reason memory and skills are: any harness can read and write them with its own file tools, they move and back up with the space folder, and a person can see exactly what a space will do on its own by looking in one folder. The server watches the folder: a new or changed file is validated and registered; an invalid one is shown with its error and doesn't run; a deleted file removes the automation (its run history stays in Activity).

Agents can also create and change automations through the registry (`automations.create`, `automations.update`; api.md §7), which write the same files.

## 2. The definition

```toml
# /space/automations/weekly-report.toml
version = 1
name = "Weekly customer report"
description = "Builds the Monday customer-health report from the CRM export."
enabled = true

[trigger]
schedule = "0 8 * * MON"          # cron, five fields
timezone = "America/Chicago"      # IANA; defaults to the workspace's timezone

[action]
type = "job"                      # "job" or "program"
harness = "pi"
model = "local/qwen3.6-35b"       # a model from the picker; optional (space default)
model_options = { effort = "high" } # options a harness's own model offers (effort and the like); optional
permission_mode = "default"       # the harness's mode; optional (space default)
workdir = "/work/reports"
job_id = "job_..."                # optional: continue this job each run instead of starting a new one
temporary = true                  # optional: each run's new job archives itself once it settles; not with job_id
instruction = """
Build this week's customer-health report from /work/exports/crm.csv
and save it as /work/reports/<date>.md. Summarise anything that changed.
"""

[run]
as = "space"                      # "space" or a member's short id (§4)
overlap = "skip"                  # "skip", "queue" or "parallel" (§5)
missed = "run_once"               # "run_once" or "skip" (§5)
timeout_minutes = 60
on_approval = "wait"              # "wait" or "reject_after"
reject_after_minutes = 120        # with "reject_after"
retries = 0                       # program runs only

[notify]
on = []                           # opt in to "failure", "success", "approval"
to = ["admins"]                   # "admins", "run_as", or member short ids
```

A program automation runs a `bin` program instead of a harness:

```toml
[action]
type = "program"
program = "sync-crm"              # /space/bin/sync-crm
args = ["--since", "7d"]
```

## 3. Triggers

| Trigger | Field | Notes |
|---|---|---|
| **Schedule** | `schedule` (cron, five fields) or `every` (`"15m"`, `"6h"`, `"1d"`), with `timezone` | Daylight-saving gaps and repeats follow the timezone: a time that doesn't exist that day is skipped, a repeated one runs once |
| **Webhook** | `webhook = true`, with optional `[trigger.verify]` and `group_by` (below) | The space gets a URL `<public address>/hooks/<spaceId>/<automationId>` (reaching.md §3.1) with a secret shown once and stored encrypted. The request body is passed to the run (§6). Works only where the organization is reachable (the front door, a tunnel, a VPN) |
| **Space event** | `on = ["job.finished", "file.created", "app.event:<name>"]` with an optional path or app filter | Events from inside the space only. `app.event` is an app's `automations.emit` (an app declares the events it emits) |
| **Manual** | Always available | "Run now" on the automation's page, `automations.run` through the API or MCP |

One automation has one trigger kind; several schedules are written as several automations. An automation with no trigger runs only when someone runs it.

- **Webhook calls** carry the secret one of two ways: `Authorization: Bearer <secret>`, or `X-TurnPanel-Signature: sha256=<hex>` (GitHub's `X-Hub-Signature-256` is accepted too), an HMAC-SHA256 of the body keyed with the secret itself (as GitHub does with its webhook secret). The server keeps the secret encrypted under the node key, so it can check a signature, and its SHA-256 for comparing bearer tokens. The secret is shown once, when the automation is created or `automations.rotateSecret` is called. A wrong URL and a wrong secret get the same `401`. Bodies over 1 MiB get `413`, and an automation takes 60 calls a minute before `429`. The audit log records that a call happened and how it ended, never what it carried.
- **Sender checks** (`[trigger.verify]`): many senders can't send a TurnPanel header but sign their calls their own way, with a key they make. The file then says how, generically (no sender is named anywhere in TurnPanel), and only that way is accepted:

  ```toml
  [trigger.verify]
  kind = "hmac"                     # "hmac" (default): the header holds an HMAC of the raw body; "token": it holds the secret itself
  header = "X-Signature"            # the header the sender uses
  algorithm = "sha1"                # hmac only: "sha1", "sha256" (default) or "sha512"
  encoding = "base64"               # hmac only: "hex" (default, compared ignoring case) or "base64"
  prefix = ""                       # optional text before the value, like "sha256=" or "Bearer ", compared ignoring case and spaces
  ```

  The sender's key never goes in the file: `automations.setWebhookSecret` (people and keys, never jobs, so a pasted key doesn't pass through a model) stores it encrypted, replacing any secret before it. An automation with `verify` gets no TurnPanel secret of its own when it is created or saved, so the page asks for the sender's; `automations.rotateSecret` still makes one for a sender that takes a secret it is given. With no secret stored, every call is refused. Changing `verify` changes the trigger, so a member's consent ends as for any trigger change (§4); writing it differently (a default spelled out, a header name in other case) doesn't.
- **Duplicate deliveries:** senders retry when an answer is slow or lost. A call that passed its check and was accepted is remembered by its delivery id for a day: the value of the header `dedupe_header` names (the sender's own, like `X-Delivery-Id`), else of `Idempotency-Key` or `X-Idempotency-Key`, which are always honoured. With `dedupe_body = true`, a call with no id is remembered by the SHA-256 of its body for ten minutes; it is off unless set, since real calls can be identical (an empty-body ping, two equal replies). A repeat gets `200` with `status = "duplicate"` and the first run's id, and doesn't run again; a call with neither runs every time. A call answered `409` (it didn't run) isn't remembered, and one whose run doesn't succeed (failed, timed out, stopped, interrupted, or skipped while it waited) is forgotten, so the sender can deliver it again. Ids and bodies are kept only as hashes; the space keeps the 500 most recent per automation (`automation_webhook_deliveries`, data-schemas.md §3).
- **One job per conversation** (`group_by`, job actions that start a new job each run): calls about the same thing continue one job instead of each starting their own, as a helpdesk's new ticket and its replies. `group_by` is dotted paths into the body, comma separated (`"conversation.id, id"`), read as JSON whatever its Content-Type says, or as form fields for a form; the first path that holds a non-empty string or a number is the call's key, since different events name the same thing under different paths. A number counts the same as its digits in a string and is kept exactly as written (ids past 2^53 aren't rounded), and a key over 200 characters is kept as its SHA-256, so different values never share a job. A call with no key, or a body that is neither, starts a job of its own. **One group's calls run one at a time, in order:** a call for a group with a run waiting or going is queued behind it (`queued`, "Waiting for the run before it about the same thing to end."), so it continues the job the run before it started, even one whose harness was still starting. The key's job is remembered for 30 days after its last call (500 keys per automation, `automation_webhook_groups`). A job that is gone, archived, no longer the run's owner's, or started with another harness, permission mode or working folder than the action names now is passed over, and so is one whose harness fails to start for the call; the call then starts a new job, which the group keeps. `group_by` can't be combined with `job_id` or `temporary`. Calls for different keys only run side by side with `overlap = "parallel"`, which a webhook that must not drop calls should set (with `skip`, a call arriving during a run gets `409`).
- **Space events:** `file.created` comes from the space's file watcher and `app.event` from apps; both reach the scheduler through the automations service's `emit`. `job.finished` fires when a job's turn ends, and never for a job the same automation started, so an automation can't trigger itself.

## 4. Who it runs as

An automation lives in the space, and **runs as the person who set it up**, with their agents and their logins, the same way their own jobs do. Someone who makes one in the app runs it as themselves; an agent that makes one through `automations.create` makes it for the person whose job it is. Work that needs no personal login can run **as the space** instead.

| `run.as` | Linux user in the VM | Credentials it gets | Can use |
|---|---|---|---|
| **`"space"`** | `space-runner`, a service user with no login and no home of anyone else | The space's secrets and the organization secrets available to the space (vm-networking.md §4). No personal secrets, no harness subscription logins | pi with local models, API-key providers and TurnPanel-hosted models (when the organization is connected), programs |
| **A member** (the default for a new automation) | That member's user | That member's personal secrets and harness logins, as when they run a job | Any harness they're signed in to, including subscription harnesses |

- **Who a new automation runs as.** `automations.create` fills a missing `run.as` with the short id of the person behind the call: the signed-in person, or the person whose job, run or key it is. With no person behind it (a job or run that is itself the space's), it runs as the space. A file written by hand without `run.as` runs as the space, since nothing says who wrote it.
- **Running as a member needs that member's consent.** A person who creates an automation in the app that runs as themselves, or changes one so it does, has consented by doing it; the change is recorded as their consent. Consent is only ever given in the app: an automation an agent created for its job's owner waits for that person to approve it once ("Allow to run as me"), so a job can't quietly put its owner's login on a schedule. When a job created or changed it, the same approval is a card in that job's chat at the call (job-events.md, `request.pending`), shown to that person to Allow or Decline (`automations.consent`) and to everyone else as a line saying who must decide; deciding on the card or on the automation's page closes both. Setting `run.as` to someone else's id holds the automation as pending until that member approves it in the UI ("This automation in Marketing will run as you every Monday at 8:00, using your Claude login"). They can withdraw consent at any time. The list, detail and Director review controls submit the reviewed consent hash as a revision when available so a changed schedule, action or identity cannot silently receive approval.
- **Review identity.** An automation that runs as a member includes `consentRevision` in its view, the consent hash of the trigger, action and run identity. Ignoring a voice review stays tied to that revision when old notifications expire. A changed request can surface again.
- **If the member leaves the space or withdraws consent,** the automation pauses, says why, and the space's admins are notified. Space-run automations never pause because of a person.
- **Who changes automations:** members with Manage (data-schemas.md §2). Changing an automation that runs as someone resets that person's consent if the action or the schedule changed, so nobody's login is used for something they didn't agree to, unless that person made the change themselves in the app. Concretely, consent is recorded against a hash of the trigger, the action and `run.as`; edits to the name, description, notifications, timeouts or `enabled` leave it standing, and any edit to those three parts ends it and tells the member.
- Jobs an automation creates are owned by the space (shown as "Weekly customer report" in the job list) or by the member it runs as, and approvals go to that member or, for space-run automations, to the space's admins.

## 5. Scheduling

- **The scheduler runs in the server on the space's home node**, not as cron inside the VM. It survives VM restarts, sees approvals and failures, catches up after downtime, and records every run. There is no cron daemon in the base image; anything that should run on a schedule is an automation, so it's visible.
- **Missed runs** (the node was off or the space was moving): `run_once` (default) runs once when the space is back, no matter how many were missed; `skip` waits for the next scheduled time.
- **What counts as missed:** a run more than two minutes late. A run that is only a little late (the server was busy) just runs. A skipped missed run is recorded in the history as `skipped` with its reason, as is a run dropped by `overlap = "skip"`.
- **Overlap** (the previous run is still going): `skip` (default), `queue` (one waiting run at most), or `parallel`.
- **Timeouts:** a run past `timeout_minutes` is stopped (the job's turn is stopped; a program gets SIGTERM, then SIGKILL after 10 seconds) and marked timed out.
- **Retries** apply to program runs that fail, with backoff (30 seconds, then 2 minutes, then 8, each a new attempt in the history; the failure notification goes out after the last one); job runs aren't retried automatically, because a partly done job may have acted already. A job run whose account ran out and carries on by itself on another account, or waits for usage (harnesses.md §6, "Continuing by itself"), is still running until that carries on to the turn's end; the run's timeout still applies, and stopping it ends the wait.
- **Approvals** in an automation's jobs follow `on_approval` (jobs.md §4): `wait` leaves the job waiting and notifies, `reject_after` rejects after `reject_after_minutes` and records it as the timeout's decision.
- **Pausing a space** (archiving it, or an admin's pause) pauses its automations.
- **Moving a space** moves its automations with its folder and database; the target node's scheduler picks them up, and runs missed during the move follow `missed`.
- **The Super Space and local spaces** have automations too; their programs run on the host (working in the space's own `work/` folder), are admin-only, and carry the host marker. A local space's automations sit in its panel like a regular space's.
- **Air-gapped mode:** automations that need an online model or the network fail with a clear reason; webhooks still work inside the network.

## 6. What a run gets

- **A run token** (`tp_run_…`, api.md §3) scoped to the space and the run, so the harness or program can call TurnPanel's tools as the run's identity.
- **The same secrets a job would get** (decided 2026-11-01; program runs used to get none): a program run is delivered the space's and, when it runs as a member, that member's secrets by the one delivery a job uses (secrets.md §1), in every mode (environment variables, files, proxied placeholders), with git set up for a `GH_TOKEN` as for a job (secrets.md §6). Files and proxy bindings are released when the run's process ends, each delivery is audited with the run as its recipient, and secret values are redacted from the output the run keeps. An automation that runs as the space gets the space's secrets only, the same as a job that runs as the space; a personal secret needs the automation to run as its owner.
- **Run context** in environment variables: `TURNPANEL_RUN_ID`, `TURNPANEL_AUTOMATION`, `TURNPANEL_TRIGGER` (`schedule`, `webhook`, `event`, `manual`), `TURNPANEL_SCHEDULED_FOR`, and for webhooks and events the payload as a file whose path is in `TURNPANEL_PAYLOAD` (never in the environment, since it may be large or contain untrusted text). For a job, the run's context and the payload's path are appended to the instruction instead, because a harness's environment is fixed when its process starts. The payload file sits at `/space/.runs/<runId>/payload` and is removed when the run ends.
- **A run that continues a job** (`job_id`, or a group's job): the job gets the run's message only once its turn is over, so the message has a turn of its own and is never steered into, or queued behind, someone else's turn. The run ends when that turn does, with its outcome; if its account runs out and the job carries on by itself (§5, Retries), the run ends with the turn it carries on in, and nothing is sent into a job while it carries on. A timeout while it still waits for the job ends the run without stopping anyone's turn; once its turn is going, the timeout stops that turn. If the job service drops the message before its turn starts (the job is stopped while it waits for a free slot), the run ends `stopped` at once; a job deleted meanwhile ends it `failed`.
- **A temporary job** (`temporary = true`): each run starts its new job with `jobs.start`'s `temporary`, so it archives itself once it settles (done, failed or stopped; never while it waits on an approval or a question; jobs.md section 3), and a schedule doesn't fill the job list. The run keeps its link to the job, which still opens from Activity and the run history. It can't be combined with `job_id`, since a temporary job is a new one each run.
- **Untrusted input:** a webhook or event payload is outside content. The instruction says so, and the job is marked as having read untrusted content (relevant if outward-action approvals are added later).

## 7. Costs and limits

- **Per-automation spend cap** (optional, `[run] max_cost_usd`): for TurnPanel-hosted models, a run stops when it reaches the cap. The key is read and kept; enforcing it waits for hosted-model cost reporting (models.md). Local models and the space's own keys have no TurnPanel-side cost to cap; their usage is still recorded where reported.
- **Space-wide limits:** a maximum number of automations running at once (default 2 per space), so a burst of webhooks can't take over a VM; extra runs queue.
- **Webhook rate limits** per automation, with `429` beyond them.

## 7a. The `bin` folder

`/space/bin` holds programs agents write once and reuse, in any language the space has. A program's first comment line (after any `#!` line) is its description, and the space context lists the programs and descriptions so agents find what exists. Everything in `bin` is there to be run, so before a run the server adds execute permission wherever the file is readable (an agent that writes a script with a plain file write leaves it at 644). A program automation runs `/space/bin/<program>` with its arguments as `space-runner` or the member, with `TURNPANEL_URL` and `TURNPANEL_TOKEN` (a run token) in its environment so the `turnpanel` CLI works inside it, and with its output (stdout and stderr, up to 5 MiB) kept as a blob that the run's history can show the end of. `turnpanel state get|set` (api.md §7) gives a program durable values under `shared:<program>`.

## 8. Where people see them

- The space's **Automations** section (screens.md §2): each automation with its trigger in plain words ("Every Monday at 8:00, Chicago time"), next run, last run and its result, who it runs as, Run now, Enable or Disable, and its run history.
- **Activity** records every run, its trigger and outcome.
- **Notifications** follow `[notify]`; failure notifications are off unless explicitly enabled; opted-in space-run failures go to the space's admins by default.
- The **job list** marks jobs created by automations.
- **Services** (long-lived processes the space keeps running, services.md) are the page's second view, Services, beside the automations.

## 9. From v1

v1's schedules (`schedules.json`) become automation files in their spaces during the first-start import (v1-migration.md §3): agent instructions become `type = "job"` on pi with the schedule's model; script runs become `type = "program"` on the copied `bin` program. They're imported to **run as the member who created them**, with that member's consent recorded from the import, so they keep working as before; the report suggests switching to `run.as = "space"` where the automation doesn't need a personal login.

## 10. Quiet failures and sandbox startup (ticket #145)

Failure notifications are opt-in. An omitted `[notify]` or `notify.on` means `on = []`, for new and existing files. Explicit `on = ["failure"]` is kept: a stored choice cannot be distinguished from a previously generated default. The editor labels it **Notify me when this fails**, unchecked for a new automation. `automations.create` accepts `definition.notify.on`; `automations.update` merges `changes.notify` as before. Failures remain in `automations.runs`, Activity and the list's quiet **Failing** state regardless of notifications.

A regular space's scheduler holds accepted runs as `queued` during startup, with **Delayed: space was starting** in history. The minimum settling time defaults to 120 seconds, configurable with `space.settings.set`'s `automationStartupGraceSeconds` (0 through 600). Readiness additionally requires a running runtime, a connected guest agent answering `hello` and the service user ensured through the shared guest-user owner. Member users are still ensured by the launcher before execution. The scheduler checks every 15 seconds. Waiting ends when both the minimum and readiness are satisfied, or ten minutes after startup, so an unhealthy space eventually produces an ordinary, visible failure. Local spaces and Computer have no sandbox startup delay. A server adopting a running sandbox also applies settling while its guest reconnects.

A recognizable pre-execution startup failure within those ten minutes (guest connection refused/offline, missing guest user or harness not ready) is automatically retried once after settling and readiness, independently of program retry settings. That run stays queued in the same history record, then says **Retried after startup**; it does not produce a failure notification or a failed run for the suppressed attempt. A second startup error, an error after the cap, or a program exit is recorded normally. Executed jobs and scripts are never replayed merely because their output mentions startup. Readiness does not wait for every optional integration to connect: an integration or script error after launch is a real failure.

A schedule due during settling is accepted at its due time before advancing its next scheduled time, so the missed-run policy does not drop it merely because readiness took longer than two minutes. Overlap and concurrency policies still apply. A queued run rechecks consent, enabled and paused state before admission.
