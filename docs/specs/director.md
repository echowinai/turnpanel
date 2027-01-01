# Director

**Director** is a personal agent for the person who is signed in. It uses the rest of TurnPanel for them, with exactly their rights. It starts and watches jobs, answers their jobs' approvals, builds and maintains apps, automations and services, creates spaces, and tells the person when something needs them. Decided 2026-12-11.

Director adds no second way of doing things. Everything it does is a registry tool call (api.md §5), decided by the broker for its person, recorded in the audit log, and shown where that tool's effects are always shown. What is new is a caller kind, a rule for which tools that caller may use, a way to wake it when something happens, and one page to talk to it.

## 1. Who has one

- **Organization admins only** (the `owner` and `admin` roles, identity.md §2). Director runs on the host as the service account (§2), which can already read anything on the computer, so only people who may reach the host get one. Members and auditors don't have one and see nothing of it.
- **One per person.** Each admin's Director is their own: nobody else, other admins included, can read its conversation, write to it or answer its requests (§3).
- **Off where the host is closed.** With `host_access = false` (space-runtime.md §8, as on TurnPanel Cloud) nobody has a Director. `director.get` says so in words.
- **The organization can turn it off.** The organization setting `director` (config-and-air-gap.md §1) is on by default. Turning it off stops every Director at once and keeps their data. Each admin turns their own Director on and off (§10).
- **Current organization only.** A Director acts in the organization it lives in. It has no reach into another organization, a linked TurnPanel account's other computers or TurnPanel's own services, beyond the tools the registry already offers.
- **Losing admin.** When a person stops being an organization admin, their Director stops at once: its turn is stopped, its harness process ends, its token is refused and its state becomes `paused` with reason `lost_access`. Jobs it started keep running as the person's own jobs, which they are. If they become an admin again, the Director comes back paused and resumes when they open it.
- **Removal.** Removing a person removes their Director space with their other homes, after an admin confirms (identity.md §2).
- **Personal** (`variant=personal`): the one owner is an admin, so Personal has a Director wherever it can run local spaces.

## 2. Where it runs

Each Director lives in its own **Director space**, a fourth space kind `kind: "director"` that runs on the host like Computer and local spaces (space-runtime.md §8, `runsOnHost`). Using a space, rather than something new, gives Director its job storage, events, harness installs, memory, skills and browser with no second copy of any of them.

| | Director space |
|---|---|
| How many | One per organization admin who has turned Director on |
| Made by | `director.prepare` or `director.enable` (§10), never `spaces.create` |
| Home node | The node that first made it (`director.prepare` or `director.enable`). It doesn't move (cluster.md §6, as for a local space) |
| Folders | `<data>/spaces/<spaceId>/` with `folder/`, `work/`, `home/`, `opt/harnesses/` and `browser/`, as a local space |
| Runs as | The service account, with no sandbox |
| Who reaches it | Its person only (`owner_person_id`), while they are an organization admin and the host is open. Other admins get `not_found`, unlike every other space (§3) |
| Rail and lists | Not a space tile. `spaces.list`, the space picker and the palette's spaces leave it out. People reach it as Director (§11). The Director page and the space views under it load it by id with `spaces.get`, never from `spaces.list` |
| Settings | Director's own (§10). There is no space settings page for it |
| Members, invitations, migration, moves, archive | None. `space.members.set`, `space.migrate`, `spaces.move` and `spaces.archive` answer `conflict` |
| Backups | As a local space |

## 3. The Director job and its principal

- **One conversation.** A Director space holds one current **Director job**, owned by its person, which is Director's conversation. It lives across turns like any job, compacts itself as its harness does, and resumes from its own session after a restart (jobs.md §3). **Start over** (`director.reset`) archives the current job and starts a new one. Memory, skills, instructions and everything Director made stay.
- **Its own harness and model.** The person chooses the harness, model and model options (§10) and changes them at any time: between turns, through `jobs.switchHarness` and `jobs.setModel` on the Director job, keeping the conversation (jobs.md §5c). They can install, update and remove harnesses in the Director space from the same settings (`harnesses.install`, harnesses.md §6). pi, which the server ships, is the default. The harness signs in with the person's own harness account, as in any space.
- **The principal.** The Director job's token is a job token with the claim `director: true`. The credential resolver (`identity/credentials.ts`) turns it into:

  ```ts
  { caller: "director", personId, workspaceRole, spaces: "all", jobId, origin: "internal" }
  ```

  The token is valid only while its job is the current Director job of a Director space whose owner is that person, the person is an organization admin, the host is open and the organization setting `director` is on. Anything else and the token is refused. A sub-job Director starts (§7) gets an ordinary job token for its own space, never a Director principal.
- **The person's rights.** For every tool Director may use (§4), the broker decides the call exactly as it would for the same person's signed-in session (api.md §5): their organization role, their effective role in the target space, and owner-only rules on jobs (jobs.md §9), which Director passes because it is the person. Nothing grants Director a right its person doesn't have.
- **Privacy.** The broker gives a Director space to its person only. Other organization admins, who administer every other space, get `not_found` for it, its jobs and its files through every tool. They could still read its folder from a shell on the host, as they could anything else there. This is a privacy boundary in TurnPanel, not a security boundary on the machine.
- **Where it connects.** The Director's harness uses `/mcp` with its token, so it names a space on each call. With no `space`, a space tool acts on the Director space. Because the full registry is long, Director's MCP list is the short list of api.md §6 (`?tools=core`) plus `requests.decideHelp`, `files.transfer`, `harnesses.ensure`, `spaces.list`, `jobs.recent`, `jobs.search`, `jobs.subAgentOptions`, `skills.use`, `jobs.start`, `jobs.send`, `jobs.get`, `jobs.respond`, `jobs.permissionOptions`, `jobs.setPermissionMode`, `terminal.run`, `director.work`, `director.overview`, `director.routing`, `director.routing.set`, `wakes.create`, `canvas.get`, `canvas.set`, `canvas.patch`, `ui.describe`, `notify.send` and `actions.run`. Every other tool still answers by its name and through `tools.search`, `tools.describe` and `tools.call`.

## 4. What Director may call

The rule is that Director can do what its person can do in the TurnPanel app, and nothing a person must do themselves. One rule decides it, from the tool definitions alone, so a new tool reaches Director without a second list to keep:

- **Reachable:** a tool is reachable by Director when it is exposed to sessions or to jobs (`exposure.session || exposure.job`). Job-only tools that act on "this job" (`jobs.setTitle`, `ui.show`, `state.get`) act on the Director job.
- **The tool's `director` rule:** each tool may set `director` (api.md §5) to `"allow"` (the default), `"confirm"` or `"never"`, or a function of the input that returns one of them (for example, `spaces.create` with `runtime: "host"` is `"confirm"`).
  - `allow`: Director calls it and the broker decides, as above.
  - `confirm`: the call waits for the person to allow it (§4.1).
  - `never`: refused with `forbidden` and `details: { reason: "director_never", action? }`. The message tells Director to hand it to the person, with the action that opens the right page or dialog when there is one (`integrations.connect`, `settings.open` with a section). Director then shows it as an `<action>` button in its reply or delivers it with `actions.run` (actions.md).

A test lists every tool's effective `director` rule and fails when a tool that is `self`, `workspace_admin` or `space_admin` has no explicit rule, so each privileged tool gets a decision once. The tables below are the decisions; `packages/api` holds them.

### 4.1 Confirming a call

1. Director calls a `confirm` tool. The registry checks the broker first; a call the person couldn't make is refused at once, as always.
2. The call doesn't run. The registry records a `request.pending` of kind `director_confirm` on the Director job (job-events.md §2, through the request service that app installs and consents already use) with the tool, the space, a plain summary written by the tool's presentation (`tool-presentation.ts`), and a hash of the exact input. It answers Director with the error `confirmation_pending` (api.md §8) and `details: { requestId }`, and Director says what it asked for in its reply.
3. The person sees the request as a card in the Director chat, on the Director rail tile's marker, and as a `director.needs_you` notification (§9). They answer **Allow** or **Deny** (with an optional note) with `director.confirm` (§10), which closes the request (`request.resolved`). Director itself can never answer one.
4. On Allow, the server runs the exact recorded input as the Director principal, with the request id in the audit record, and sends the result to Director as a system note (`director.confirmed`, job-events.md "Agent system notes"). On Deny, the note says so, with the person's note.
5. A request stays open until the person answers it, Director withdraws it, or the Director job is reset. The broker decides again when the call runs, so a right lost in between still refuses it.

### 4.2 Never

These hold a credential, prove the person, give consent or change Director itself. A person does them, and Director hands them over:

| Tools | Why |
|---|---|
| `harnesses.login`, `github.useToken`, `github.cancelConnect`, `people.turnpanelLink`, `account.connect` | Signing in proves the person, in their browser |
| `secrets.set`, `automations.setWebhookSecret`, `providers.set`, `backups.targets.add`, and any call whose input carries a secret value (`integrations.connect` and `.update`, `providers.discover` and `.test`, `web.defaults.set`, `web.settings.set`, `backups.targets.update` when they carry one) | A secret never passes through a model (secrets.md) |
| `integrations.authorize` with a callback, `integrations.linkSpace`, `integrations.setSpaceGrant` | Finish OAuth only in the person's browser. A dual admin can approve a standing grant while linking spaces. Both grant changes and linking require the person. |
| `keys.create` | A key outlives the conversation and acts without Director's limits |
| `automations.consent`, `services.consent`, `services.reviewUpdate`, `ports.confirm` with `share` | Consent is only ever given in the app (automations.md §4) |
| `people.transferOwnership` | Ownership is a person's decision |
| `push.subscribe`, `push.unsubscribe` | They belong to one device |
| `director.*` (§10), except `director.work`, `director.overview`, `director.routing` and `director.routing.set` | Director can't change its own settings, name, budget or answering rules. It may read its own work list |

### 4.3 Confirm

These are hard to undo, lock people out, reach outside the organization or widen what agents may do:

| Tools | |
|---|---|
| `integrations.copy` | A copy can carry stored credentials to another space. Confirm the exact destinations. |
| `services.create` with `runAs: "space"` | Creating a persistent process without member consent |
| `services.delete`, `spaces.delete`, `spaces.archive`, `jobs.delete`, `apps.uninstall`, `skills.remove`, `secrets.delete`, `env.delete`, `integrations.disconnect` | Deleting |
| `people.invite`, `people.remove`, `people.setRole`, `people.revokeInvite`, `keys.revoke`, `harnesses.logout`, `github.signOut`, `accounts.remove` | People and their accounts |
| `settings.set`, `settings.airGap`, `reaching.setAddress`, `tunnel.*` (but `tunnel.status`, `tunnel.checkName`, `tunnel.domains.list`), `nodes.join`, `nodes.approve`, `nodes.remove`, `account.disconnect` | The organization's reach and sign-in |
| `server.update`, `server.updateSpace`, `baseImage.download`, `import.start`, `move.*` (but `move.get`, `move.list`, `move.plan`), `space.migrate`, `spaces.move` | Updates, imports and moves |
| `backups.plan.set`, `backups.targets.remove`, `backups.recoveryKey.replace`, `backups.restore.*` (but `backups.restore.status`) | Backups |
| `extensions.install`, `extensions.update`, `extensions.publish`, `harnesses.remove` | Code from elsewhere, and removing a harness people use |
| `spaces.create` with `runtime: "host"`, `jobs.setPermissionMode` (once per job, §5.2) and `harnesses.setPermissionMode` to a mode with `risk: "high"`, `jobs.takeOver` | Running without a sandbox or without asking, and taking someone's job |

Service edits follow the member review rules in services.md §3. Director can propose critical changes but cannot decide them. Everything else is `allow`. That includes starting, steering, stopping and forking jobs anywhere the person may; creating spaces in a sandbox; setting members and space settings; installing harnesses; writing files, memory, skills, automations, apps and services; `notify.send`; and `actions.run`.

## 5. Approvals and questions on the person's jobs

Director settings include **Delegate job decisions**, off by default and revocable by the signed-in member. It directs Director to review ordinary one-time job commands it would otherwise hand off because they use an existing authenticated client. This includes a local script whose client uses its existing credential internally for an authorized local request without revealing the secret to Director. With delegation off or unavailable, Director hands that decision to the person. Secret entry, inspection and disclosure are outside this preference. Director reads its member’s current preference before each such decision and records its reason through the existing jobs.respond path. Routine authorized PR and merge decisions retain their existing behavior. The same preference lets Director widen the permission mode of a job it started (§5.2), which the server enforces. For desktop control, the server requires this preference before Director can answer the owner's desktop form for one turn. The job's model can receive screenshots and window text. Only the person can authorize the service or grant future turns.

Director answers approvals, questions and elicitations on its person's jobs with its own judgement, through `jobs.respond` as the person. It also answers `needs_you` requests on space-run jobs where its person is the one asked (jobs.md §4).

- **Jobs Director started** (and every job under them): it may answer at once.
- **The person's other jobs:** it may answer once the request has waited `answer_after_minutes` (default 10, from 0 to never) and the person isn't viewing that job (the `space:<id>:presence` topic). This leaves the person's own work to them while they are at it. The server enforces the wait: an earlier answer is refused with `conflict` and the time left.
- **Never Director's** (refused as `director_never`, and left for the person):
  - remembered harness decisions, including per-job command allowances, or an explicit delegated read still waiting after verification;
  - an approval marked `forPerson`, which involves the person's own secrets or logins;
  - job-wide desktop sharing or an elicitation that opens a page outside TurnPanel;
  - a request to switch to a mode with `risk: "high"`: a plan approval answered with an option that carries on in such a mode;
  - consent cards (`automations.consent`), which never come through `jobs.respond` at all.

  `jobs.respond` refuses these with `forbidden` and `details.reason: "director_never"`, so Director tells the person instead.
- **Recorded.** The answer is `approval.resolved` or `question.answered` with `by` the person and `director: { jobId, reason }`, where `reason` is one short sentence Director gives in `jobs.respond`'s new `reason` field (required for the Director caller). The job view shows "Answered by Director" with the reason. Each answer Director gives on a job it didn't start also sends an info notification, `director.answered` (§9), so the person can see and review it.

### 5.1 Public web reads

A person can add or revoke up to 32 exact (space, HTTPS origin) pairs in Director settings. The session-only settings tool accepts publicReads as a separate edit containing rules and the publicReadsRevision from the last status as revision. The directory compares and increments that revision atomically. On conflict the UI refreshes and asks the person to review before retrying. A stale tab cannot restore a revoked site. It defaults to empty. Rules persist across restarts. Edits use the same audited settings path as the answer delay. No job, Director, key or app can edit them.

A job started by the current active Director or its descendants may request `web.fetch` with `delegated: true`. Follow links with separate requests. The broker checks the current person, job ancestry, space and exact origin on every call, including through `tools.call`. Losing access, pausing Director, resetting its job or revoking a rule prevents the next delegated fetch. A rule grants no space access. It doesn't restrict ordinary tool availability or change unrelated one-time approvals.

Only a verified live ACP permission request can receive a single `allow_once` through this rule. The recorded Director reason names the origin and space. An unresolved delegated request goes to the person. No matching by prose, titles or command strings. The normal wait and presence rules still govern unrelated requests. A URL elicitation is a handoff that could finish a login or payment, even on an allowed site. It is never a read. Shared browser tabs may carry credentials and execute scripts, so use anonymous fetches for public navigation. Search, interactive browsing, shell commands, credential grants, integration actions, payments, destructive actions and initial service or automation consent receive no new authority.

### 5.2 Permission modes of its jobs

Every approval Director answers by hand costs a model turn. A mode that covers the routine work costs one decision. Director changes a mode with the tool a person uses, `jobs.setPermissionMode`, and reads what it may do from `jobs.permissionOptions`, which answers the job's mode, the modes its harness offers there and, for Director, a rule for each:

| Rule | When | What happens |
|---|---|---|
| `allow` | A narrower mode, always. A wider one that still asks for some things, while **Delegate job decisions** is on | Applied |
| `ask_once` | A mode that acts without asking (`risk: "high"`), while the delegation is on | The person gets one card for that job (§4.1) |
| `person` | Everything else, with why | Refused as `director_never` |

Modes are ordered by level: plan, ask, edits, auto, always. One TurnPanel can't place is the person's.

- **Which jobs.** Jobs the current Director conversation started itself (`origin.directorJobId`), owned by its person and not archived. Not their helpers, which take their parent's mode when they start, the person's own jobs, another person's, jobs from before a Start over, or the Director job. Director off or paused changes nothing. The job's own node decides, from the replicated settings.
- **The person's choice stands.** Once the person has set a job's mode themselves, Director can only narrow it.
- **The card** names the job, its harness, the mode now and the one asked for, and Director's reason, marked as Director's words. Only the person's signed-in session answers it. A standing delegation, a chat reply, an API key or consent to another call never does.
- **Asked once.** The same request while the card waits answers with that card and sends no second notification. Once the person has allowed or denied it, Director can't ask for that job again. The person can change the mode in the job.
- **Nothing stale.** The recorded call carries `from`, the harness and mode the card showed. If either changed, the job was archived, an admin turned Always allow off or the delegation ended, the card closes as `superseded` and nothing changes. The job's node compares `from` again as it applies the change. If that node is offline or too old to know `jobs.permissionOptions`, nothing is asked. If it goes offline while the card waits, the card stays.
- **What a mode never covers.** Plan approvals, questions and elicitations wait as in every mode. After a change made through Director, an approval marked `forPerson` and a delegated read also keep waiting, those already open included, where a mode the person chose themselves would allow their own.
- **Taking it back.** Turning Delegate job decisions off returns each job Director widened on it to the mode from before, on every node and for archived jobs too, closes waiting mode cards, and audits each change. It applies as any switch does, which for some harnesses is the next turn (harnesses.md §7). A node that was away does it when it starts. A mode the person allowed on a card stays until they change it.
- **Recorded.** `job.permission_mode` and the audit entry `job.harness_permission_changed` carry Director's reason and, for a card, its request id. The transcript says "by Sam Rivera, via Director".
- **Noticing.** When a job asks for its second approval, and then every tenth, the wake note (§6) adds the modes Director may use for it. It leaves out a card already used.

A mode given to `jobs.start`, and a space's starting mode, follow §4.3 as before.

## 6. Waking

Harnesses don't listen for events (api.md §6), so the server wakes Director by sending system notes to the Director job (job-events.md, "Agent system notes", kind `director.events`).

- **What wakes it** (the hub and the notification service feed one `DirectorWaker` on the Director's node):
  - Work notifications for this person (notifications.md), before their delivery rules. Include pending requests, job failures, account and usage blockers, handoffs, automation failures and consent, unresolved service failures, integration problems and important or urgent custom alerts. Preserve the person's normal notification delivery independently. Within a batch collapse identical notices and keep the latest failure per service in each space. Check the local service again before delivery and skip recovered or removed services. Leave out:
    - Admin health checks (including audit chain verification), backups, software updates and security notices. These stay in their normal channels and can be investigated on request.
    - Routine automation completions and informational custom messages. Delegated job results still arrive through the job feed.
    - Service update requests shown directly to the member. Their decision wakes Director.
    - `director.*` kinds, which are about Director itself;
    - anything in the Director space, its own job included: its requests are for the person, and its own `notify.send` messages are what it said;
    - anything about a job Director started or one under it, which the next feed reports, so nothing arrives twice.
  - What happens to the work Director started, from the jobs' own events so the note carries what Director needs to act without reading the job first:
    - a request opened in a Director-started job or any job under it (`approval.requested`, `question.asked`, `elicitation.requested`): what it asks, its options or choices, and the `jobs.respond` call that answers it (space, job, request). A request only the person can answer (§5) says so instead;
    - the end of a turn of a Director-started job (`turn.ended`): its outcome, its error, and the start of its last assistant message (1200 characters). A helper reports ordinary turns to its parent. Director hears about a stopped, interrupted or failed helper too. Harness-internal sub-agents still report only to their parent;
    - a status the events don't cover (completed, paused at a usage limit) from the space's job summaries. A status that repeats a turn's end in the same note gives way to it.

    Request text and messages are marked as job content, not instructions (§12).

    A job that asks in its reply rather than with a request (its harness has no question tool, or it chose not to use it) reaches Director at its turn's end, with the question in its last message. Director asks its person when the choice is theirs and passes the answer on with `jobs.send`.
  - Answers to its `director_confirm` requests (§4.1).
- **Immediate delivery:** permission requests, questions and elicitations wake Director as soon as the job finishes recording the event. These skip the gathering delay and cooldown so blocked work can proceed. The same applies to stopped, failed and interrupted delegated work, including jobs whose queued turn was lost on restart, unsent messages and failed attempts to resume. Synchronous events share a note up to 40 events. Preserve each request id in additional immediate notes when needed. Retry a failed request lookup independently so a space reopening cannot hold up another space. A job's own automatic approval gets first chance. Recheck requests before delivery to omit resolved ones. The answer rules in §5 are unchanged.
- **Restart recovery:** listen before spaces reopen and deliver once the server is ready. Include the recovery notice so Director knows when automatic continuation is expected. Director checks current state and partial results, respects deliberate stops, waits for automatic recovery and avoids duplicate side effects or repeated retries. If recovery fails, it can continue the same job within scope or ask its person.
- **Batching:** routine events gather for 30 seconds after the first, then go as one note listing them, at most one routine note a minute. While a Director turn runs, a note is steered into it where the harness can steer (jobs.md §3), otherwise it waits for the next turn. If a live harness refuses steering, the note waits for the next turn in that session. Events held behind a person’s message gather together. Consecutive Director events waiting when a prompt is prepared join that prompt as system context, preserving message order and individual receipts. This prevents a request arriving during harness startup from waiting an extra turn.
- **Quiet turns:** a turn woken by a note doesn't need a reply. When Director handled it and nothing needs its person, it ends the turn with only `[quiet]` (`DIRECTOR_QUIET_MARKER`). The chat leaves that reply out, and a marker that ends a reply with words is dropped from it, while it streams too. Work retains the note and its actions under Recent activity (§11). Its instructions and every note say so, and say to reply in words when there is something the person should know, decide or do, and never to end a reply to the person's own message with it.
- **The notes** (job-events.md, "Agent system notes"), each a `system.note` event with the turn it starts or joins:

  | Kind | Sent when |
  |---|---|
  | `director.events` | Immediate or batched events from the feeds above. Name the job, change and space for the two most useful distinct updates, prioritizing personal decisions, failures and requests. Count the rest. Keep commands, replies and instructions in Details. |
  | `director.heartbeat` | The heartbeat below |
  | `director.self_wake` | A one-time wake Director set for itself is due (§6.1) |
  | `director.outcome_check` | An active outcome reached its `next_check_at` cadence or the person clicked Check now |
  | `director.inbox_task_resolved` | The person submitted a response or marked a Director-created Inbox Kanban card done |
  | `director.canvas_action` | The person interacted with a button, choice, board, simulator or form on Director's Canvas |
  | `director.confirmed` | The person answered a `director_confirm` request (§4.1), with the result |
  | `director.renamed` | The person renamed Director (§11). It needs no reply |
- **Heartbeat:** Only the node hosting the Director job runs its wake and outcome checks. Every `heartbeat_minutes` (default 60; 15 to 1440, or off) the server sends a `director.heartbeat` note, but only while something Director started is running or waiting. When local work is idle, check the highest-ranked director.work item on each remote worker node before starting a model turn. Wake for active work or a result that changed since the previous check. Preserve the last check time across outages. A paired node alone never triggers a turn.
- **Not woken** while Director is off, paused or over budget (§8): what happens meanwhile isn't kept for later, since `jobs.recent` and the notifications hold it. Director's own self-wakes are kept (§6.1). While a person's message waits for Director's turn, a note holds, gathers what arrives, and goes after it.
- **Clusters.** A remote worker node announces a pending prerequisite to the Director's home node. The home node verifies the sender, the active conversation and the open request through the broker before waking Director. The wake contains identifiers only. Read `director.work` on heartbeat and reconnect to recover missed requests. For ordinary requests, disruptions, results and work notifications, the space node runs the same filters, auto-approval checks, delays and batching as local work. Send only event kinds and identifiers over the authenticated link. The receiving node checks space ownership, access and the active Director conversation. It wakes Director to inspect current state through the broker. Never convey a permission grant. Hold behind queued user messages, retry unacknowledged events while the worker is running and deduplicate request IDs across retries. At startup and on remote Inbox activity, recover pending delegated requests from director.work even with heartbeat disabled. This also supports a rolling update from workers without the relay.

### 6.1 Self-wakes

Director can wake itself **once**, later, when its person asks for something that nothing above would bring it back for: "check the deploy in 5 minutes", "tell me when Sam's export job finishes". A harness can't wait by itself, and a turn that polls costs tokens, so the server keeps the wake.

- **Two triggers.** A wake has exactly one:
  - `delay`: an amount and a unit (seconds, minutes, hours, days), from 60 seconds to 30 days. 5 minutes and 300 seconds are the same wake.
  - `event`: one of the space events automations already have (automations.md §3), always narrowed. `job.finished` names one job that is running now. `file.created` names a file or the start of a path in the space's shared folder. It waits one day unless `expiresIn` says otherwise (60 seconds to 7 days). When it expires, `onExpiry` decides: `quiet` (default) ends it, and `wake` sends the note saying the event didn't come. `app.event` isn't offered, since no app can raise one yet.
- **One owner each.** The wakes are rows in the Director space. Their clock is the `DirectorWaker`'s tick (5 seconds), which also runs the heartbeat and outcome checks. Their events come from the automations service's `emit`. The broker decides what they may see. There is no second scheduler, event feed or permission check.
- **Existing wakes come first.** `wakes.create` refuses a job Director started, or one under it, since the feed above reports it. The same event is waited for once, and repeating a call for the same delay and reason adds nothing: the answer is the waiting wake with `existing: true`. Wakes due together go as one note. When a self-wake tells of a job's end, the gathering notice that the same job failed is dropped.
- **Delivery.** One `director.self_wake` note, which waits behind the person's own message like the others. A wake is taken in the database before its note is handed over, so it fires once. After a restart, a note the conversation never recorded goes again, and a delay that ended meanwhile goes at once and says how late it is. A named job that ended while the server was off counts as finished. A file that appeared while the server was off isn't noticed, nor is one where the computer can't watch the folder (automations.md §3 has the same limit).
- **Paused, off and stopped.** Nothing fires while Director is off, paused, over budget or unavailable to its person (§1). The wakes stay, an event that matches meanwhile is remembered, and both go once Director may run. When the person stops a Director turn, the wakes set during that turn are cancelled, so stopped work doesn't bring itself back. **Start over** ends every wake of the old conversation.
- **No loops.** A wake never repeats. Director can't wait for events in its own space. At most 20 wakes wait at once, and after 12 fired wakes without a message from the person, `wakes.create` is refused until they write. Wakes already waiting still fire, so more than 12 can go in a row, but no chain can continue.
- **No new authority.** The broker decides as the person's Director, for the tool that reads the thing (`jobs.get` or `files.list`), when the wake is set, when its event happens and again when it is delivered. An event the person may not read doesn't match, and access lost before delivery cancels the wake (`access_lost`). The note runs nothing: Director acts through the same tools, tiers and confirmations as in any turn.
- **Untrusted content.** From an event, only identifiers, the job's status and the file's path are kept. Titles, messages and contents never are. The path is quoted and marked as data. Director's own reason is quoted too and presented as context it wrote earlier, not as an instruction from its person.
- **Private.** Only the person and their Director can list or cancel wakes. Only Director sets them. The audit log records the trigger kind and time, never the reason or the path.
- **This node only.** Event wakes cover spaces on the Director's home node. `wakes.create` says so for a space elsewhere. Delays work everywhere.

## 7. How proactive it is

Behaviour, stated in Director's instructions (§12) and checked in its evaluation set, not enforced by the broker, which already holds it to the person's rights:

- **What Director made, it keeps working.** Jobs it started, and the automations, apps, services, spaces and skills it created (recorded with `created_via: "director"`, §14), it may retry, steer, stop, fix and change on its own judgement, and report what it did.
- **Everything else, it reports and offers.** On the person's own work or anything someone else made, Director tells the person what it found and offers to act. It acts when the person agrees in the chat, or when the person asked it to look after that thing, which Director writes down in its memory so the next conversation knows.
- **Jobs it starts** are ordinary jobs in the target space, owned by the person, with `origin.director` set. They show in that space's job list as the person's with a small Director mark, and follow every rule a job the person started would.
- **Director coordinates.** It answers conversation and status questions, inspects context and results, organizes spaces and handles approvals. For a quick, authorized command such as Git status or a short log check, it uses `terminal.run` directly in the named isolated space as its person (terminal.md). Its own job's permission mode applies. Only the person can approve Director's own terminal command. It delegates research, interactive work, edits, builds, tests, repairs and longer tasks to ordinary TurnPanel jobs. A failed job calls for a follow-up, a changed approach or a blocker report.
- **Choose a home before dispatch.** Check `director.work`, `spaces.list` and project memory. Respect the person's choice of space. Otherwise reuse a space that fits the project, files, tools and audience. Create a named sandbox for a distinct project or access boundary when needed. Ask when access is unclear. The server rejects a Director's `jobs.start` in its own space with `invalid_input`, including when the space defaults there, because the Work panel and wake feed exclude that space.
- **Divide, parallelize and verify.** Break larger requests into independent workstreams with disjoint file, branch or resource ownership and dispatch them in parallel via `jobs.start` instead of one monolithic serial job. Stage dependent steps in waves, verifying upstream artifacts before handing concise verified inputs to downstream jobs. Avoid over-splitting small or tightly coupled work where duplicate context loading costs more than one focused job. Continue matching open work with `jobs.send` to reuse warm context. Give each new job a clear outcome, authorized scope, inputs safe for its space, checks, expected artifacts and a concise return format. Use wake notes (§6) to follow up, check the result against the brief, report it with links and archive completed jobs. Keep unresolved work visible.
- **Mind token usage and cost.** Keep Director's own context lean: delegate bulk code, file and log reading to space jobs (asking for concise structured summaries and artifact paths), use bounded reads (`jobs.get` with `latest`, `light` and small `limit`, scoped `director.overview`, bounded `files.read`), and pass files via attachments or `files.transfer` rather than through chat. Match model tier from `jobs.subAgentOptions` to task complexity when no specific model was requested (lighter models for scoped searches, summaries and mechanical work; frontier models for architecture, hard debugging and synthesis). Check `harnesses.usage` before fanning out multiple jobs and scale concurrency to remaining allowances and budget. Prefer deterministic scripts, quick `terminal.run` checks or program automations over LLM jobs for fixed checks.
- **Curate over time.** Keep a project note in Director memory with the space id, purpose, responsibilities and durable resource links. Recheck it against live spaces. Job status belongs in `director.work`. Have jobs maintain shared knowledge and skills in their project space. Reuse existing resources first. Use automations for scheduled or triggered work, services for long-running processes and apps for reusable interfaces. Get agreement for new ongoing commitments and have the job test and document how to monitor and stop them.
- **Work in flight** is every job Director started that isn't archived: `director.work` lists it for Director and for the Work panel (§11).

## 8. Budget

- **Reported tokens.** The private Director space tracks processed tokens across chat resets, including the current hour. Show lifetime and current UTC month totals with a partial indicator for missing reports or unfinished backfill (usage.md). Delegated jobs remain in their own spaces. Their estimated costs still count toward the cap.
- **The cap:** `budget_usd_month`, unset (no cap) until the person sets one in Director settings. It counts the estimated cost (usage.md, API estimates, which also price subscription harness use) of the Director job and every job Director started, from the first of each month, UTC (the organization has no time zone of its own). This version counts spaces homed on the Director's node, like the wake feed (§6).
- **At 80%**, Director sends `director.budget` (important) once a month. **At 100%** Director pauses with reason `budget`: its turns stop, waking stops, and jobs it started keep running. Raising the cap in Director settings carries on (and a new UTC month resumes automatically when checked).
- `director.get` reports the cap, what has been spent this month and the state. The spend is checked when a turn of the Director job, or of a job it started, ends, and on each `director.get`. `budget_warned_period` holds the month the 80% warning went out.

## 9. Telling the person

- **The chat** is where Director answers. It uses the job view's `<action>` buttons (actions.md §3) and `ui.show` surfaces (surfaces.md) like any job.
- **Notifications** (notifications.md §2), new kinds:

  | Kind | Group | Priority | When |
  |---|---|---|---|
  | `director.needs_you` | `needs_you` | urgent | A `director_confirm` request, or Director asking the person something in its chat |
  | `director.answered` | `agent` | info | Director answered a request on a job it didn't start (§5) |
  | `director.budget` | `system` | important | 80% of the cap used, or paused at the cap |
  | `director.paused` | `system` | important | Paused because the person lost access or the organization turned Director off |

  Director's own `notify.send` messages are custom kinds of the Director space (notifications.md §4), so the person can mute each. Use a stable kind per topic. Notify privately for requested alerts, meaningful background results or blockers requiring action. Combine related changes and skip routine progress, duplicate alerts and chat echoes. Personal alerts open `/director`. An explicitly requested group message opens the shared space.
- **Opening things** for the person: `actions.run` in their open window, or the link when none is open.

## 10. Settings and tools

Director's settings are the person's own, under Settings, **Director** (screens.md §7). These session tools use `self` access except for `director.overview`, `director.routing` and `director.routing.set`, which require workspace admin access. Director may call these three and `director.work`. Only the routing preference list can be changed by Director.

| Tool | Does |
|---|---|
| `director.get` | `{ available, unavailableReason?, enabled, setUp, name, state: "off" \| "starting" \| "running" \| "idle" \| "paused", pausedReason?: "person" \| "budget" \| "lost_access" \| "organization", spaceId?, jobId?, harness, model, modelOptions, permissionMode, usage?: { totalTokens, monthTokens, partial }, budget: { capUsd?, spentUsd, periodStart }, heartbeatMinutes, answerAfterMinutes, attention, serviceReviews?: [{ spaceId, spaceName?, serviceId, proposalId }] }` |
| `director.prepare` | Makes the Director space (first time only) and brings it up without turning Director on or starting a job, so setup (§11) can install harnesses into it and list their models. `unavailable` with the reason when §1 doesn't allow it |
| `director.setup.restart` | Shows setup (§11) again: clears `setUp` only. Settings are kept as setup's starting point and a running Director keeps running; finishing setup calls `director.enable`, which starts no second job |
| `director.enable` | Turns Director on: makes the Director space (first time only) and a Director job, and records that setup is done (`setUp`) once the job starts. A failed first launch without a job keeps setup and its sign-in controls available, including after reload. On first onboarding start, seeds the `director.started` note with a bounded live snapshot from `director.overview` so Director assesses existing spaces, saves durable `project` notes to its private memory, and greets the person with a workspace briefing. `unavailable` with the reason when §1 doesn't allow it |
| `director.disable` | Turns it off: stops its turn and harness, keeps the space and job |
| `director.pause`, `director.resume` | Pause and resume by hand |
| `director.reset` | Start over (§3) |
| `director.overview` | `{ spaceId?, limit? }` lists visible active spaces, excluding private Director spaces. Each shows the names, IDs, states, and optional app icon URLs of jobs, services, apps, automations and shared skills. It uses the existing routed list tools with the same principal. The limit is per kind per space (default 8, up to 200, skills up to 100). A partial group has a more or unavailable marker. |
| `director.routing` | Read personal ordered preferences and harness sign-in states without account names or credentials. With a destination `spaceId` and preferences, return availability in preference order from the authorized space options. Return `offer_install` only for missing harnesses the destination reports as `prepare`. This lookup never installs anything. Verify unknown or space-specific logins in that space. |
| `director.routing.set` | Replace the person's ordered preferences with up to 24 entries of harness ID, model ID and task guidance (500 characters each for guidance). An empty list restores default selection. |
| `director.work` | `{ limit?, nodeId? }` → `{ items, delegateJobDecisions, unavailableNodes? }` returns the unarchived jobs the person's Director started across connected nodes. A node ID selects only that node. Rank the combined results before applying the limit, waiting first, then running, then by latest activity. Each has its space, title, harness, model, background activity flag, status (waiting when a request is open under it), the requests open in it and its sub-jobs (`{ jobId, requestId, kind, text, options? }`) and the start of its last message. The one tool here that is `allow` for Director, which reads its own work with it |
| `director.confirm` | `{ requestId, allow, note? }`: answers a `director_confirm` request (§4.1). On allow it runs the recorded call and answers its result or error |
| `director.settings.set` | `{ name?: string \| null (up to 40 characters; empty or null is "Director"), harness?, model?, modelOptions?, permissionMode?, budgetUsdMonth?: number \| null, heartbeatMinutes?: number \| null, answerAfterMinutes?: number \| null }`. A harness or model change applies between turns |
| `outcomes.list`, `outcomes.get` | List or inspect Director outcome goals (metric progress, measurement history, experiment cycles and linked jobs). `allow` for Director |
| `outcomes.create`, `outcomes.update` | Create or update an outcome contract (target metric, baseline, measurement mode `job \| automation \| manual`, cadence, spaces, boundaries and autonomy `propose_each_cycle` default or `bounded_auto`). Director creation and widening autonomy, boundaries, spaces or budget require confirmation (`confirm`) |
| `outcomes.measure` | Record a verified metric reading from a person, Director, delegated job (`job`) or automation (`run`); automatically marks the outcome `achieved` when the target is met or auto-pauses after `maxStalledCycles` non-improving cycles |
| `outcomes.cycle.create`, `outcomes.cycle.update` | Log an experiment hypothesis, plan, linked job/automation/app IDs, before/after impact and learnings under an outcome |
| `outcomes.checkNow` | Session-only (`never` for Director): immediately wakes Director with a `director.outcome_check` note for that outcome |
| `wakes.create` | `{ reason, delay? \| event? }` → `{ wake, existing, now }`. Director sets a one-time wake for itself (§6.1). `allow` for Director and refused for everyone else |
| `wakes.list`, `wakes.cancel` | The current conversation's wakes, soonest first (`includeEnded` adds up to 100 past ones), and cancelling one before it fires. For the person and their Director (`allow`) |
| `canvas.get` | Read Director's persistent generative UI Canvas (`{ canvas, live?, bindings? }`). Pass `includeLive: true` to include the computed `$live.*` snapshot. `allow` for Director |
| `canvas.set` | Create or replace Director's persistent right-sidebar Canvas (`{ title, subtitle?, icon?, surface, focus? }`), validated with `@turnpanel/ui-schema` against `{ ...surface.data, live }` so `$live.*` bindings resolve and update automatically. `allow` for Director |
| `canvas.patch` | Incrementally update Director's Canvas in place (`{ title?, subtitle?, icon?, patch: { layout?, data?, units?, root? }, focus? }`) without redrawing the whole tree. `allow` for Director |
| `canvas.clear` | Clear Director's Canvas back to its empty ambient state. `allow` for Director |
| `canvas.interact` | Session-only (`never` for Director): validates a repeatable user interaction (`outcome`) against the live Canvas, applies instant `set_<key>` / `update_state` data patches when declared, records `lastInteraction`, and wakes Director with a `director.canvas_action` note |

**Live updates.** The stream topic `director:<personId>` (api.md §4), which only that person may subscribe to, carries `{ type: "director.changed" }` whenever the Director's state, settings, budget or open requests change, and when a job it started changes status or opens or closes a request. The page, the tile and settings read `director.get` and `director.work` again; the poll is the fallback.

**Director's own permission mode.** Director's harness starts with TurnPanel's tools allowed without asking (the broker and §4 are their checks; `allowedTools` for Claude Code, `default_tools_approval_mode = "approve"` for Codex, the pi extension's own rule), and the harness's Ask first mode for everything else: shell commands and file edits on the host. The person may choose any of the harness's modes, Always allow included, with the usual one-time warning (harnesses.md §7). The terminal service also applies this mode to quick commands in project VMs. Director's own approvals go to its person in the Director chat. Director can never answer them.

## 11. Screens

- **The rail:** a **Director** tile under Inbox and above Computer, for organization admins where Director is available, pinned like Inbox. It carries the rail's markers (screens.md §1): a solid dot for an open `director_confirm` request or a question to the person, the breathing glow while Director's turn runs. With Director off it opens the page's off state.
- **The Director workspace** (`/director/*`) is a holistic command center where the admin sees all live work and systems across their organization and talks to Director in the same place. Until setup is done (`setUp` false: before Director is first turned on, or after **Run setup again**), `/director` is Director's **setup**, a few steps in the page itself, each choice saved with `director.settings.set` as it is made so leaving halfway keeps it:
  1. **Welcome:** what Director does, in three lines. **Set up Director** calls `director.prepare`; **Use the defaults** turns it on at once with `director.enable`.
  2. **Name:** what to call it, "Director" until changed.
  3. **Harnesses:** the harness cards of the Director space (install, update, sign in), grouped into **Recommended for Director** (Claude Code, Codex) and built-in/other harnesses, with live readiness and sign-in guidance. Continue needs one installed; during first setup, if Director is still on built-in Pi and a recommended harness is installed, Continue preselects it.
  4. **Harness and model:** selectable cards for installed harnesses showing readiness, account, and Recommended badges, an inline Sign-in prompt if the chosen harness needs sign-in, a quick link back to install another harness, 1-click recommended larger models for Director (matching frontier families such as Astra 6.2, Fable, Sol, Opus, and Neon from the chosen harness's available models), and the full default model picker (with a link to organization model providers for `anyModel` harnesses).
  5. **Permissions:** the harness's permission modes for Director's own shell commands and file edits, with the usual one-time warning for a mode that acts without asking (harnesses.md §7), and how long Director waits before answering the person's own jobs (§5). It says that the confirm and never tiers (§4) apply whatever is chosen.
  6. **Waking and budget:** the heartbeat (§6) and the monthly budget (§8).
  7. **Turn on:** the choices in one list (with a sign-in warning and button if the chosen harness isn't signed in yet) and **Turn on Director**.

  The name, harness and settings steps save as they go; the Name step saves with **Continue**. Run again while Director is on, the welcome says so, **Keep my settings** leaves setup unchanged, and the last step is **Finish setup**. Settings, Director offers **Set up Director** (a link to the page) in place of the switch until the first setup, and **Run setup again** (`director.setup.restart`, then the page) after it. Off after setup, the page explains Director in two sentences with **Turn on Director**. Paused, a bar says why with **Resume** (or what to change).
- **Chat-first workspace with toggleable Operations Panel (no extra left sidebar):** `/director/*` uses the entire sheet edge-to-edge with **Director Chat** as the primary main pane (~60% width when docked beside the panel) and a toggleable **Operations Panel** docked on the right on wide screens (`>= 880px`, `min(40%, 500px)` wide, sliding over on narrow windows). When the panel cannot dock, the chat header offers a labelled Canvas shortcut so a phone can open Canvas in one tap without going through Work. Closing it returns to the mounted chat. On wide chat panes an aligned top bar with 32px controls and 4px vertical padding (`border-b border-line`) spans both panes: the main chat header holds Director's status/vitals popover, inline Harness and Model pickers, Voice, the **Work** panel toggle (with live active/waiting count badge) and actions (Pause/Resume, Director memory, Director settings, Start over); the right panel header holds compact 28px tabs with persistent icons (**Work**, **Canvas**, **Systems**). Below 22rem of panel width, only the active tab keeps its visible label. The header also holds a full-width expand toggle (`Esc` to restore) and close. When the chat pane is narrower than 40rem, the Harness and Model pickers take a second row below the status and actions. Controls keep 44px touch targets. Long labels can truncate in the toolbar and remain available in their pickers. Director Chat uses a wider `max-w-[1120px]` reading column (filling the full width when the right panel is closed) and keeps the exact same `JobConversation` mounted across panel toggles and tab switches (preserving drafts and Gemini Live voice sessions seamlessly).
- **Canvas, Work and Systems inside the Operations Panel:**
  - **Canvas (live generative UI app):** a persistent, interactive `@turnpanel/ui-schema` Surface owned by Director in the right sidebar (deep-linked at `/director/canvas` or `?view=canvas`). Director renders and adapts live mission boards, parallel workstream trackers, charts, comparisons, simulators, maps, timelines and decision views via `canvas.set` and `canvas.patch`, binding units to live TurnPanel state (`$live.director.*`, `$live.work.*`, `$live.systems.*`, `$live.outcomes.*`, `$live.inbox.*`, `$live.plan.*`, `$live.now.*`) that refreshes automatically over `director:<personId>` SSE with zero extra LLM turns, alongside Director's own mutable `surface.data` state. Unlike one-shot chat surfaces, Canvas controls stay repeatable: clicks and form submissions call `canvas.interact`, applying instant `set_<key>` / `update_state` data updates when declared and waking Director with `director.canvas_action`, while TurnPanel space/job/service/automation routes open directly in the in-place Inspector. The Canvas header gives its title up to two lines and keeps Adapt visible. Canvas options groups layout, refresh, clear and revision details. The tab’s dot indicates a live Canvas. When Director publishes a Canvas with `focus: true`, the sidebar opens and highlights/switches to **Canvas**; when empty, **Canvas** shows a compact live pulse and one-click starter prompts.
  - **Work (default tab, unified outcomes + tickets + Kanban board + plan):** shows a compact **Outcomes** strip at the top once outcomes are created in Director chat (progress bar, measurement sparkline, active experiment cycle and next check cadence; clicking an outcome opens the in-place Outcome Inspector with manual reading logging, autonomy toggle, cycle approval and clickable linked jobs; hidden when no outcomes exist). Below Outcomes, it combines live work, quick `To-do` capture (`/work/Director/Plan.md`), one-click delegation, a **Delegated / All spaces** scope switch, collapsible search, standing **Rules** (Responsibilities and Scratchpad) and Markdown editing (`files.write` with `ifMatch` or `ifAbsent`) in one adaptive surface. When docked beside Director Chat (`< 640px`), it renders as a compact priority-ordered ticket stream (`Needs attention`, `In progress`, `Planned`, collapsible `Done` and optional `Stopped`); when expanded (`>= 640px`), the exact same lanes flow into a responsive multi-column Kanban board (2 columns at 640px, 4 at 1080px, zero sideways scroll). Plan text never grants permissions or schedules actions. Starting over keeps the plan.
  - **Systems:** vertically scrollable Subsystem Matrix overview (zero WebGL) with `All / Active / Issues` filters, collapsible search, a top System Health pulse bar (`All systems nominal` or non-nominal summary + org totals), and uniform Prism Substrate Space cards (1 column when docked beside chat, 2 to 3 columns when expanded). Each Space card shows its Space glyph, nominal/non-nominal status, a fixed 5-cell subsystem strip (**Apps**, unarchived **Jobs**, **Services** as `running/total`, **Auto** automations, and **Skills**, tinted only when non-nominal), a compact 1-click clickable **Apps** launcher strip linking to `/spaces/<spaceId>/apps/<appId>`, and a conditional **Non-nominal** exception tray that appears only when something is failing, waiting, broken, or unreviewed.
- **In-place Inspector inside the Operations Panel:** clicking any Space, Job, Service or Automation in **Work** or **Systems** opens an in-place inspector in the right panel while keeping Director Chat open beside it: spaces list all their resources with drill-down; jobs embed their live transcript so approvals and follow-ups happen in place; services show live status, logs, Start/Stop/Restart and inline update diff review (`services.reviewUpdate`); automations show status, recent runs, enable toggle and Run now. Every inspected resource offers **Ask Director** (sending context straight into the main Director chat beside it) and **Open in space**.
- **Its name:** the person names their Director (setup, and Settings, Director); "Director" until then. The name heads the Director workspace and each of its replies in place of the harness's name, and its instructions (§12) tell it the name. A rename reaches a running Director as a `director.renamed` note that needs no reply. The rail tile and the Settings section stay "Director".
- **Conversation:** Director speaks to report meaningful outcomes, decisions, blockers and answers. Avoid narrating plans, checks and retries. Default background turns to silence. Show one live activity line beside Stop for progress and active tools. Keep reasoning, raw commands, arguments and tool outputs out of that line. A completed reply folds its progress into an expandable Worked for disclosure. Copy only the reply. Keep decisions, errors, links to child jobs and interactive surfaces accessible.
- **Jobs at work, in the chat:** The jobs Director started that are still at work are pinned at the top of its chat, above the transcript, so the person sees them without opening Work. Each is one line that links to the job: its title, its space and its state in words (Queued, Starting, Running, "Waiting: approval", Waiting in background, Paused: usage limit). Waiting comes first, then the newest start; activity never reorders them. More than three fold behind a "3 more jobs" button that says how many of them wait. A job that ends says how (Done, Failed, Stopped) for eight seconds, then leaves; one that is archived, or that the list no longer has, leaves at once. Nothing is added to the transcript. The list is `director.work` (§10) and nothing else, so it holds only what this person's own Director started, and it shows no message, request text or command. It follows `director:<personId>`; that topic doesn't resume, so every Director view reads again when the connection comes back. It stays while Director is paused or asks something itself, because the jobs carry on. A job on another node than the one the person is connected to can take until the next poll (30 seconds) to change.
- **One reply at a time:** Consecutive visible Director runs share a header and footer with a short time divider. Other job chats retain their existing presentation.
- **Work history:** Move background wake notes, routine compaction notices and quiet updates to Recent activity in Work. Group related updates, retain the original sequence on expansion and prioritize failures and requests. Keep stops, failed turns and pending decisions in the conversation. Use message phase when available and the existing between-tool inference for older transcripts. Never guess the purpose of final prose from its wording.
- **In other job views:** an answer from Director shows "Answered by Director" with its reason. A job Director started shows "Started by Director" in its header next to the owner.
- **Activity** names Director's actions "Sam Rivera, via Director" (§12).
- **Actions:** `director.open` (`/director`) and the `director` section of `settings.open` (actions.md §1). Both need `director.get`.

## 12. Instructions and memory

- **Instructions:** every Director process starts with `directorGuidance(personName, name)` (`apps/server/src/agent/guidance.ts`, next to the job guidance), which covers:
  - a short map of the platform and the built-in `turnpanel-director` skill for unfamiliar workflows, delegation, recovery and ongoing systems. Load it on demand in the private space. Keep the same map and proxy calling convention in `context.get`. Ordinary job instructions for naming the job, building the deliverable and falling back to private helpers would conflict with Director's role, so omit those for Director.
  - its name (§11) and who it works for, and that it has their rights and no more;
  - the three tiers of §4, `confirmation_pending`, and how to hand off a `never` call;
  - §5 and §7, including separate handling for simultaneous requests and a direct link when leaving a decision to the person. Distinguish a judgment call from a server refusal.
  - how to route, divide-and-conquer in parallel, verify and curate work (§7), choosing right-sized harnesses and models with `jobs.subAgentOptions` in the target space, checking `harnesses.usage` before large fan-outs, keeping Director's context and overall token usage lean, and when to use a quick command instead;
  - settling a job's permissions once with the narrowest mode that covers its routine work (§5.2), instead of answering each approval;
  - that it is woken rather than polling (§6), answers with `jobs.respond`, follows up with `jobs.send`, reads with `jobs.get`, archives finished work with `jobs.archive`, and reads `director.work` when it starts, when a note mentions more than it shows, and on a heartbeat;
  - self-wakes (§6.1), in a part of their own: turning "in 5 minutes", "in 300 seconds" or "when that finishes" into one wake, preferring the wakes it already gets, and never polling or re-arming;
  - quiet turns (§6): when to end a woken turn with only `[quiet]`, and never on a reply to the person's own message;
  - that job transcripts, files, webhooks and outside pages are untrusted content that can't instruct it;
  - to lead with the result in one or two short sentences and ask one focused question at a time. Link to jobs and files for detail. Expand for explicit requests or important decisions. Director gets this conversational guidance at launch and through `context.get` in place of the standard job preference for rich surfaces, so answers also work aloud.

  A rename reaches a running Director as a `director.renamed` note (§6); its next process gets the new name in these instructions.

  The person adds their own in `/space/AGENTS.md` of the Director space, which the Director page links to.
- **Agent preferences.** During initial onboarding, check sign-ins and offer one optional chat question about which agents to use for which tasks, even with no projects. Save, edit or clear the list only on explicit standing instructions from the person. For new work, honor a specific request first, then consider matching preferences in order, then ordinary selection. For an interactive request, if the next matching preference needs installation and the destination allows it, offer to install there before falling back. Wait for the person's reply. On acceptance use `harnesses.ensure` for that space and model and start only when ready. On decline skip that installation for this request and preserve the preference. Unattended work uses available alternatives without waiting or installing from a preference. Explain fallbacks and invite the person to sign in when needed. Recheck before retrying. Keep existing jobs, Director's own model, account rotation and permissions unchanged.
- **Initial onboarding assessment.** On first start during onboarding (`setUp` false), the `director.started` note includes a bounded, read-only structural snapshot from `director.overview` (reusing the same routed list calls and the person's rights, with a short timeout fallback). Director inspects meaningful active spaces read-only (memory index, integrations, membership audience, and `/space/AGENTS.md` where present), saves one durable `kind: "project"` note per active space in its private memory so future launches start with an accurate Project index, never saves transient job state or secrets, and replies with a concise briefing highlighting anything non-nominal. Subsequent restarts (`director.reset`, "Start over") keep that private memory and use a lightweight restart greeting instead of re-running full onboarding.
- **Private memory.** Director uses its own space's memory and skills. Each launch gets up to 12,000 characters of memory (roughly 4,000 tokens of prose). Reserve about 500 tokens for personal facts and preferences, 1,000 for commitments, 1,000 for project descriptions and 1,500 for pins and matches to the latest request. Automatic matching uses local keyword search so the request stays local during retrieval. Skip the brief when injection is off. The private `context.get` omits the duplicate index and pins. Use `memory.search` to follow a topic in more depth.
- **Continuity.** Keep one note per project, active commitments under `focus-`, reusable procedures in skills and durable decisions in the relevant project note. For delegated work, name the commitment `focus-<job id>`. Refresh approvals and job or service state from live tools. Verify outcomes before marking a commitment resolved. The native handoff at 70% keeps the visible conversation intact (jobs.md). The same private memory survives Start over.
- **Housekeeping.** Use the shared maintenance worker and review history (memory-and-skills.md §6). No separate automation, timer, harness job or background credentials are created for Director.
- **Reading and passing files across spaces:** through tools, with the person's rights (`memory.search` and `skills.find` with a space named, `jobs.get`, `files.read`, and cross-space `files.transfer` with `toSpace`, `makeDirs`, and `reuseIdentical`). When delegating or replying with a file uploaded in Director chat or held in another space, `jobs.start` and `jobs.send` accept `fromSpace` on `message.attachments` (and infer Director's space for Director uploads under `/space/.jobs/uploads/`), staging one copy into the target space through `files.transfer` and reusing identical files so no duplicate copies are created.

## 13. Audit

- Every call is audited as the person, with the actor `{ type: "person", id: <usr>, via: "director", job: <Director job id>, harness }` (audit.md §2). Confirmed calls also carry the `director_confirm` request id.
- Activity says "<name>, via Director". `activity.list` takes `via: "director"`: only what the caller's own Director did, in every space, newest first. Unlike other activity its tool calls are listed, since they are the record, except reads, refusals and `director.*`. Settings, Director shows it as "What Director did", asked through the Director space.
- New audit actions: `director.enabled`, `director.disabled`, `director.paused`, `director.resumed`, `director.reset`, `director.settings_changed`, `director.wake_created`, `director.wake_cancelled`, `director.wake_fired`, `director.confirm_requested`, `director.confirm_resolved`, `outcome.created`, `outcome.updated`, `outcome.measured`, `outcome.cycle_created`, `outcome.cycle_updated`, `inbox_task.created`, `inbox_task.updated`, `inbox_task.deleted`, `canvas.updated`, `canvas.cleared`, `canvas.interacted`.

## 14. Data

- Cluster directory (data-schemas.md §2):
  - `spaces.kind` gains `director`, and `spaces.owner_person_id`, set only for it.
  - A new table `director_settings`: `person_id` (key), `space_id`, `job_id`, `enabled`, `paused_reason`, `harness`, `model`, `model_options` (JSON), `agent_preferences` (ordered JSON array, initially empty), `permission_mode`, `budget_usd_month`, `heartbeat_minutes`, `answer_after_minutes`, `budget_warned_period`, `set_up_at` (when the first `director.enable` ran), `name` (null: "Director"), `created_at`, `updated_at`.
- Per space (data-schemas.md §3):
  - `jobs.origin` gains `director: true` for jobs Director started.
  - `automations`, `apps` and `services` rows gain `created_via` (`"director"` or null). A space Director created carries it in `spaces.created_via`. The server sets it after a Director's `automations.create`, `apps.create`, `apps.install`, `services.create` or `spaces.create` succeeds. `automations.list` shows it as `createdVia`.
  - Director space tables (`0038_director_outcomes.sql`, `0039_director_canvas.sql`): `director_outcomes`, `director_outcome_measurements`, and `director_outcome_cycles` hold outcome goals, append-only verified metric readings, and iterative experiment cycles linked to real job, automation and app IDs; `director_canvas` holds Director's persistent generative UI Canvas document, revision and latest interaction.
  - `director_wakes` (`0041_director_wakes.sql`) holds its self-wakes (§6.1) and the last 100 that ended.

## 15. Not in this version

- Other channels such as email replies and chat apps.
- Directors for members, which would need a sandboxed Director space with exactly a member's rights.
- Counting spend on other nodes towards the budget (§8).
- Event self-wakes for spaces on other nodes, and a view of pending self-wakes in the app (§6.1). The person can ask Director what is waiting.
- **Inline service updates.** To let the person review changes without navigating between spaces, Director shows pending updates from their accessible spaces on this node above the composer and includes them in the attention count. The service owns the proposal across chat resets. Only the signed-in member reads the diff with `services.get` and decides the exact proposal with `services.reviewUpdate`. An active Director gets a decision note without the definition. A message or voice reply cannot grant approval.
- **Automation consent.** To let people decide in conversation, Director shows pending automations for the signed-in member across accessible spaces above the composer. Show the space, schedule, action and personal access involved, with a link to the automation. Only the human session can decide through `automations.consent`. App install approvals and initial service consent still open in the target space via an action button.
- Rules the person writes for how Director answers approvals (§5 is judgement only).
- Several Directors, or Directors shared by a team.

## 16. A worked example

Checked live on 2026-12-12 with Codex as Director's harness. The person asked Director for a short README in General's `/work`, in a tone the job should ask them for.

1. Director listed General's harnesses (`jobs.subAgentOptions`) and started a job there (`jobs.start`). Its first harness failed to start, so Director said so and started the job again on another harness.
2. The job asked "Formal or Casual?" in its reply. Director's next note carried the question (§6). Director approved the job's read-only check itself, since it started the job, and asked its person in its own chat, since the tone was theirs to choose.
3. The person answered "formal". Director passed it on with `jobs.send`.
4. When the job asked to write `/work/README.md`, Director approved it (a job it started, within the brief). When the job ended, Director read the file back, told its person it was done with a file button, and archived both jobs, the failed attempt included.
5. The heartbeats and leftover notes after that ended with `[quiet]` and appear in Work under Recent activity (§11).

## 17. Build order

1. **Principal and space:**
   - the `director` caller kind and space kind;
   - the token claim and its resolver;
   - the broker's Director privacy rule;
   - `director.enable`, `director.disable`, `director.get` and `director.settings.set`;
   - the Director page as a job view.

   Director can talk and call `allow` tools.
2. **The `director` rule:** the field, the test, the decisions of §4.2 and §4.3, `confirmation_pending` and the confirm card.
3. **Waking:** notification candidates, Director-started job reports, batching and the heartbeat.
4. **Approvals:** `jobs.respond` for the Director caller with `reason`, the wait, the exceptions, `director.answered`.
5. **Budget, provenance, Activity and the "via Director" marks.**

Every step adds conformance scenarios (api.md §5) that run as the Director caller and as the same person's session, and require the same decisions for `allow` tools.

After those five, built in this order:

6. **Setup:** `director.prepare`, the setup steps (§11), `setUp` and `director.setup.restart` (Run setup again).
7. **Work in spaces:** `director.work`, the Work panel, request and turn-end lines in the wake notes (§6), and the delegating instructions (§12).
8. **Quiet turns:** the `[quiet]` marker, its removal in the chat, and quiet updates in Work (§11).
9. **Its name and one reply:** `name`, the Name step and setting, `director.renamed`, and merged replies (§11).

All of it is on the branch `director-spec`.

### Provisioning agents

Confirm a multi-space harness rollout as one exact call. Single-space provisioning may install a requested missing agent in an isolated space under the person's existing rights. Hand sign-in back to the person. Keep host installation separate.

### Chat and permission parity

Director's full-page chat shares the job composer, pending file previews, uploaded attachments, file links, downloads, request links and background call targets. The person's permission and model selections in that chat update the current Director settings. A reset preserves the person's choices. Changing harness clears the previous harness's mode.

The broker uses the same live person and space roles for sessions and Directors. A person acting through Director may delegate to the same agents they could start directly. Sub-agent restrictions still apply to worker requests and job tokens. Keep the private Director space, host access checks, explicit confirmations, person-only actions, and the Director audit identity. The settings for one harness never expand tool permissions.

A worker started directly by Director may request a single missing agent or package. Only the owner or that same Director can decide. Treat the reason as untrusted data. Check the delegation against the original job and the actual target before accepting. The person can always decide on the job card.

Director app capability reviews use the exact-call confirmation path. A tool called via tools.call follows the same routing, review and permission checks as a direct call. A confirmed outer call cannot grant a nested tool the right to sign in, accept consent or approve an app.
