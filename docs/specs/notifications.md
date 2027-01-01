# Notifications

How TurnPanel tells a person something happened when they aren't looking at it: a job needs them, an automation failed, a model finished downloading.

For `job.failed` with a provider error, use the same safe guidance as the transcript before storing or delivering notifications. Older or remote events can contain raw provider responses. Inbox also replaces previously stored HTTP failure bodies with safe guidance, including in tooltips.

## 1. The model

A **notification** is for one person, names the **kind** it is, has a **priority**, and is delivered on the channels that person's rules choose for that kind and priority (decided 2026-11-19, ticket #195).

```ts
interface Notification {
  id: string;                    // ntf_
  person: PersonRef;
  kind: string;                  // "automation.failed", or "custom:<spaceId>:<slug>" for one an agent declared
  type: NotificationType;        // the kind's group (section 2), for settings, batching and space mutes
  priority: "info" | "important" | "urgent";
  space?: SpaceRef;
  title: string;                 // one line, no emoji
  body?: string;
  link?: { route: string };      // where clicking it goes: a job, an automation run, a settings page
  source: { kind: "job" | "automation" | "app" | "system" | "agent"; id?: string };
  request?: {                    // something the inbox can answer (section 3a)
    kind: "approval" | "question" | "input"; jobId: string; requestId: string;
    summary?: string;            // the command, file or title asked about
    options: ApprovalOption[];   // an approval's options; empty for questions, input and plans
  };
  createdAt: string; readAt?: string;
}
```

One registry owns the kinds: `NOTIFICATION_KINDS` in `packages/api/src/tools/notifications.ts` lists every kind TurnPanel sends, each with a label, a group and a default priority. A sender must name one of them; `NotificationService.send` refuses a kind it doesn't know. Agents declare their own kinds through `notify.send` (section 4); those are stored per space in `notification_kinds` and belong to the `agent` group. `notifications.kinds` lists both, for Settings and for agents.

## 2. Groups, kinds and defaults

Kinds fall into these groups:

| Group | Kinds |
|---|---|
| `needs_you` | `job.needs_approval`, `job.question`, `job.input`, `job.browser_handoff`, `automation.needs_approval`, `director.needs_you` (all urgent) |
| `job_finished` | `job.failed`, `job.usage_paused` (important), `automation.finished` (info) |
| `automation_failed` | `automation.failed` (important), `service.failed` (important: a service stopped restarting, services.md §7) |
| `mention` | none yet |
| `agent` | the custom kinds agents declare with `notify.send`, at the priority they give, and `director.answered` (info, director.md §5) |
| `access` | `job.taken_over`, `automation.consent`, `automation.blocked`, `service.update_requested` (important) |
| `integration` | `integration.needs_sign_in`, `integration.failing` (important) |
| `system` | `job.account` (important), `system.health` (urgent), `system.backups` (important), `system.update` (info), `director.budget` and `director.paused` (important); admins only, except `job.account` |
| `security` | `security.account` (urgent): email can't be turned off |

A sender may raise or lower one notification's priority from its kind's default (an automation could send `automation.failed` at urgent). Space admins can mute a group for a whole space (for example a noisy automation's `agent` notifications).

### 2a. Priorities

| Priority | Meant for | Inbox | Push | Email |
|---|---|---|---|---|
| `info` | Something finished or changed; read it when convenient | ✔ | | |
| `important` | Something went wrong or should be looked at today | ✔ | ✔ | |
| `urgent` | Someone or something is waiting on the person, or a critical fault | ✔ | ✔ | ✔ (`needs_you` after 30 min unanswered) |

These are the defaults. Everything that is on reaches the inbox; email only goes out for urgent notifications unless the person asks for more.

### 2b. Rules

A person's choices are **rules**: `{ kind, priority, enabled, push, email }`, where `kind` is a kind's identifier or `*` for every kind and `priority` is one priority or `*`. The most specific rule that matches decides, in this order: the kind at this priority, the kind at any priority, any kind at this priority, any kind at any priority, then the defaults above. A rule that is off means the notification isn't created at all (no inbox entry, push or email). Security email is always on.

For example "every urgent automation failure by email and push" is `{ kind: "automation.failed", priority: "urgent", enabled: true, push: true, email: true }`, and "no push for anything info" is `{ kind: "*", priority: "info", enabled: true, push: false, email: false }`.

People change rules in Settings, Notifications, and agents can change them for the person they work for when that person asks (`notifications.preferences.set` is exposed to jobs; the call is audited as `tool.called` with the rule). An agent can't change anyone else's rules.

## 3. Channels

- **In app:** the inboxes (section 3a), from the `workspace:notifications` stream topic (api.md §4). Read state syncs across a person's devices.
- **Pop-ups** (decided 2026-11-16): a new `needs_you` also pops up in the corner with an Open button that goes to the request, unless the person is already on that job's page. On `/director`, the app hides approval pop-ups, including any already visible. On leaving, it shows the latest still-unread approvals within the usual pop-up limit, skipping resolved requests and the job being viewed. Questions, handoffs, inbox entries and other delivery channels keep their usual rules. The pop-up closes after 10 seconds. The countdown pauses while the pointer is over the pop-up or focus is inside it, then resumes with the time remaining. It goes only to people who may answer (section 4), so another person's job never pops up for a space admin. A person can turn pop-ups off in their profile (`notifications.preferences.set` with `popups`); the inbox still gets the notification. An approval the job's mode answers by itself (Always allow, Allow edits; harnesses.md §7) sends nothing, on any channel: the job service says so as the request is published, and the notification goes out only if that answer fails and the approval waits for a person.
- **Push:** Web Push (VAPID) to every browser, PWA and desktop shell the person enabled it on. The organization's VAPID key pair is generated at setup and kept as an organization secret. The desktop shell shows push as native notifications. Subscriptions are per device, listed in the profile, and removed when the push service reports them gone (fixing v1's never-called unsubscribe).
- **Email:** through the organization's mail transport, the setting `mail_transport` (config-and-air-gap.md §1): `smtp`, the organization's SMTP (identity.md §5), by default; or `turnpanel` (decided 2026-11-11, set by TurnPanel Cloud, cloud.md §10), the TurnPanel add-on's mail bridge (addon.md §9a), which sends as the connected account when the add-on lists `mail`. Both sit behind one sender, `send({ to, subject, text })` (`apps/server/src/notifications/smtp.ts`, chosen in `mail.ts`), which invitations, notifications and Settings' test email use; each says its kind (`invitation`, `notification`, `test`, and `sign_in_code` for sign-in codes, identity.md §3.2) for the bridge, and an invitation's replies go to the admin who sent it. Without SMTP, or with the bridge unavailable (no add-on or no `mail` feature, no account, air-gapped mode), email is off and the profile says why; the bridge's refusals (an allowance used up until a time, an address it won't send to, a computer that isn't a Cloud computer) come back in those words, and Health's `workspace.mail` reports the bridge (health.md §1). Emails are batched: at most one per group per 15 minutes per person.
- **Push contents:** title, a short body only for TurnPanel's own system notices, and the priority. Job text, tool output and file names never go into a push payload, since push services see it; the click opens TurnPanel, which loads the rest after sign-in.

The default email subjects, responsive HTML layouts and plain-text alternatives live in `apps/server/src/notifications/email-templates.ts`. The
invitation, account-code, mail test and notification senders use the same functions as the Email templates app in
the Development space. The app supplies fictional data for every notification type, a batch, and the invitation
variants. The app sources are in `examples/email-templates/`. To update the app, copy those files and the
template module into the app directory, set its manifest icon to `icon.svg`, run the preview checks, and
reinstall. SMTP sends both MIME parts and embeds the TurnPanel image as an inline attachment. The TurnPanel
mail bridge receives the HTML alternative when it advertises `mail-html` (addon.md §9a).

### 3a. Inboxes

The in-app channel is an **inbox** (screens.md §1 and §2):

- **The inbox on the rail:** an Inbox tile at the top of the rail, above the spaces, opens `/inbox`, every notification the person has across their spaces. Its icon glows red while anything is unread. Its tooltip and accessible name carry the unread and urgent counts. It replaces the bell that was in the title bar.
- **A space's inbox:** Inbox is the first page in each space's toolbar (`/spaces/<id>/inbox`), showing only that person's notifications about that space, with a glowing red icon while unread. The tooltip and accessible name carry the counts to keep the adjacent icon clear.
- Both filter by unread and by priority, mark one or all read (all in the space, for a space's inbox), and open a notification's link.
- **How the redesigned inbox looks:** `/inbox` and `/spaces/<id>/inbox` open with a 3-tile summary strip (**Waiting on you**, **Action board**, **Unread updates**) and a clean view switcher (**Overview**, **Action board**, **Notifications**). Unread waiting approvals and questions are pinned first under **Needs your response** as warm-tinted cards so urgent requests are never buried under routine activity. Remaining notifications sit under day headings (Today, Yesterday, the weekday within a week, then Earlier) inside flat Prism Substrate `bg-well` grouped lists. Each row starts with a kind icon tile in its outcome hue with an unread dot on its corner; read rows go quiet. On hover an unread row offers Mark read. Priority is a dropdown beside the All and Unread switch.
- **Action board (Kanban backlog for the person, §3b):** Director, jobs or the person can collect items requiring the person's decision, feedback, input or review onto a 4-column Kanban board (**Needs action**, **Backlog**, **In progress**, **Done**) backed by `inbox.tasks.*` (`inbox_tasks` in the cluster directory). Cards support drag-and-drop between columns, kind filtering, space/job links, and inline responses. When the person submits a response or marks a Director-created card done, TurnPanel wakes their Director with a `director.inbox_task_resolved` system note carrying their response so Director acts immediately. Live updates ride the `workspace:notifications` topic (`inbox.tasks.changed`).
- **Answering from the inbox:** an unread approval shows what it asks about (`request.summary`) and its options; choosing one calls `jobs.respond` as the person, with the same rules as the job's own card, and marks it read. A deny option that takes feedback also offers "Deny with a note", which sends the note as the answer. Questions and input requests have an Answer link to the job. A plan is never approved from the inbox. When a request is answered anywhere, its notifications are marked read for everyone they went to.
- **Review destinations.** `inbox.tasks.pending` returns up to 200 unresolved Needs action items for the signed-in person per page, with only task ID, kind and accessible space ID or null. Follow `next` as `cursor` until null. The immutable task ID orders pages independently of board edits. When a linked card is outside the visible page, `inbox.tasks.list({taskId})` retrieves it under the same person and space checks. Opening a card never moves it or submits a response.
- The palette opens both: "Inbox" (`inbox.all`) and "Space inbox" (`inbox.open`), actions.md.
- The badges come from `notifications.counts` (unread and urgent, in all and per space), refreshed from the stream.

## 4. Who receives what

Successful job turns send no automatic notification on any channel (ticket #212). Job failures and requests for input, approval or handoff still use their existing channels. Explicit `notify.send` messages and an automation's own configured run notifications follow their own delivery rules. Existing completion notices remain in the inbox until normal expiry. Upgrading clears their queued deliveries and removes rules for the retired kind.

- Job notifications go to the job's participants (its creator and anyone added), and `needs_you` only to people who may answer (jobs.md §4): the owner, or the space's admins only for a job that runs as the space. The rail's needs-attention count uses the same rule, so an admin's count leaves out other people's jobs.
- Automations notify their owner; space automations notify the space's admins.
- `notify.send` (the registry tool, api.md §7) must name its kind with `id` (a slug such as `deploy.finished`, the same one each time for the same kind of news) and may give a `label` for Settings and a `priority` (default `info`). The first use declares the kind in that space as `custom:<spaceId>:<slug>`, so people can turn it off like any other. It sends to the caller's person by default. A private notification from Director opens `/director`, including when sent in a project space. Director messages addressed to other members or roles open the destination space because its recipients cannot open the sender's private conversation. The agent decides the audience: `to: PersonRef[]` names people, each of whom must be a member of the space, and `roles: ("viewer" | "member" | "admin")[]` reaches everyone with those roles in the space (workspace admins count as its admins); both may be given and each person gets one notification. It is rate limited (10 per minute per job or run). Apps need `tools:notify` (apps.md §3).
- **Consent notices** (an automation that runs as someone was changed, so it waits for their approval again; automations.md §4) link to the card in the job whose call asked for it when that request is still open (`/spaces/<id>/jobs/<job>?request=<requestId>`, which scrolls to the card and rings it, screens.md), and to the automation's page otherwise.
- Nobody receives notifications about spaces they can't access, and losing access removes them.

## 5. Quiet hours and focus

A person can set quiet hours: push and email wait until they end, except `security`. In-app notifications still arrive.

## 6. Data

`notifications`, `notification_kinds` (custom kinds), `notification_rules`, `push_subscriptions`, `notification_deliveries` (pending and sent push and email, so quiet hours, the 30 minute wait and the 15 minute batching survive a restart) and `inbox_tasks` (each person's Kanban action backlog for decisions, feedback, input and reviews) live in the cluster directory, keyed by person, so a person sees one feed and board across spaces and nodes. Notifications older than 90 days are deleted; read state is kept with them.

## 7. Audit

Sending is not audited per notification (it's a consequence of an audited action). `notify.send` calls are recorded as `tool.called`; push subscription changes as `push.subscribed` and `push.unsubscribed`.

## 8. From v1

v1's preference categories become rules (`*` priority) for every kind in the groups they map to: `chatEvents` → `job_finished` and `needs_you`, `backgroundTasks` → `system`, `apiWarnings` → `system`, `skillUpdates` and `appUpdates` → `system`, `silent` and `other` → `agent`. Existing Web Push subscriptions are not migrated (their keys belong to v1's VAPID pair); the profile asks each device to enable push again.

Usage limits emit one combined `usage_paused` notice for an owning job tree, also used for the person's notification. Usage-coded turn endings do not emit failure notifications, and account exhaustion during automatic continuation defers to this tree notification. The notice counts paused descendants after the owning process settles its in-flight agents. Claude's task notifications for known agents stay out of the parent transcript; notifications internal to Claude's own process cannot be removed from its private transcript by TurnPanel.
