# Job events

One format for everything a job produces, whichever harness runs it. The job view, transcripts, MCP resources, Activity, notifications, redaction and usage reporting all read this format and nothing else. Harness adapters are the only code that knows a harness's own output format.

Provider failures keep the code `provider_error`. Pi emits fixed guidance for rejected access, throttling, temporary service failures or other request failures. Never echo the upstream body, credentials or paths. This distinction changes presentation only, preserving agent sign-in, usage pauses and retries.

## 1. The envelope

```ts
interface JobEvent {
  id: string;          // evt_<ulid>
  jobId: string;       // job_<ulid>
  spaceId: string;     // spc_<ulid>
  seq: number;         // 1, 2, 3… per job, no gaps, assigned by the server on ingest
  at: string;          // ISO time the server ingested it
  turnId?: string;     // which turn it belongs to (absent for job-level events)
  kind: JobEventKind;  // §2
  data: unknown;       // shape fixed per kind (§2)
}
```

- **`seq` is the order.** Clients resume a stream with "events after seq N" and never need timestamps to order anything.
- **Events are immutable.** A later event can supersede an earlier one (a final message after its deltas, an approval's resolution after its request, a `history.rewound` over the turns it replaces), but nothing is edited in place. Superseded events stay in storage and in `jobs.get`; the transcript view and search leave them out.
- **Redaction happens before `seq` is assigned** (§5): nothing unredacted is stored or sent.

## 2. Kinds

### Job level

| Kind | Data |
|---|---|
| `job.created` | `{ harness, model, modelOptions?, createdBy: PersonRef \| AutomationRef \| KeyRef, title?, parentJobId?, forkedFrom?: { jobId, messageId? }, origin?: { kind: "harness_subagent", callId? } \| { kind: "app", appId }, temporary?: true, spawnedBy?: "unknown" }`: `forkedFrom` is set when the job was forked from another job's history (jobs.md §5b); `origin` when the parent's harness ran this job as its own sub-agent, `callId` being the parent's call that ran it (jobs.md section 3, "Built-in sub-agents"), or `{ kind: "app", appId }` when an app started it through `jobs.start`, set by the server from the caller; `temporary` when the job archives itself once settled (jobs.md section 3, "Temporary jobs"); `notifyParent?: "all" \| "final" \| "none"` and `wakeParent?: boolean` when `jobs.start` gave them for a sub-job (jobs.md, "Helpers report back"); `spawnedBy: "unknown"` when a job token started it while several harness sub-agents of that job ran and the calling conversation could not be identified, so it was attached to the token's job (jobs.md section 3, ticket #138) |
| `job.status` | `{ status: JobStatus, reason?: string }` (statuses in jobs.md §2) |
| `job.title` | `{ title }` |
| `job.model` | `{ from, to, options?, by: PersonRef }`: `options` are the harness model's options chosen with it (harnesses.md section 3, Models) |
| `job.permission_mode` | `{ from?, to, label, fromLabel?, by: PersonRef, byName?, applies: "now" \| "next_turn" }`: the mode changed through `jobs.setPermissionMode` (harnesses.md §7); `label` and `fromLabel` are the new and old modes' names and `byName` the person's name when it changed, so the transcript can say "Permission mode changed to Never ask by Sam Rivera". Its Details show those names, who changed it and when it applies, never the ids |
| `job.harness` | `{ from, to, label, model?, permissionMode, by: PersonRef }`: the owner switched the job to another harness (jobs.md section 5c); `label` is the new harness's name for the transcript line, and `model` and `permissionMode` are what it starts on. Its next process picks the conversation up from the transcript |
| `job.owner` | `{ from, to: PersonRef, by: PersonRef, fromName?, toName? }`: someone took the job over (jobs.md section 9, "Taking over a job"); `from` is the previous owner's id (or `space`), and the names are as they were, for the transcript line "Taken over by Sam Rivera" |
| `job.archived` / `job.unarchived` | `{ by }`; `job.archived` also carries `reason: "temporary"` when a temporary job archived itself, and `withJobId` when the job was archived along with that job, as its sub-agent (jobs.md section 5) |

### Turns and messages

| Kind | Data |
|---|---|
| `turn.started` | `{ by: PersonRef \| AutomationRef \| KeyRef, messageId }`: `messageId` is the `message.user` that follows. A turn the harness started by itself (jobs.md section 3, "Turns a harness starts by itself") has no such message, and `by` is whoever started the job's latest turn before it |
| `message.user` | `{ messageId, text, attachments: Attachment[] }` |
| `message.delta` | `{ messageId, text }`: appended assistant text, streamed |
| `message.assistant` | `{ messageId, text, phase? }` supersedes its deltas. Use `commentary` for text leading into a tool call and `final` for the reply. Older events may omit the phase. |
| `thinking.delta` | `{ messageId, text }` |
| `thinking` | `{ messageId, text, hidden?: boolean }`: complete; `hidden` when the harness reports thinking that it doesn't reveal |
| `turn.ended` | `{ outcome: "done" \| "stopped" \| "failed" \| "interrupted", error?: JobError }`. Codex sandbox configuration failures use `space_sandbox_unavailable` or `host_sandbox_unavailable`, with `retryable: false` (harnesses.md, "Codex Linux sandbox capability") |
| `steer.user` | `{ messageId, text, attachments?: Attachment[] }`: a message sent while a turn was running, where the harness supports steering; `attachments` are the files sent with it, shown with the message as on `message.user` (ticket #223) |
| `turn.suggestions` | `{ suggestions: string[] }`: what the harness predicts the person might reply next, most likely first, recorded after the `turn.ended` of the turn in `turnId` (decided 2026-11-03, ticket #72). Only a harness's own suggestions: TurnPanel makes none up with a model call of its own. It is fresh until another turn starts, a message arrives or the job asks something; the composer offers it (screens.md section 2, "Suggested replies"). Not a transcript message: it isn't searched or copied into a fork |
| `history.rewound` | `{ fromMessageId, reason: "edit" \| "retry" \| "delete", by }`: the conversation continues from before the user message `fromMessageId`. Every event from that message's `turn.started` up to this event is superseded |
| `message.feedback` | `{ messageId, rating: "up" \| "down" \| "none", by: PersonRef }`: a thumb on an assistant message; the latest rating per person and message wins |

### Agent system notes (ticket #173)

`system.note` carries `{ noteId, kind, summary, agentText, details?, helper?, input?, messageId? }`. `noteId` is a stable
identity for delivery and harness echoes; `kind` names the change (`github.changed`, `usage.resumed`, `voice.spoken`,
`space.restarted`, `helper.reported`, or another named system change). `summary` is a short human sentence;
`agentText` is the instruction delivered to the harness, hidden under Details in the job view.

A later note with the same identity and `input: "turn" | "steer"` plus `messageId` is the immutable
receipt that it was sent as a harness input. `input: "context"` accompanies an existing input and adds no
harness ordinal. Rewind, fork and Retry count turn/steer receipts alongside person messages, including legacy
injections read back as receipts. Forks preserve these system rows and receipts without person attribution.

Text-only harnesses receive a `turnpanel-system-note` envelope containing the same identity, kind and
summary. Echoes match on that identity and do not add a person message or a second status row. Native
helper notifications, account-switch notices and permission-mode events retain their existing structured
contracts and render as status rows too. Consecutive notes of a kind share a row, with the latest timestamp
and update count; consecutive helper reports share a count and expandable individual reports.

The reader recognises known whole legacy `[System: ...]` turns and the old usage/restart continuations without
rewriting immutable events. Conversation search excludes system injections, including legacy logs, and
system notes alone do not update the job's unread activity timestamp. System notes are not copied into
forks as messages from the person. Harness reconstruction retains their agent instructions.

### Tools

| Kind | Data |
|---|---|
| `tool.started` | `{ callId, name, title, category, input, locations?: Location[], childJobId? }`: `childJobId` names the job a harness's own sub-agent run by this call is recorded in (jobs.md section 3) |
| `tool.output` | `{ callId, text }`: streamed output (a command's stdout, for example) |
| `tool.ended` | `{ callId, status: "ok" \| "error" \| "cancelled", summary?, output?: OutputRef, diff?: FileDiff[], childJobId?, result?: McpToolResult }`: `childJobId` as on `tool.started`, for a sub-agent known only once the call ended (Codex's spawn); `result` is an MCP tool's result as its server returned it, kept only when it says more than its text (below) |
| `tool.progress` | `{ callId, message?, progress?, total? }`: how far a running call has got, as its MCP server reported it (`notifications/progress`); the latest wins. Codex passes on the message only; an integration's server is heard by TurnPanel itself (integrations.md section 4) |

`category` is one of `read`, `edit`, `delete`, `move`, `search`, `execute`, `fetch`, `browser`, `think`, `turnpanel` (a registry tool), `other`. The job view chooses icons and grouping from it; nothing decides access from it.

Large output isn't put in the event: `OutputRef` points to a blob in the space's event store (`{ blobId, bytes, truncatedPreview }`), fetched on demand.

**MCP results** (decided 2026-11-03, ticket #68). `McpToolResult` is `{ content: ContentBlock[], structuredContent?, isError?, server?, outputSchema?, uiResourceUri? }`, read with the helpers in `packages/api/src/mcp.ts` (one reader for the server and the job view). Content blocks are kept as the server sent them, so a block of a type TurnPanel doesn't know yet survives and is shown by its type with the raw block one click away, never dropped. Base64 data past 512 KB for the whole result is replaced by `omittedBytes` (`capMcpResult`). Adapters attach `result` only when a block isn't plain text, carries annotations, or there is structured content (`richMcpResult`); plain text stays the call's `tool.output`. The job view shows structured content as labelled fields and tables (titles from the output schema where the harness passes it), with the raw JSON a click away; text, images (PNG, JPEG, GIF, WebP, AVIF, BMP; never SVG), audio, embedded resources and resource links as themselves; blocks whose `audience` is only the assistant folded away; higher `priority` first; and an `isError` result says so. A TurnPanel tool's JSON answer is shown as fields the same way.

### People in the loop

| Kind | Data |
|---|---|
| `approval.requested` | `{ approvalId, callId?, title, detail, options: ApprovalOption[], forPerson?: PersonRef, expiresAt?, plan?: true, action?, command?, cwd?, path?, diff?: FileDiff[], arguments? }` (`plan`: the harness asks to leave planning and carry out a plan, which `detail` holds in markdown; the rest below) |
| `approval.resolved` | `{ approvalId, optionId, by: PersonRef \| "timeout" \| "cancelled", feedback?, auto?, director? }` (`director: { jobId, reason }` when the person's Director answered, director.md §5; `question.answered` carries the same) (`feedback`: the note the person sent with a denial; `auto`: TurnPanel allowed it itself under the job's Always allow or Allow edits on a harness with no native flag for it, harnesses.md §7, and `by` is whoever chose that mode; its row says "Auto-allowed") |
| `question.asked` | `{ questionId, text, choices?: string[], allowFreeText: boolean, header?, choiceDescriptions?: string[], multiSelect?: true, groupId? }` (`header`: a short label; `choiceDescriptions`: one line per choice, in order; `multiSelect`: several choices may be picked, and the answer is them joined with ", "; `groupId`: shared by questions the harness asked together, which are answered together) |
| `question.answered` | `{ questionId, answer, by: PersonRef \| "cancelled", declined?: true }` (`declined`: the person replied in the chat instead; jobs.md §4) |
| `elicitation.requested` | `{ elicitationId, server, message, mode: "form" \| "url", requestedSchema?, url?, callId?, title? }`: an MCP server asked the person for input (MCP elicitation), passed on by the harness or asked by TurnPanel for an integration's server (integrations.md section 4). `requestedSchema` is the server's form as sent, read with `elicitationFields`; `url` is a page to open outside TurnPanel |
| `elicitation.resolved` | `{ elicitationId, action: "accept" \| "decline" \| "cancel", content?, by: PersonRef \| "cancelled", declined?: true }`: `content` only for an accepted form, checked against it (`validateElicitation`) before the server gets it; `declined` as for questions |
| `request.pending` | `{ requestId, request: RequestSubject }`: a call in this job (`apps.install`, `automations.create`, `automations.update`) left a decision for a person to make elsewhere in the app, and the job's chat shows it where the call is |
| `request.resolved` | `{ requestId, outcome: "approved" \| "declined" \| "dismissed" \| "superseded", by: PersonRef \| "system" }` |

**What an approval asks** (decided 2026-11-04, ticket #80). `title` is a short sentence-case heading saying what kind of thing is asked ("Run a command", "Edit a file", "Use turnpanel: apps_list"), never the raw request. Adapters that can tell give the rest in parts: `action` (`command`, `edit`, `write`, `delete`, `read`, `tool`, `fetch`, `search`, `other`), `command` (the exact command, newlines and indentation kept; for a fetch or search, the address or terms), `cwd` (the folder it runs in), `path` (the file), `diff` (an edit's change) and `arguments` (a tool's arguments as pretty JSON). When any is given, `detail` holds only what the harness said beyond them (its reason), so nothing is shown twice. The request panel shows the command and arguments in a code block, the folder as quiet meta, and the path with the diff; an approval without them is shown from `detail` as before. While it waits, an approval about a call in the transcript is shown on that call's row ("Waiting for you") rather than as a line of its own, and once answered the row says how ("Allowed once by you", "Rejected by you"); an approval someone else must answer, or one with no panel to answer it in, keeps its card.

`ApprovalOption` is `{ id, label, kind: "allow_once" | "allow_always" | "reject_once" | "reject_always", feedback?: true }`, mirroring the options a harness offers; `feedback` marks a reject option that can carry a note to the agent saying what to do instead. See jobs.md §4.

**Requests** are the other kind of waiting: not a harness asking, but a TurnPanel tool the job called that only a signed-in person can finish. `RequestSubject` is one of:

- `{ kind: "app_install", appId, name, iconUrl?, version, updated, manifestHash, capabilities: { capability, description, added }[] }`: `apps.install` returned `needs_approval` to a job (apps.md §3). `added` marks what an update asks for beyond the installed version. Approving is `apps.install` with `approvedHash: manifestHash`, as the app's page does.
- `{ kind: "automation_consent", automationId, name, description?, triggerSummary, actionType?, runAs: PersonRef, runAsName }`: a job created or changed an automation that runs as a member who hasn't consented (automations.md §4). Only `runAs` can decide, with `automations.consent`.
- `{ kind: "job_cleanup", jobId, items: { id, kind: "terminal" | "tab", title, why: "port" | "waiting" | "watched" | "busy" | "open" }[] }`: not a call's request but TurnPanel's own, recorded after a turn ended with terminals or tabs left open that it would not close by itself (terminal.md, "When the job is done"). `id` is `terminal:<terminalId>` or `tab:<tabId>`. One is open per job at most: a new one supersedes the old, and a turn start withdraws it (`superseded`, `by: "system"`). The job's owner or a space admin answers it with `requests.cleanup` (`approved` when something was closed, `dismissed` on Keep open). The job is never sent a message about it.

The server records `request.pending` when the call returns, so it sits in the transcript right after the call's `tool.started`, and `request.resolved` when the decision is made by any route: the app's page, the automation's page or the job's card all end in the same tools, which close every open request about that app or automation, in every job. `superseded` with `by: "system"` means the thing changed before anyone decided (the job asked again with a new manifest, the automation was edited or deleted). "Not now" on an app card is `requests.dismiss` (`dismissed`); an automation is declined with `automations.consent` (`grant: false`). A job asking again for the same thing reuses its open request, so a transcript never shows two cards for one ask. Requests are not copied into a fork (jobs.md §5b): a decision belongs to the job that asked.

**Finding open reviews.** `requests.pending` projects only IDs, kinds and the live sequence for unarchived jobs. Use the rail's assignment and ownership rules for `pending_requests`. Pair indexed `request.pending` and `request.resolved` events by job and request ID, including after the turn ends. Apply the corresponding decision's role, ownership and named member checks. The same space read includes assigned service proposal IDs and the current handoff's opaque ID for its intended recipient, without starting a browser viewer. No job transcript, reason or decision payload is returned.

**How the job learns.** When a person decides (not for `superseded`), the server sends the job one short message as that person, the way a surface's answer is sent (surfaces.md §3): "Approved: "Reading tracker" is installed. You can carry on." If the job can't take it (archived), a `notice` with code `request_result_not_delivered` is recorded instead. The decision itself is only ever made through the tools above: a job's own token can't approve, and the card calls them as the signed-in person.

### Surfaces

| Kind | Data |
|---|---|
| `surface.shown` | `{ surfaceId, title?, surface }`: a surface document (surfaces.md §2), validated before it is stored |
| `surface.updated` | `{ surfaceId, patch }`: a patch (surfaces.md §1) applied to the surface in place |
| `surface.result` | `{ surfaceId, outcome, by: PersonRef }`: the one recorded answer (surfaces.md §3) |

### Progress and reporting

| Kind | Data |
|---|---|
| `plan.updated` | `{ entries: { text, status: "pending" \| "in_progress" \| "done" }[] }`: the harness's own plan or to-do list, shown read-only |
| `task.updated` | `{ taskId, kind: "shell" \| "monitor" \| "wakeup" \| "other", title, command?, status: "running" \| "done" \| "failed" \| "stopped", callId?, exitCode?, summary?, dueAt? }`: a background process the harness started and that outlives the call that started it (a backgrounded shell command, a monitor), or a wake-up the harness scheduled for itself (`wakeup`, due at `dueAt`); a sub-agent is a child job (jobs.md section 3), never a task. The latest event per `taskId` wins. Not a transcript message: views of the transcript leave it out, and it is not copied into a fork. `callId` is the tool call that started it. The job service keeps the projection in `Job.tasks` (jobs.md section 3, "Background tasks") |
| `commands.available` | `{ commands: HarnessCommand[] }`: the slash commands the harness reported it can run, `HarnessCommand` being `{ name, description?, argumentHint?, source }` (harnesses.md section 10). Job level (no turn), recorded only when the list changed; the latest wins. Not a transcript message: views of the transcript leave it out, and it is not copied into a fork |
| `context.updated` | `{ usedTokens, windowTokens }`: the latest harness-reported context fill and window in tokens. A snapshot, excluded from usage totals. |
| `usage` | `{ inputTokens?, outputTokens?, cachedInputTokens?, costUsd?, source: "harness" \| "turnpanel_hosted" }`: only what was reported; never estimated |
| `notice` | `{ level: "info" \| "warning", code, text, helper?, queued? }`: `queued` (`message_queued`, decided 2026-12-06) is the message waiting behind the turn, `{ messageId, text }`; the turn that sends it records its `message.user` under that `messageId`. System notes are queued without it. `helper` is a helper's report to this job, `{ jobId, title, harness, model?, event: "completed" \| "failed" \| "needs_input" \| "paused" \| "stopped" \| "progress", status, summary, result?, resultCut?, resetsAt?, answeredBy?, wake }` (codes `helper_finished`, `helper_stopped`, `helper_needs_input`, `helper_paused`, `helper_progress`; jobs.md, "Helpers report back"); compaction, a model loading, a harness restart, a queue position, an account switch (`account_switched`, `accounts_exhausted`, `bills_extra`, `auto_continue_stopped`, `continuing_after_limit`, `usage_wait_ended`, harnesses.md §6) |
| `model.loading` | `{ model, node, progress?: number, queuePosition?: number }` |
| `error` | `JobError` = `{ code, message, retryable: boolean, resetsAt? }`; `resetsAt` (ISO time) only on a usage or rate limit (`rate_limited`, `billing_error`) whose reset the harness said (harnesses.md §6) |

Allowance notices (`usage_limit_<account/window hash>`, harnesses.md §9) supersede the earlier notice with the same code in the transcript, retaining its position. Stored events remain immutable. Older repeated Claude close-to-limit notices collapse to one display line; unrelated notices keep their own rows.

### References

```ts
type PersonRef = { type: "person"; id: string };
type AutomationRef = { type: "automation"; id: string };
type KeyRef = { type: "key"; id: string; personId: string };
type Attachment = { name: string; mime: string; bytes: number; path: string }; // path inside /space
type Location = { path: string; line?: number };
type FileDiff = { path: string; before?: string; after?: string; unified?: string };
```

## 3. Mapping from harnesses

Adapters translate a harness's own stream into these events. The table is the starting map; each adapter's tests pin the exact translation for the harness version it supports.

| JobEvent | pi (RPC mode) | ACP (Claude Code and Codex through their ACP packages, OpenCode, Cursor, others) |
 |
| `message.delta` / `message.assistant` | Message update / message end events | `agent_message_chunk` updates; the message ends with the prompt response |
| `thinking.*` | Thinking content in message updates | `agent_thought_chunk` |
| `tool.started` | Tool execution start | `tool_call` |
| `tool.output` | Tool execution update (bash sends its output so far; only the new end is an event), at most 64 KB per call, with the cut noted in `tool.ended` | `tool_call_update` with content, or codex-acp's `_meta.terminal_output_delta` |
| `tool.ended` | Tool execution end | `tool_call_update` with a final status |
| `approval.requested` | Raised by TurnPanel's pi approvals extension (pi's core has none); options are allow once and reject only | `session/request_permission`, without "always" options that could outlive the job |
| `question.*` | Other extensions' `select`, `confirm`, `input` and `editor` dialogs (harnesses.md section 4) | A form elicitation that only asks multiple-choice questions (Claude Code's AskUserQuestion, Codex's `request_user_input`, through their ACP packages), asked as questions and answered together; Cursor's own `cursor/ask_question` request (ticket #132; the shape in Cursor's ACP documentation): each question with its options and `allowMultiple` as `multiSelect`, no typed answer (Cursor has none), the request's `title` as each question's `header`, asked together. Answered `answered` with the ids of the options picked once every question has its answer, `skipped` when the person replies in the chat instead, `cancelled` when the turn stops or ends; one with no options to pick is `skipped` at once with a notice. OpenCode, Grok and Antigravity send no questions over ACP |
| `elicitation.*` | (pi has no MCP client) | `elicitation/create` (form and URL; the client advertises both); a mode ACP adds later is declined with a notice |
| `plan.updated` | (none in core) | `plan` update; Cursor's own `cursor/update_todos` request (the whole list, or with `merge` the changed entries; cancelled ones left out) |
| `usage` | Usage on assistant message end (tokens only: pi estimates cost, so it isn't reported) | Tokens from the prompt response where the harness sends them (an unstable ACP field; OpenCode does), cost from the growth of `usage_update` when it is in USD |
| `notice` (compaction, retries, TurnPanel's tools) | Compaction end (`compacted`, or `compaction_failed`); automatic retries (`retrying`) | `compaction_update` (`compaction_started`, `compacted`, `compaction_failed`); Claude Code's own `api_retry` (`retrying`); TurnPanel's MCP server not connecting (`mcp_unavailable`) and reconnected (`mcp_reconnected`), harnesses.md section 5c |
| `turn.ended` | Agent settled (not agent end: pi retries and compacts after an agent end), `failed` if the last model reply was an error | Prompt response `stopReason`; `failed` for a JSON-RPC error (Claude Code's `errorKind`, Codex's `codexErrorInfo` say a usage limit) or codex-acp's `systemError` status; a turn Claude Code starts by itself ends with its own `result` |

**Suggested replies** (`turn.suggestions`, ticket #72). Claude Code sends a `prompt_suggestion` message (`{ suggestion }`) after each turn, which claude-agent-acp passes on as `_claude/sdkMessage` (harnesses.md section 1); the adapter records it for the turn that ended (one that comes before the turn ends waits for it, one after a stopped or failed turn, after another turn started, or an empty one is dropped), and reads a `session_info_update` with `_meta.promptSuggestions` from any ACP harness the same way. Claude Code makes the suggestion with a short call of its own on the person's account; it is off where their own Claude Code settings say `promptSuggestionEnabled: false`, or with `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false` in the space's environment. The other harnesses have no such feature, so they send none: Codex only names one (`thread/prediction/request` answers "not implemented yet"), pi's RPC mode has follow-up messages (a queue of the person's own) but no suggestions, and the other ACP harnesses send none.

Claude Code and Codex map through their ACP packages (ticket #157, harnesses.md section 1) as any ACP harness does. What is theirs: Claude Code's AskUserQuestion and Codex's `request_user_input` (one to three questions, each with its options and their descriptions; Codex's "None of the above" with a note is the typed answer) arrive as form elicitations and are asked as `question.asked`, answered together; Claude Code's ExitPlanMode is an `approval.requested` with `plan: true`; codex-acp asks to approve an MCP tool call as a `session/request_permission`, with "for this session" kept; Codex's sub-agents' token usage is their own; Claude Code's background tasks, wake-ups, suggestions, retries and the turns it starts by itself come from its own messages (`_claude/sdkMessage`).

**Reasoning in message text.** Models served without a reasoning parser write their reasoning into the reply, between `<think>` and `</think>` (or `<think:opensource>`). When the job service records a `message.assistant` from any harness, it takes that out: the reasoning becomes a `thinking` event with the same `messageId`, recorded just before the reply, and the reply keeps only the rest. A bare `</think>` before any opener closes a block that started with the reply (some templates open it in the prompt); an empty block is dropped. The shared splitter is `splitReasoning` in `packages/api`. Deltas stream as the harness sent them, so the job view splits streamed text the same way (and events recorded before this rule) and lets the `thinking` event take the blocks' place.

**Sub-agents.** A harness's own sub-agents (Claude Code's Agent tool, Codex agent threads) don't add kinds: their events are these, recorded in a child job of their own, and the parent keeps the one tool row for the call that ran it (harnesses.md section 2, jobs.md section 3).

An adapter that meets something it can't map emits a `notice` with code `unmapped_event` and the event's type, never drops it silently, and never invents fields. Account status notifications (`auth/status_update` and `quota/status_update`) stay out of the job transcript because Tools and Usage read account state separately. A prompt that fails at a usage limit still reports the error (harnesses.md §6). The one exception for unknown methods is an ACP extension notification (a method starting with `_`, such as Grok's `_x.ai/queue/changed`): it carries the harness's own UI state, ACP tells clients to ignore those they don't know, and Grok sends dozens a turn, so the ACP adapter leaves them out (decided 2026-10-27).

## 4. Storage and delivery

- **Storage:** each space's database has an append-only `job_events` table (data-schemas.md §3). Deltas are stored too, so a transcript can be replayed exactly, but the transcript view reads the superseding events and skips deltas that have them.
- **Live delivery:** the WebSocket API (api.md §4) streams a job's events as they are ingested. A client resumes with `afterSeq`; the server replays from storage, then continues live.
- **Reading a thread** (decided 2026-11-04, ticket #112): the job view never reads a whole thread to open it. `jobs.get` with `latest` (or `beforeSeq`) answers the newest `limit` events before that point, oldest first, with `from` (the first seq the page covers, the cursor for the page before it) and `older`. With `light` it answers the view's form: deltas a final message superseded are left out (they are still in storage and in a plain `jobs.get`), the rest of each run of one message's deltas are joined into one event carrying the run's last seq and id, `limit` counts the other events, a tool's input or output string over 4 KB keeps its first 3 KB and last 768 bytes, a diff over 16 KB keeps only its path (and its `unified` text cut the same way, never a cut `before` or `after`, which would show a change that wasn't made), and an MCP result over 64 KB has its large data omitted (`capMcpResult`). An event shortened so is marked `trimmed: true`; reading it by its seq without `light` gives all of it. The browser applies the same tool previews to live events before buffering them, with the same option to load the full event by seq. A light page also answers `to` (the last seq it covers, where the stream resumes), and a backward one `pinned`, the events before `from` the view needs now (approvals, questions, elicitations and requests still open, and the `turn.started` of a turn still running at `from`), and `earlier`, the totals before `from` (turns started and ended before it, the time they took, the usage reported), so the job's counts stay whole. Every lookup walks the `(job_id, seq)` key or the `(job_id, kind, seq)` index, and the totals before a seq are cached, since events never change. The view (`apps/ui/src/jobs/thread-cache.ts`) opens a thread on its latest page (150 events), loads the page before (300) as the person scrolls up, and keeps the threads opened lately per person, in memory (12 threads, 40,000 events) and in IndexedDB (20 threads, cleared on sign-out); a thread opened again is shown at once and fetches only what came after its last event (`afterSeq: to`), or its latest page again when more than 300 events came. Tool answers are gzip-compressed for a client that accepts it.
- **Long sessions:** The transcript automatically fetches at most one older page per visit to the top. Show earlier messages and Find can still reach the whole history. While following Director at the bottom, the browser can release older turns between turns once it holds over 1,500 events, keeping at least 600 recent events, open requests and earlier totals. Scrolling back pages them in again. The stored job history is unchanged.
- **Fan-out:** the job view, the job list (status and title only), notifications (approvals, questions, failures), the audit log (job starts and stops, approvals; audit.md) and MCP resource subscriptions (api.md §6) all consume the same stream.
- **Cross-space refreshes:** The browser applies job fields carried by stream events to cached lists. In the job catalogue and active conversation search, the first change that needs a refresh triggers it immediately. Further changes share one refresh after the current refresh settles and a five-second window passes. Director applies its own five-second window to live refreshes of `director.overview` and `jobs.recent`. Director's work list can still update within that window.
- **Across a cluster:** events are stored on the space's home node. Other nodes forward subscriptions to it over the node link; nothing is copied.
- **Search:** the text of `message.user` and `message.assistant` events (without reasoning, §3), and job titles, are indexed for `jobs.search` when the event is stored (jobs.md §5a).
- **Retention:** events are kept as long as the job exists. Archived jobs keep their events; deleting a job deletes its events and blobs.

## 5. Redaction

Before an event is stored or sent:
- Every secret value that the job could have seen (space, personal and organization secrets delivered to it, and harness credentials TurnPanel knows) is replaced by `‹secret:NAME›`, matching the exact value and its common encodings (base64, URL encoding).
- Redaction applies to every string field, including tool inputs, outputs, diffs and blobs.
- A redaction is recorded as a `notice` with code `redacted` and the secret's name, so a person can see that it happened without seeing the value.

## 6. What the event model doesn't do

- It doesn't decide access. The broker does, from the caller's token, before a person or client can read a job's events.
- It doesn't estimate cost. `usage` carries only what a harness or TurnPanel's hosted models reported.
- It doesn't carry TurnPanel's own to-dos (dropped) or MARS decisions (removed).


Resumable built-in agents, their final states, superseded runs and bulk archiving follow
[jobs.md, Resumable built-in agents](jobs.md#resumable-built-in-agents-ticket-113).

A native sub-agent's `origin.agentId` identifies its session across resume. `helper_stopped` notices name failed or stopped helpers in their immediate parent, and `helpers_reported` records that pending reports reached the owning harness (jobs.md, ticket #115; reports of helpers started with `jobs.start` follow jobs.md, "Helpers report back", ticket #137). The transcript doesn't show `helpers_reported`.

A `job.status` of `paused_usage_limit` carries optional `resumesAt` (UTC). Usage-coded `turn.ended` errors preserve `resetsAt`; views present them as pauses and notification hooks suppress failure alerts. One owning-tree `usage_paused` notice describes a burst. `job.status` clears `resumesAt` in projections when the job leaves its pause.

For Codex unknown events and items (ticket #118), `unmapped_event` notices carry
optional `itemType` and `raw` (a bounded JSON preview). The adapter logs the type,
without logging raw content. Transcript views group notices with the same type
(or text for older notices) into one stable quiet disclosure with a count and the
latest raw preview. The immutable event log retains every occurrence. This extends
the fallback contract so new protocol items remain inspectable without repeated
warning lines. `agent.activity` tool starts with the same call ID update a single
row in place, including after a parent turn ends; the agent's lifecycle ends it.

### Tool activity display (ticket #177)

`tool.started` retains the raw harness `name` and full `input`. Its optional `display`
contains `name`, `title` and `iconUrl` from the owning app or connection's registry definition.
For built-in app operations, `display.objectName` resolves the input app ID to the installed
or draft app name. This additive field keeps every transcript consumer on the same identity.
The server captures this identity at ingest and resolves missing identity on historical reads;
it never rewrites stored history. Tool presentation lives beside API tool definitions in one
shared registry, with one normaliser for MCP, colon, dotted and underscored harness spellings.
Every registered tool has running, finished and failure copy and a built-in icon key. Unknown
tools use a humanised name with their app or connection's display name when available.

The shared resolver also unwraps Pi's `tools.call` envelope and ACP provider/tool argument
wrappers before presentation and identity lookup, while preserving their original input and title.
Optional identity lookups are cached, including misses, within each page read; lookup failure
leaves a readable fallback instead of failing the transcript.

### Usage metadata (ticket #176)

Usage events may additionally report model, account (saved harness account ID), speed
(standard, fast, premium), cacheWriteTokens, cacheWrite5mTokens, cacheWrite1hTokens,
reasoningTokens, toolCalls and webSearchCalls. Input is uncached input; cache reads
and writes are disjoint. Reasoning is a subset of output, never charged twice.
Unknown fields stay absent. Estimates live in the observability projection, not in
immutable source events. See [Usage observability](usage.md).


Terminal handoff elicitations may carry `terminalSessionId`. The request panel and transcript draw an Open terminal link within the current space. The request asks for no fields: the panel shows Open terminal, Can't do it (decline) and one primary I'm done (accept); passwords and other human terminal input never enter job events. See [Interactive terminals](terminal.md).

## Director public reads

An approval marked `delegatedRead: true` that remains pending needs the person. The flag cannot authorize an action. A verified automatic public read records `director` and its reason on `approval.resolved` (director.md §5.1).

A worker prerequisite uses the existing request.pending and request.resolved pair. The worker_need subject holds a single typed resource, name, reason, owning person, original Director job and a key derived from that resource. Keep one open request per resource and job, with a maximum of three attempts per resource over the job's lifetime. A stopped or archived worker cannot resume through an old request. Only a verified result can be approved.


### Single yes-or-no requests

In the request panel and transcript, a form with one boolean field offers direct answers so confirming takes one click. For an `allow` permission, Allow sends true and Decline refuses the request. Other booleans offer Yes and No, where No sends false. Decline and dismissal never send form content. Keep the question, description and sharing scope visible. Desktop sharing offers a separate Allow for this job action that also sends `rememberForJob: true`. Terminal handoffs retain their dedicated actions.
