# Spike: can ACP alone drive Claude Code (and the other harnesses)?

Date 2026-10-25. Scope: harnesses.md, job-events.md, jobs.md. Probe scripts and raw JSON-RPC recordings are in the session scratchpad (`spike-acp/raw-probe.mjs`, `out-*.jsonl`); nothing in the repo depends on them.

Section 9 (2026-11-14) revisits the verdict below: ACP and both harnesses' ACP packages now carry sub-agents, steering and token usage, and the ACP adapter is the only driver of Claude Code and Codex.

## 1. Verdict

**ACP-only for Claude Code: no, not for v2.0. Keep one Claude Code adapter that is not ACP, behind `HarnessAdapter`, and run `@agentclientprotocol/claude-agent-acp` in the nightly conformance run as the candidate to replace it.**

Why, in order of weight:

1. **Two things we need are outside the ACP standard.** Mid-turn steering is a private `_session/steering` request (advertised in `initialize._meta.steering`). Background tasks (shells, subagents that outlive a turn) reach a client only if it declares a JetBrains "AIR" capability (`asyncTasks`, `backgroundSubagents`) in `clientCapabilities._meta`. Both are real and work, but they are one vendor's extension to one adapter, not protocol. Compaction progress is standard now (`compaction_update`), but only if the client declares `clientCapabilities.session.compaction`.
2. **Token usage is unstable in ACP.** `PromptResponse.usage` exists only in `schema.unstable.json` (SDK `/unstable` entrypoint). Stable gives `usage_update { used, size, cost? }`: context fill plus cumulative cost, no input/output/cache split. `job-events.md` §3 assumes "usage in the prompt response", which is the unstable shape.
3. **Isolation controls live in a private `_meta` bag.** v1 restricted `settingSources`, forced a strict MCP config, redirected plan files and moved "allow for this job" from `localSettings` to `session`. In `claude-agent-acp` this is `_meta.claudeCode.options` plus its own settings handling; we would be steering a third-party wrapper (10.9k lines in `acp-agent.js`, version 0.95.0, published the day before this spike) pinned to its own Agent SDK (0.3.309), not the `claude` binary version we pin.
4. **Nothing was exercised with credentials.** Approval round trips, resume, usage and compaction below are from source and type reading, not a live turn.

What ACP does cover for Claude Code, verified in the recorded `initialize` and `session/new`: approvals via `session/request_permission`, five permission modes, `session/resume` and `session/load`, `session/list`, `fork`, `close`, model, effort and fast-mode as `configOptions`, plan entries, cancel, images, HTTP and SSE MCP. So the adapter interface (`HarnessAdapter`) stays as specified: the Claude Code adapter and the ACP adapter share almost all of the event mapping, and the delta is steering, background tasks, token usage and isolation. If the conformance run shows those four closed or not needed, drop the second adapter then. Cost of keeping it: one more adapter. Cost of dropping it too early: losing steering and background tasks for the most-used harness.

## 2. Harness findings

Packages found (npm, 2026-10-25): `@agentclientprotocol/sdk` 2.0.2; `@agentclientprotocol/claude-agent-acp` 0.95.0 (successor to `@zed-industries/claude-code-acp`, last 0.16.2, March); `@zed-industries/codex-acp` 0.16.0 (native binary, June); `@openai/codex` 0.164.0 (`codex app-server`, no `acp` subcommand); `opencode-ai` 1.19.x (`opencode acp`); Cursor `cursor-agent acp` (hidden subcommand, 2026.08.11).

### Raw probe results (initialize, then session/new, fresh empty HOME, no credentials)

| Harness | initialize | session/new |
|---|---|---|
| claude-agent-acp 0.95.0 | answered at once. `loadSession`, `sessionCapabilities {additionalDirectories, close, delete, fork, list, resume, systemPrompt}`, `mcpCapabilities {http, sse}`, `promptCapabilities {image, embeddedContext}`, `auth.logout`, `_meta.steering.supported`, `_meta.claudeCode.promptQueueing`. `authMethods: []` (terminal auth methods only appear if the client declares `auth.terminal`) | Succeeded with no login. `modes`: default (Manual), acceptEdits, plan, auto, bypassPermissions. `configOptions`: `mode`, `model` (default, opus, fable, sonnet, haiku, each with price text), `effort` (low..max), `fast` |
| codex-acp 0.16.0 | `loadSession`, `sessionCapabilities {list, resume, close}`, `mcp http`, images; `authMethods`: `chatgpt`, env var `CODEX_API_KEY`, env var `OPENAI_API_KEY` | `-32000 Authentication required`. Modes and models could not be read without a login |
| opencode 1.19.3 `acp` | `loadSession`, `sessionCapabilities {close, fork, list, resume}`, `mcp http+sse`, images; `authMethods: [opencode-login]` (run `opencode auth login` in a terminal) | Succeeded. `configOptions`: `model` (397 options, mostly OpenRouter ids, default `opencode/big-pickle`) and `mode` (`build`, `plan`). No `modes` object |
| cursor-agent 2026.08.11 `acp` | `loadSession`, `sessionCapabilities {list}`, `mcp http+sse`, image only; `authMethods: [cursor_login]` | Needed the real HOME (a fresh HOME fails: "macOS login keychain is locked"). Succeeded with `modes` agent/plan/ask and a legacy `models {currentModelId, availableModels}` list with parameters packed into the id (for example `claude-opus-5-5[context=300k,effort=medium,fast=false]`). Note: that one `session/new` ran with the real HOME in an empty temp dir; no prompt was sent |

### Capability table

"ACP" means the standard path; "ext" means a non-standard extension; "native" means the harness's own protocol. Entries marked (src) come from reading source or v1 notes, not a live turn.

| | Claude Code via claude-agent-acp | Codex | OpenCode | Cursor |
|---|---|---|---|---|
| Best driver | ACP, plus a direct adapter for the gaps in §1 | `codex app-server` (native JSON-RPC). codex-acp exists but its modes, usage and compaction are unverified | ACP (`opencode acp`) | ACP (`cursor-agent acp`) |
| Approvals | ACP `session/request_permission` with allow_once, allow_always, reject_once, reject_always (src) | native `*/requestApproval` with `availableDecisions` (v1). ACP: yes (src, unverified) | ACP, options differ per tool | ACP, plus `cursor/ask_question`, `cursor/create_plan` as REQUESTS |
| Permission modes | ACP `modes` + `session/set_mode`: default, acceptEdits, plan, auto, bypassPermissions. Verified | native approval policy (`untrusted`, `on-request`, `never`) per turn (v1) | `mode` config: build, plan. Default build allows edits and commands with no prompt, so v1 injected `OPENCODE_CONFIG_CONTENT` to get a real "ask" level | `modes` agent, plan, ask. Approval mode is in `cli-config.json`; the user's global "unrestricted" would silently auto-run (v1 isolated the config dir) |
| Resume | `session/resume` (no replay) and `session/load` (replays history). Verified advertised | native `thread/resume` with `excludeTurns` (v1). ACP resume advertised | `session/resume` advertised | `session/load` only; replays history; sessions stored under its data dir |
| Compaction | ACP `compaction_update` (client must declare `session.compaction`) and `/compact` slash command (src) | native `thread/compact/start`, runs as its own turn (v1) | none over ACP (v1: no) | none |
| Models | ACP `configOptions` category `model`; set with `session/set_config_option`. Verified | native paginated `model/list`; per-turn model | `model` config option, 397 entries; set via config option | legacy `models` list in `session/new`; set via `session/set_model` |
| Usage and cost | `usage_update { used, size, cost }` per turn (src); `PromptResponse.usage` (unstable) | native token usage and rate-limit windows (v1) | not reported over ACP in v1 | none ("Cursor's ACP reports no usage", v1) |
| Plan / to-do | ACP `plan` update from TodoWrite and task tools (src); ExitPlanMode arrives as a permission request | native `plan` item and `requestUserInput` (v1) | `plan` update plus `todowrite` tool input (v1) | `plan` update, `cursor/update_todos` |
| Steering | ext `_session/steering`; also `promptQueueing` | native `turn/steer` (v1) | no: queue as next turn (v1) | no: a second `session/prompt` cancels the first (v1) |
| Cancel | ACP `session/cancel`; the prompt returns `stopReason: cancelled` | native `turn/interrupt` | ACP `session/cancel` | ACP `session/cancel` |
| Background tasks | ext `asyncTasks` (AIR) only | native collab agent threads (v1) | none | none |
| Questions | ACP elicitation (`elicitation/create`) (src) | native `item/tool/requestUserInput` | none (v1: `questions: false`) | `cursor/ask_question` ext |
| Login | Terminal method `claude auth login --claudeai` or `--console`, offered only if the client declares terminal auth; remote shells get `claude /login` | ACP `authenticate` with `chatgpt` (browser, callback on 127.0.0.1:1455) or env keys. Native `account/login/start` also offers a device code, which suits a VM | `opencode auth login` in a terminal | `agent login` (browser); ACP `authenticate(cursor_login)` opens a browser, so never call it from a probe |
| Credentials on disk | `$CLAUDE_CONFIG_DIR` or `~/.claude` (OAuth file on Linux and Windows; macOS keychain). Transcripts in `~/.claude/projects/<cwd-slug>/` are needed for resume | `~/.codex/auth.json` (or keychain), sessions under `~/.codex` | `~/.local/share/opencode/auth.json` and `opencode.db`; API keys via env | macOS keychain or `auth.json` under `~/.cursor` / `~/.config/cursor`; sessions in `CURSOR_DATA_DIR/acp-sessions/` |

For a Linux VM guest there is no keychain, so file credentials are what land in each member's home, which matches harnesses.md §6 (per-user logins, never copied). The harness catalogue should record, per harness, the credential path set for `harness_logins` checks and for redaction.

## 3. The ACP SDK 2.0 client API we would use

Facts that differ from what v1 used:

- **`ClientSideConnection` is gone.** SDK 1.x's `new ClientSideConnection(...)` was a legacy class; 2.0 removed the legacy connection classes and implementation interfaces. v1 code (`acp-session.ts`) must not be ported as is.
- **Entrypoints:** `@agentclientprotocol/sdk` is stable ACP v1; `/unstable` adds unstable v1 features (token usage, fork, cancel capabilities); `/experimental/v2` and `/experimental/v2/unstable` are the v2 draft. SDK 2.0 does not speak ACP v2 by default. Use one entrypoint consistently. We would import the stable one and opt into `/unstable` only if we need `PromptResponse.usage`.
- Transport: `ndJsonStream(output: WritableStream, input: ReadableStream)` over the child's stdio (also HTTP and WebSocket transports exist; irrelevant for us because the guest agent owns the process).

```ts
import { client, ndJsonStream, methods, RequestError, type Stream } from "@agentclientprotocol/sdk";

const app = client()                                    // ClientApp, fluent
  .onRequest(methods.client.session.requestPermission,   // RequestPermissionRequest -> RequestPermissionResponse
    async (ctx) => ({ outcome: { outcome: "selected", optionId } }))
  .onNotification(methods.client.session.update, (ctx) => { /* SessionNotification */ })
  .onRequest(methods.client.fs.writeTextFile, () => { throw RequestError.methodNotFound(); });

await app.connectWith(ndJsonStream(stdin, stdout), async (cx /* ClientContext */) => {
  await cx.request("initialize", { protocolVersion: 1, clientCapabilities, clientInfo });
  const s = await cx.buildSession({ cwd, mcpServers }).start();   // ActiveSession; or cx.request("session/resume" | "session/load", ...)
  await s.prompt("...");                 // resolves with PromptResponse
  for (;;) { const m = await s.nextUpdate(); /* {kind:"session_update", update} | {kind:"stop", stopReason} */ }
});
```

`ClientContext` also has `request(method, params)` for `session/set_mode`, `session/set_config_option`, `session/cancel` (a notification: `cx.notify`), `session/close`, `session/list` and custom methods by string (for `_session/steering`). `ActiveSession` only routes updates for one session id, so for resume we use `cx.request` and our own router.

Key types (`dist/v1/schema/types.gen.d.ts`, stable):

```ts
type SessionUpdate =
  | (ContentChunk & { sessionUpdate: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk" })
  | (ToolCall       & { sessionUpdate: "tool_call" })
  | (ToolCallUpdate & { sessionUpdate: "tool_call_update" })
  | (Plan           & { sessionUpdate: "plan" })               // entries: { content, priority, status }[], full replacement
  | (AvailableCommandsUpdate & { sessionUpdate: "available_commands_update" })
  | (CurrentModeUpdate       & { sessionUpdate: "current_mode_update" })
  | (ConfigOptionUpdate      & { sessionUpdate: "config_option_update" })
  | (SessionInfoUpdate       & { sessionUpdate: "session_info_update" })   // title
  | (UsageUpdate    & { sessionUpdate: "usage_update" })       // { used, size, cost?: { amount, currency } }
  | (Notice         & { sessionUpdate: "notice" })             // { severity, title, description? }
  | (CompactionUpdate & { sessionUpdate: "compaction_update" })// { compactionId, status, summary?, error? }
  | (CompactionSummaryChunk & { sessionUpdate: "compaction_summary_chunk" });

type ToolCall = { toolCallId; title; name?: string|null; kind?: ToolKind; status?: ToolCallStatus;
                  content?: ToolCallContent[]; locations?: ToolCallLocation[]; rawInput?; rawOutput? };
type ToolKind = "read"|"edit"|"delete"|"move"|"search"|"execute"|"think"|"fetch"|"switch_mode"|"other";
type RequestPermissionRequest  = { sessionId; toolCall: ToolCallUpdate; options: PermissionOption[]; _meta? };
type PermissionOption          = { optionId; name; kind: "allow_once"|"allow_always"|"reject_once"|"reject_always" };
type RequestPermissionResponse = { outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId } };
type StopReason   = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";
type PromptResponse = { stopReason; _meta? };            // stable. Unstable adds usage: { totalTokens, inputTokens,
                                                          //   outputTokens, thoughtTokens, cachedReadTokens, cachedWriteTokens }
```

Client capabilities to advertise: none of `fs` or `terminal` (both would run outside the guest agent's control; v1 refused them and registered explicit method-not-found handlers, because the old SDK answered unhandled `fs/write_text_file` with a fake `{}` success; check that 2.0 does not). Declare `session.compaction` for compaction updates and, for Claude, the AIR capabilities we decide to use.

## 4. Mapping ACP updates to JobEvent kinds

| ACP | JobEvent | Notes |
|---|---|---|
| (we call `session/prompt`) | `turn.started`, `message.user` | ACP has no turn-start notification; the adapter emits it |
| `agent_message_chunk` | `message.delta` | `message.assistant` is emitted at prompt response from the concatenation; ACP has no "message end" |
| `agent_thought_chunk` | `thinking.delta`, then `thinking` at turn end | |
| `user_message_chunk` | none live; during `session/load` replay it must be swallowed | replay would duplicate history (v1 swallowed replayed updates) |
| `tool_call` | `tool.started` | `kind` maps to `category` (below); `rawInput` is `input`; `locations` carried |
| `tool_call_update` with content | `tool.output` | fields are patches: merge into per-call state; never let an empty `rawInput` `{}` erase a known one |
| `tool_call_update` status `completed` / `failed` | `tool.ended` `ok` / `error` | ACP has no `cancelled`; set it ourselves when the turn is cancelled and the call never finished. `diff` content becomes `FileDiff` |
| `session/request_permission` | `approval.requested` | `options` map 1:1; the response is `selected`/`cancelled`; on stop answer all pending as `cancelled` |
| permission response | `approval.resolved` | emitted by us, `by` from the broker |
| `plan` | `plan.updated` | `completed` becomes `done`; `priority` is dropped |
| `usage_update` | `usage` | `cost.amount` is `costUsd` only if `currency` is "USD"; `used`/`size` are context fill, not tokens, so they are not `inputTokens`. Do not sum: it is cumulative |
| `PromptResponse.usage` (unstable) | `usage` | the only source of input/output/cached tokens |
| `compaction_update` | `notice` code `compaction` | `status` started, completed, cancelled, failed; summary chunks are not shown |
| `notice` | `notice` | `severity` to `level`; ACP has more severities than `info`/`warning`: map error to `error`/`warning` plus a code |
| `current_mode_update`, `config_option_update` | `notice` code `permission_mode_changed` / `config_changed`, and an audit record `job.harness_permission_changed` | an ExitPlanMode approval or "allow for this job" can change the mode on its own |
| `session_info_update` | `job.title` | |
| `available_commands_update` | none (cached for the Compact button) | |
| prompt response `stopReason` | `turn.ended` | `end_turn` done, `cancelled` stopped, `refusal` failed with code `refusal`, `max_tokens`/`max_turn_requests` failed retryable. Failures from Cursor arrive as text plus `end_turn` and need classifying |
| JSON-RPC error on prompt | `error` + `turn.ended failed` | `-32000 Authentication required` triggers the login check (harnesses.md §6) |
| any other update or `_`-method | `notice` `unmapped_event` | per job-events.md §3 |

`ToolKind` to `category`: read, edit, delete, move, search, execute, fetch map directly; `think` to `think`; `switch_mode` to `other`. `browser` and `turnpanel` are not ACP kinds: the adapter sets `turnpanel` when the tool name is one of our registry tools (the MCP server name is known at launch) and `browser` for the browser tool names.

## 5. v1 lessons (prior art)

Files: `apps/desktop/src/lib/cli-engines/adapters/{acp-session,acp-map,acp-probe,acp,cursor-acp,cursor-map,claude-code*,codex*}.ts` and notes in `proposals/cli-engines-notes/{acp,claude,codex,cursor}.md`. v1 used ACP only for Grok Build and OpenCode, wrote a separate small ACP peer for Cursor, drove Claude Code through the Agent SDK `query()`, and drove Codex through `codex app-server`.

What v1 had to work around:

- **Probe versus session.** A probe may call `initialize` only: never `authenticate` (can open a browser) and never `session/new` (boots the harness's MCP servers and hooks). Cold `initialize` took 20 to 45 s for Grok, so models and sign-in came from the CLI's own listing commands with a cached fallback. We should keep a cheap "status" path per catalogue entry.
- **Client capabilities and silent success.** Do not advertise `fs` or `terminal`. OpenCode still calls `fs/write_text_file` as an editor-sync hint; it must get method-not-found and write the file itself.
- **"Allow always" leaks past the job.** Grok bash and OpenCode "always" write a project-wide grant; Claude's suggestions go to `localSettings` (`.claude/settings.local.json`). v1 dropped those options or rewrote the destination to `session`. This contradicts jobs.md §4 ("allow always is remembered by the harness in the owner's home"): in our VM that is acceptable only if the harness's grant file is in the job owner's home and not in the shared `/work` folder.
- **Default permissions can be none.** OpenCode with no config allows everything; v1 injected `OPENCODE_CONFIG_CONTENT` to make "ask" real. Cursor's global `approvalMode` can be unrestricted; v1 pointed `CURSOR_CONFIG_DIR` and `CURSOR_DATA_DIR` at a per-job directory and reseeded the config. Our permission mode (harnesses.md §7) must be enforced by launch config, not assumed from the harness default.
- **Settings from the working folder.** For Claude, project and local settings (hooks, widened rules, `.mcp.json`) from a cloned repo were excluded; only `user` settings load and the project `CLAUDE.md` is appended to the system prompt. Strict MCP config, so only TurnPanel's endpoint loads. The token went in a 0600 file, never argv.
- **MCP isolation differs per harness.** Codex: a thread `config.mcp_servers` object replaces the user's table, but `-c` flags and dotted keys merge. Grok and OpenCode: the user's own MCP servers still load. Cursor: session-supplied servers bypass its approval step.
- **Steering is rare.** Only Claude and Codex steer; for ACP harnesses a second `session/prompt` either queues or cancels the first (Cursor). Queue in the adapter and say so in the UI (jobs.md §3 already does).
- **A turn can span several results.** Claude: a steered message can run as its own CLI turn; background subagents start unsolicited turns later. The adapter held one turn open until every sent message was echoed back, and emitted `turn.started` with no prompt for autonomous turns. Codex: `compact` is its own turn with no start or end event; an interrupted command never gets its completion event, so open tool calls had to be settled before `turn.ended`. Our `turn.ended` must be idempotent and settle open tools.
- **Stop is two-step.** Answer pending permission requests `cancelled`, send `session/cancel`, mark the turn interrupted when the prompt returns `cancelled`, and after about 15 s with no answer mark the session broken and kill the process. Matches jobs.md §5 (10 s, then kill). A Stop sent before the prompt went out must be sent right after it.
- **Resume.** Prefer `session/resume` (no replay); fall back to `session/load` and swallow replayed updates; if both fail, start fresh and emit a `notice`. Resume needs the harness's own session dir to survive (`~/.claude/projects`, Cursor's `acp-sessions`): put per-job state on the persistent disk, never in a temp dir.
- **Usage semantics.** Totals, not deltas (Codex and Claude): each usage event replaces the last. Claude cost is the difference of a running session total and is absent on the first result of a resumed session. We store only what is reported, as the spec says.
- **Unknown update kinds.** SDK 1.8 validated `session/update` with zod and dropped unknown kinds with a log line. Check 2.0 does the same, and keep a raw-frame tap so `unmapped_event` can still be emitted.
- **Tooling quirks.** Agents send `rawInput: {}` first and the real input later; some send fields the stable schema lacks (`models` on `session/new`, OpenCode `messageId`, x.ai `_meta`); read defensively. `opencode acp` binds an internal loopback HTTP server; the guest firewall must allow loopback. Cursor sends extensions as requests with bare `cursor/...` names and waits for replies; unknown requests must get a JSON-RPC error, not silence. Self-updating harnesses (Grok rewrote itself during recording) need their updater disabled; catalogue pins (harnesses.md §9) depend on it.
- **Windows.** `.cmd` shims must be resolved to the real executable (no `cmd /c` with appended args), so the adapter owns the spawn through the guest agent.
- **Codex login in a remote setting.** The ChatGPT browser flow redirects to the host's loopback and cannot finish in a remote browser; Codex also offers a device-code flow. harnesses.md §6 already lists device-code flows; the UI contract must carry both a URL and a code.
- **Codex sandbox nesting.** Codex's own sandbox inside another sandbox fails; v1 sent `externalSandbox` policy. In our VM the VM is the sandbox, so the same setting applies to every job.

## 6. Where this contradicts or stretches our specs

- harnesses.md §1 says Claude Code is driven through "its stream-JSON mode". v1 used the Agent SDK `query()` with streaming input (which runs the CLI in stream-json). Say "Claude Agent SDK (streaming input)" if we keep the direct adapter, and name `claude-agent-acp` as the ACP alternative under evaluation.
- harnesses.md §1 lists Codex as ACP. v1 found `codex app-server` richer (device-code login, compact, steer, rate limits, per-turn sandbox policy) and `@openai/codex` ships no ACP command; `codex-acp` is a separate native package and could not be exercised without a login. Treat Codex as "app-server, ACP as fallback" until a conformance run says otherwise.
- job-events.md §3 maps `usage` to "usage in the prompt response, where provided". That is an unstable ACP field. The stable source is `usage_update` (context fill and cost). The `usage` event needs a note that ACP gives cost and context but token splits only on the unstable path.
- job-events.md §2 `plan.updated` status is `done`; ACP says `completed`. `tool.started.category` has `browser` and `turnpanel`, which ACP lacks (adapter-derived). `ToolKind` has `switch_mode`, which the category list lacks.
- job-events.md has no event for a permission-mode change that the harness makes itself (ExitPlanMode approval, "allow for this job"). v1 asked for one. Suggest `job.permission_mode` or a documented `notice` code.
- job-events.md §3 treats compaction as "(harness-specific)" for ACP. It is now standard (`compaction_update`), opt-in by client capability.
- jobs.md §4 says "allow always" is remembered by the harness in the owner's home. Per v1, some harnesses write it to the project folder or project-wide; the adapter must redirect or drop those options.
- harnesses.md §2 has `JobLaunch.permissionMode: string` only; v1 needed per-harness launch config injected (OpenCode config content, Cursor config dir, Claude flag settings). Either `JobLaunch` gains `launchConfig` produced by the adapter, or the adapter writes it through the guest agent in `start()`; the spec should say which.
- ACP has `elicitation/create` for questions; harnesses.md §3 `questions` capability and job-events.md `question.*` should note that Cursor uses `cursor/ask_question` instead.

## 7. Next steps

1. With a Claude login in a throwaway VM, run the conformance scenario (start, prompt, tool call, approval, stop, resume, compact, cost) against `claude-agent-acp` and record frames as fixtures. Decide on the second adapter from that, not from this document.
2. Test that SDK 2.0 drops or surfaces unknown `session/update` kinds, and what it answers for unhandled `fs/*` requests.
3. Check whether `claude-agent-acp` can use the `claude` binary we pin per space (`pathToClaudeCodeExecutable`) instead of its bundled one; if not, the catalogue pins the adapter package and the Agent SDK together.
4. Decide whether to adopt the AIR `asyncTasks` and `backgroundSubagents` capabilities or to run a Claude-side hook for background tasks.

## 8. What building the adapters settled

- **Claude Code runs as the CLI, not the Agent SDK.** The harness must be a process the guest agent starts in the VM as the member's user. The CLI speaks the SDK's own protocol: `--permission-prompt-tool stdio` makes it send `can_use_tool` control requests and wait for a control response, which is what `canUseTool` is built on, so no TurnPanel MCP tool is needed to route approvals. Recorded against 2.1.310 with a scripted fake model (`apps/server/src/harnesses/claude-code/fixtures`). `--setting-sources user` and `--strict-mcp-config` give the v1 isolation.
- **Codex runs through `codex app-server`.** Recorded against 0.159.2, with a fake Responses API through `-c model_providers...`. Its approval requests list the decisions it will take (`availableDecisions`): an adapter that offers "for this session" or "decline" unasked gets refused.
- **SDK 2.0 (step 2 of section 7):** an unhandled request is answered method-not-found, not with a made-up success. But every `session/update` is validated by the connection before any handler runs, and an unknown update kind is logged to the console with the whole frame and dropped. The adapter reads the stream below the SDK (`acp/acp-adapter.ts`, `streamOf`) so such updates become `unmapped_event` notices.
- **Real OpenCode traffic** (1.19.4, a fake OpenAI-compatible model through project config): the first `tool_call` is `pending` with a bare title and only `{cwd}` as input, and the real input and title arrive on the `in_progress` update; the permission request offers once, always and reject; `PromptResponse.usage` carries tokens although it is an unstable field. The mapper therefore holds a `pending` call back until it runs or asks permission.
- **OpenCode asks twice** for some commands (the command, then the folder); each ask is its own approval.

## 9. Claude Code and Codex through ACP, again (2026-11-14, ticket #157)

Upstream closed most of section 1's list: `@agentclientprotocol/sdk` 2.6.0 (its `/unstable` entrypoint, which the adapter now imports throughout) carries the sub-agents RFD (`clientCapabilities.subagents`, `subagent_update`, `session_message`, `session` tool call content, child `session/cancel`) and the token split in `PromptResponse.usage`; `@agentclientprotocol/claude-agent-acp` 0.107.0 and `@agentclientprotocol/codex-acp` 2.6.0 speak it, and both advertise `_session/steering`. Recorded live against real `claude` 2.1.310 and `codex` 0.164.0 (the catalogue's pins, through `CLAUDE_CODE_EXECUTABLE` and `CODEX_PATH`) with the fake Messages and Responses APIs of `apps/server/src/harnesses/fake-models.ts`; the probes were throwaway scripts, the lasting record is `acp/acp-claude.integration.test.ts` and `acp/acp-codex.integration.test.ts`.

What the recordings showed:

- **Sub-agents, Claude Code.** `subagent_update` (title "Helper", description the agent type, `capabilities.cancel`, `state: running`), then the launch's prompt as a `session_message` on both sides with the Agent call's id as `messageId`, the child's own updates on its session id, `state: idle` with `end_turn`, and the child's answer as a `session_message` to the parent. The Agent call itself is never shown. Claude Code 2.1.310 runs agents in the background by default, so the child often ends after the parent's prompt answered. A child's session also sends `config_option_update`s for its own agent and model, which say nothing new.
- **Sub-agents, Codex.** No `session_message` at all: `subagent_update` with the task as `description` and no title, `running`, `capabilities.cancel`, a `cwd`, the child's updates, `idle`. The `wait_agent` call stays a parent tool call, with the child's thread id in `rawInput.receiverThreadIds`. Its tools are a `multi_agent_v1` namespace (`spawn_agent`, `wait_agent`, `send_input`, `close_agent`, `resume_agent`) once `[features] multi_agent = true`.
- **JetBrains' extensions decide the sub-agent form.** Both packages give background tasks (`async_task_*`, `_session/async_task/stop`) and Claude Code's predicted next prompt only to a client that declares `_meta.jetbrains.air`, and declaring it switches sub-agents to the older private form (`subagent_spawned`, `subagent_state_update`, no per-child cancel). TurnPanel declares the standard form only, and gets Claude Code's background work and suggestions from its raw SDK messages (`_meta.claudeCode.emitRawSDKMessages` on `session/new`, delivered as `_claude/sdkMessage`): `task_*`, `background_tasks_changed`, `prompt_suggestion`, `rate_limit_event` and `result`. Stopping one background command stays JetBrains-only.
- **Modes.** claude-agent-acp starts in its own `auto` and must be set to the job's mode; it confirms with a `config_option_update`, often before it answers `session/set_mode`. codex-acp's modes are fixed pairs (`read-only`, `workspace-write`, `agent` with an automatic reviewer, `agent-full-access`); its "Ask first" equivalent denies a writing command in the sandbox rather than asking, and asks only when Codex requests to run outside it (`sandbox_permissions: "require_escalated"`).
- **Output and options.** codex-acp sends a command's output, to a client without terminals, as `_meta.terminal_output_delta.data` on `tool_call_update` (plain text), with `terminal` content blocks the client can't render. Its approval for an escalated command offers only "Yes, proceed" and "No, and tell Codex what to do differently"; ordinary commands add "don't ask again for this command in this session" (`allow_for_session`, in memory) and a prefix rule written to `~/.codex/rules`.
- **Tokens.** Neither package wrote the MCP bearer token TurnPanel passes in `mcpServers` to the home folder.

Verdict, after a second pass the same day: the ACP adapter is the only driver of both; the stream-JSON and app-server adapters are gone. What closed the gaps the first pass left: Claude Code's background commands are stopped by stopping, as the job's user, the processes that hold their output file open (Claude Code puts each in a process group of its own and then reports it killed); questions arrive as form elicitations in fixed shapes (`question_<n>`/`_custom`, Codex's `<id>`/`_note` with "None of the above") and are asked as questions; Codex's MCP server, memories and questions are its session config (`CODEX_CONFIG`), with the MCP token in the environment; a Codex turn that failed ends `end_turn` after its error as text, but with a `systemError` thread status, which fails it. What stays different: codex-acp's modes that ask all need Codex's bubblewrap sandbox (its legacy Landlock sandbox refuses to run under the app server, and custom permission profiles still sandbox), so in a space without user namespaces Codex's Ask modes refuse to start and Always allow is the way; Codex's `untrusted` approval policy is gone from its config, so Ask first is the read-only sandbox; Claude Code's "always" for a command, which it would write to the project's settings, is TurnPanel's own for the job instead of a rule in the person's settings. All of it is in `acp/acp-parity.test.ts` and the two real-binary suites.
