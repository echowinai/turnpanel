# Spike: driving pi in RPC mode

Package `@earendil-works/pi-coding-agent` 1.4.0 (npm latest at time of writing), Node 24, macOS. Everything below was read from the package's `docs/` and `dist/*.d.ts` and then run against a 40 line fake OpenAI-compatible server (`pi --mode rpc` for real). Scratch code: `/private/tmp/claude-501/-Users-kaushal-workspace-turnpanel-v2/1c33523b-5f88-4ca9-8b5b-38e7c0494f90/scratchpad/spike-pi/` (`fake.mjs`, `drive.mjs`, `ext/turnpanel.ts`). v1 never used pi (no match for `pi-coding-agent`, `earendil` or `--mode rpc` under `apps/desktop/src`), so there is nothing to port.

## 1. Recommendation and gaps

**Go.** pi's RPC mode is a clean fit for the `HarnessAdapter` contract: strict JSONL, correlated responses, steering, abort, model switch, compaction, resumable sessions, extension hooks that can block tool calls on a host decision, and native MCP. The extension approach in harnesses.md §4 works as written, with the changes below.

How we should run it:
- `pi --mode rpc --session-id <jobId> --session-dir /space/.pi/sessions --provider <p> --model <id> -e /opt/turnpanel/pi-ext/index.ts --offline` with env `PI_CODING_AGENT_DIR=/space/.pi/agent`, `PI_TELEMETRY=0`, `PI_OFFLINE=1`, cwd = the job workdir. `--session-id` lets us choose the session id ourselves, so `resumeFrom` is just the same id again (no id lookup step).
- Write `models.json` (provider, `baseUrl`, `api`, `apiKey: "$ENVNAME"`, model list) into the agent dir per launch. Keys stay in the process env, never on disk.
- Treat `agent_settled` as the end of a turn, never `agent_end`.

Gaps and surprises, ranked:
1. **Spec says "pi's MCP client"; pi has one, but it is better not to use it for the registry.** pi has built-in MCP (stdio and streamable HTTP, `mcp.json`, `pi.registerMcpServer()`), exposed as `mcp__<server>__<tool>` with `codemode`/`deferred` exposure by default, which pulls in its `codemode` and `tool_search` tools. Our `tools.search/describe/call` triad is simpler: register three plain tools from the extension that call `/mcp/spaces/<id>` ourselves (or `registerMcpServer` with `exposure: "direct"` and a 3-tool server). Not run; documented only. See §5.
2. **Tool names cannot contain a dot** for OpenAI and Anthropic function calling (`^[a-zA-Z0-9_-]{1,64}$`). `tools.search` must be registered as `tools_search` (I ran `tools_search`; a dotted name was not tried against a real provider). Adapter maps `tools_*` to `category: "turnpanel"`.
3. **No structured approval event.** pi core has no approvals; the extension's `tool_call` handler calls `ctx.ui.select/confirm`, which becomes an `extension_ui_request` with only `title` and `options` (strings). Put JSON in the title (`{approvalId, callId, tool, input, cwd}`) and parse it in the adapter. `tool_execution_start` is emitted BEFORE the approval request, so the job view shows a running tool that is really waiting; the adapter should hold `tool.started` until it knows no approval is pending, or emit `approval.requested` with `callId` immediately after. Dialog `timeout` is optional and omitting it waits forever (matches jobs.md §4).
4. **Commands are handled concurrently, not in order.** E.g. `set_model` sent before `prompt` answered after the prompt's first events; `get_messages` right after `switch_session` returned `[]`. The adapter must await each response before sending the next dependent command.
5. **Retry hides failure.** A provider 500 produces `agent_end willRetry:true`, `auto_retry_start` (3 attempts, 2s, 4s, 8s backoff), and only the last attempt ends with `auto_retry_end success:false` then `agent_settled aborted:false`. A failed turn is therefore detected from the last assistant `stopReason: "error"` plus `auto_retry_end`, not from `agent_settled`. Retry can be turned off with `set_auto_retry`.
6. **`model` list is fixed at process start.** `models.json` is not re-read by `set_model` over RPC (tested: added `fake-9` to the file, still "Model not found"). Mid-job switching works only among models already configured. Options: write all picker models into `models.json` at launch, or have the extension call `pi.registerProvider()` at runtime (documented as immediate; not run).
7. **The first `message_start`/`message_end` of every run is `role: "system"`** (the full prompt sections and tool list). Skip it (never forward: large, may contain context). Tool results also arrive as `role: "toolResult"` message events and user messages as `role: "user"`.
8. **Steering has no distinct event.** A steer shows as `queue_update` (queued) and later a plain `message_start/end role:"user"` after the current turn's tools finish. The adapter maps the `queue_update`-then-user pair to `steer.user` (it knows the text from the `steer` call).
9. **Cost is computed by pi** (`usage.cost.total`, from catalog prices; zero for custom endpoints). job-events.md §6 says `usage` never estimates cost; set `costUsd` only for hosted-model sources and treat pi's figure as an estimate (omit it).
10. **Outside calls from pi itself:** model catalog refresh from pi.dev, update checks, install telemetry and provider attribution headers (`PI_TELEMETRY`, `enableInstallTelemetry`). `--offline`/`PI_OFFLINE=1` disables automatic network activity. This must go through our config module (AGENTS.md) and be the default.
11. **Built-in extensions load by default** (`mcp`, `llama.cpp`, `codemode`, `tool-search`; they add `/mcp` and `/llama` commands). We can drop to ours with `--no-extensions -e <ours>` or `"extensions": ["-builtin:llama.cpp", ...]` in settings.
12. **Cancelled abort leaves queued steering in place** (`abort` while a steer was queued: the steer was not delivered within the test window). Call `clear_queue` before `abort` if "stop" must drop it.
13. Project trust: files under the workdir's `.pi/` (extensions, settings) need trust; use `--no-approve` (ignore project-local files) since the space folder is untrusted.
14. Extension `ctx.ui.*` methods work in RPC mode (`hasUI: true`); `custom()` does not.

## 2. Protocol reference

### Invocation and framing
```
pi --mode rpc [--provider P] [--model ID|P/ID[:thinking]] [--session-id ID | --session PATH|ID | --continue | --no-session]
   [--session-dir DIR] [--name N] [-e EXT]... [--no-extensions] [--no-mcp] [--tools a,b] [--no-approve] [--offline] [--append-system-prompt TEXT|FILE]
```
Strict JSONL on stdin and stdout, one object per line, LF terminated (strip optional CR). Do not split on U+2028/2029 (Node `readline` does). stdout carries only protocol records, stderr is diagnostics. Closing stdin shuts pi down cleanly. Every command takes an optional `id`; the response repeats it. `@file` args are rejected in RPC mode. Malformed input gives `{"type":"response","command":"parse","success":false,"error":...}`.

### Commands (`RpcCommand`, from `dist/modes/rpc/rpc-types.d.ts`)
```ts
type RpcCommand = { id?: string } & (
  | { type: "prompt"; message: string; images?: ImageContent[]; streamingBehavior?: "steer" | "followUp" }
  | { type: "steer"; message: string; images?: ImageContent[] }
  | { type: "follow_up"; message: string; images?: ImageContent[] }
  | { type: "abort" } | { type: "clear_queue" } | { type: "abort_retry" } | { type: "abort_bash" }
  | { type: "new_session"; parentSession?: string }
  | { type: "get_state" } | { type: "get_messages" } | { type: "get_commands" } | { type: "get_session_stats" }
  | { type: "get_entries"; since?: string } | { type: "get_tree" } | { type: "get_last_assistant_text" }
  | { type: "get_available_models" } | { type: "get_available_thinking_levels" }
  | { type: "set_model"; provider: string; modelId: string } | { type: "cycle_model" }
  | { type: "set_thinking_level"; level: ThinkingLevel } | { type: "cycle_thinking_level" }
  | { type: "set_steering_mode" | "set_follow_up_mode"; mode: "all" | "one-at-a-time" }
  | { type: "compact"; customInstructions?: string }
  | { type: "set_auto_compaction" | "set_auto_retry"; enabled: boolean }
  | { type: "bash"; command: string; excludeFromContext?: boolean }
  | { type: "export_html"; outputPath?: string }
  | { type: "switch_session"; sessionPath: string } | { type: "fork"; entryId: string } | { type: "clone" }
  | { type: "get_fork_messages" } | { type: "set_session_name"; name: string });

type RpcResponse = { id?: string; type: "response"; command: string } &
  ({ success: true; data?: unknown } | { success: false; error: string });
// data: prompt/steer/follow_up -> { disposition: "started" | "queued" | "handled" }   (handled = extension consumed it, no run follows)
//       get_state -> RpcSessionState; set_model -> Model; compact -> CompactionResult; clear_queue -> { steering: string[], followUp: string[] }

interface RpcSessionState {
  model?: Model<any>; thinkingLevel: ThinkingLevel; isStreaming: boolean; isCompacting: boolean;
  steeringMode: "all" | "one-at-a-time"; followUpMode: "all" | "one-at-a-time";
  sessionFile?: string; sessionId: string; sessionName?: string;
  autoCompactionEnabled: boolean; messageCount: number; pendingMessageCount: number;
}
```
`prompt` while streaming without `streamingBehavior` fails: `"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."` (observed). `compact` on a tiny session fails with `Nothing to compact (session too small)` (observed; `compaction_start/end` events still fire).

### Extension UI sub-protocol
```ts
type RpcExtensionUIRequest = { type: "extension_ui_request"; id: string } & (
  | { method: "select"; title: string; options: string[]; timeout?: number }
  | { method: "confirm"; title: string; message: string; timeout?: number }
  | { method: "input"; title: string; placeholder?: string; timeout?: number }
  | { method: "editor"; title: string; prefill?: string }
  | { method: "notify"; message: string; notifyType?: "info" | "warning" | "error" }
  | { method: "setStatus"; statusKey: string; statusText?: string }
  | { method: "setWidget"; widgetKey: string; widgetLines?: string[]; widgetPlacement?: "aboveEditor" | "belowEditor" }
  | { method: "setTitle"; title: string } | { method: "set_editor_text"; text: string });
type RpcExtensionUIResponse = { type: "extension_ui_response"; id: string } &
  ({ value: string } | { confirmed: boolean } | { cancelled: true });   // dialogs only; no command response
```

### Events (stdout, shared with `--mode json`; no session header in RPC)
```ts
// Run lifecycle
{ type: "agent_start" } | { type: "agent_end"; messages: AgentMessage[]; willRetry: boolean }
| { type: "agent_settled"; aborted: boolean }           // the real end: no retry, compaction or queued work left
| { type: "turn_start" } | { type: "turn_end"; message: AssistantMessage; toolResults: ToolResultMessage[] }
// Messages (system, user, assistant, toolResult all pass through these)
| { type: "message_start"; message: AgentMessage } | { type: "message_end"; message: AgentMessage }   // end = authoritative
| { type: "message_update"; usage: Usage; assistantMessageEvent:
      | { type: "text_start" | "thinking_start"; contentIndex: number }
      | { type: "text_delta" | "thinking_delta" | "toolcall_delta"; contentIndex: number; delta: string }
      | { type: "text_end" | "thinking_end"; contentIndex: number; content: string }
      | { type: "toolcall_start"; contentIndex: number; id: string; toolName: string }
      | { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall } }
// Tools
| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: any }
| { type: "tool_execution_update"; toolCallId: string; toolName: string; args: any; partialResult: ToolResult }  // bash: cumulative text
| { type: "tool_execution_end"; toolCallId: string; toolName: string; result: ToolResult; isError: boolean; durationMs?: number }
// State
| { type: "queue_update"; steering: string[]; followUp: string[] }
| { type: "entry_appended"; entry: SessionEntry } | { type: "session_info_changed"; name?: string }
| { type: "thinking_level_changed"; level: ThinkingLevel }
| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
| { type: "compaction_end"; reason: string; result?: CompactionResult; aborted: boolean; willRetry: boolean; errorMessage?: string }
| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
| { type: "summarization_retry_scheduled" | "summarization_retry_attempt_start" | "summarization_retry_finished"; ... }
| { type: "bash_execution_update"; id?: string; delta: string }     // RPC `bash` command only
| { type: "extension_error"; extensionPath: string; event: string; error: string }
| RpcExtensionUIRequest

// Message shapes (docs/message-types.md)
type ToolResult = { content: (TextContent | ImageContent)[]; details?: unknown; structuredContent?: unknown };
interface AssistantMessage { role: "assistant"; content: (TextContent | ThinkingContent | ToolCall)[]; api: string; provider: string;
  model: string; usage: Usage; stopReason: "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred";
  errorMessage?: string; responseId?: string; durationMs?: number; timestamp: number }
interface ToolCall { type: "toolCall"; id: string; name: string; arguments: Record<string, any> }
interface ThinkingContent { type: "thinking"; thinking: string; redacted?: boolean }
interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning?: number; totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } }
```
Observed ordering for a tool turn: `agent_start, turn_start, message(system), message(user), message(assistant: toolCall) [text/toolcall_* updates], tool_execution_start, tool_execution_update*, tool_execution_end, message(toolResult), turn_end, turn_start, message(assistant text), turn_end, agent_end, agent_settled`. Built-in tools: `read`, `bash`, `edit`, `write` by default (`grep`, `find`, `ls`, `powershell`, `codemode`, `tool_search` are optional).

## 3. Models, config, sessions

**Endpoints.** `<agent-dir>/models.json` (agent dir = `PI_CODING_AGENT_DIR`, default `~/.pi/agent`):
```json
{"providers":{"fake":{"baseUrl":"http://127.0.0.1:18080/v1","api":"openai-completions","apiKey":"$TP_FAKE_KEY",
  "models":[{"id":"fake-1","name":"Fake One"}]}}}
```
`api` is `openai-completions`, `openai-responses`, `anthropic-messages` or `google-generative-ai`; `apiKey` is a literal, `$NAME`/`${NAME}` env interpolation (verified: request carried `Bearer key-from-env`), or `!command`. Also `headers`, `compat`, `authHeader`, `modelOverrides`. For Anthropic use the built-in provider: `ANTHROPIC_API_KEY` env, optionally `{"providers":{"anthropic":{"baseUrl":"https://gateway/..."}}}` to redirect (models and auth unchanged). Key precedence: `--api-key` flag, `auth.json`, `models.json` apiKey, env. `--api-key` shows in the process list, so prefer env interpolation. Runtime per-session model: `set_model {provider, modelId}` works only for models already loaded (see gap 6); `--model provider/id[:thinking]` at launch. Thinking: `set_thinking_level`.

**Sessions.** JSONL tree file, version 3: header `{"type":"session","version":3,"id","timestamp","cwd"}` then entries (`model_change`, `thinking_level_change`, `message`, `compaction`, `custom`, `context_edit`...) each with `id` and `parentId`. Location: `<agent-dir>/sessions/<cwd-slug>/<timestamp>_<uuid>.jsonl` by default; override with `--session-dir`, `PI_CODING_AGENT_SESSION_DIR` or `sessionDir` (highest wins: flag). Resume: `--session <path|partial uuid>` (verified: file appended, 7 to 9 lines), `--continue`, `--session-id <id>` (create-or-open with our id; cannot combine with `--session/--continue/--resume`), or in-process `switch_session {sessionPath}`. Resuming restores the saved model unless `--model` is passed (verified: our `--model fake-1` won over saved `fake-2`). HOME in the VM is fine: set `PI_CODING_AGENT_DIR` and `--session-dir` explicitly to `/space/.pi/...` per harnesses.md §4; the per-person user needs write access to that tree.

## 4. Extension API

Load: `-e <path.ts|js|dir>` (repeatable; TypeScript via jiti, no build), or `<agent-dir>/extensions/`, `.pi/extensions/` (project, trust-gated), or `extensions` in settings, or a pi package. Default export is a factory `(pi: ExtensionAPI) => void | Promise<void>`; do not start processes in the factory (use `session_start`, clean up in `session_shutdown`).

```ts
registerTool<P extends TSchema>(tool: ToolDefinition<P>): void;   // name, label, description, promptSnippet?, promptGuidelines?,
   // parameters (TypeBox), execute(id, params, signal, onUpdate, ctx) => { content, details, structuredContent?, isError? },
   // exposure?: "direct"|"model-only"|"codemode"|"deferred"|"hidden", annotations?: ToolAnnotations, namespace?
on("tool_call", (e: ToolCallEvent, ctx) => Promise<ToolCallEventResult | void>): () => void;
interface ToolCallEventResult { block?: boolean; reason?: string; terminate?: boolean }  // mutate e.input in place to rewrite args
// ToolCallEvent = { type:"tool_call"; toolCallId; parentToolCallId?; toolName; input } (typed per built-in: bash, read, edit, write, ...)
on("before_agent_start", (e: { systemPrompt: string; systemPromptOptions: NormalizedBuildSystemPromptOptions;
     messageType: "user"|"custom"; prompt?: string }, ctx) => { message?, systemPrompt? } | void);
interface BuildSystemPromptOptions { customPrompt?; forceSystemPrompt?; selectedTools?; toolSnippets?; promptGuidelines?: string[];
   appendSystemPrompt?: string; sections?: Record<string,string>; cwd: string; contextFiles?; skills? }
registerFlag(name, { type: "boolean"|"string", default?, description? }); getFlag(name);
registerProvider(name, ProviderConfig) / unregisterProvider(name);     // immediate after load
registerMcpServer(name, McpServerConfig) / unregisterMcpServer(name);
// ExtensionContext: ui (select/confirm/input/notify...), mode ("rpc"), hasUI (true), cwd, sessionManager, modelRegistry, model,
//   isIdle(), signal, abort(), shutdown(), compact(), getSystemPrompt(), getContextUsage()
// Other events: input, session_start, session_shutdown, turn_end, agent_before_settle, agent_settled, message_end, tool_result,
//   context, before_provider_request, session_before_compact ...
```
Block-until-host-decision (verified): `tool_call` handler `await ctx.ui.select(title, ["Allow once","Reject"])` emits `extension_ui_request`; pi waits for `extension_ui_response`. Rejecting returns `{block:true, reason}`, the model sees a tool result with `isError:true` and text `reason`. A handler that throws blocks the tool (fail closed). System prompt addition (verified): `systemPromptOptions.sections = {...sections, turnpanel_context: "..."}` in `before_agent_start`; the text shows up in the session's system message. Alternatives: `--append-system-prompt`, `<agent-dir>/APPEND_SYSTEM.md`, skills dir `<agent-dir>/skills`.

## 5. MCP

pi supports MCP natively (docs/mcp.md): stdio and streamable HTTP (no SSE), config `<agent-dir>/mcp.json` and trust-gated `.pi/mcp.json` (`{"mcpServers":{"turnpanel":{"url":"http://turnpanel.internal/mcp/spaces/spc_x","headers":{"Authorization":"Bearer ${TP_JOB_TOKEN}"},"exposure":"direct"}}}`), `pi mcp add|list|login`, or `pi.registerMcpServer()` from an extension (per session, not persisted). Tools appear as `mcp__<server>__<tool>`, and MCP calls pass through the same `tool_call` hook, so approvals apply. Default exposure `codemode` hides tools behind `codemode`/`tool_search`; use `direct` for a small set. `--no-mcp` turns it off. Not exercised here (no MCP server built); config shape is from the docs. Preferred for us: extension-registered `tools_search/tools_describe/tools_call` (small, no codemode, stable names, `category: "turnpanel"`), keeping the MCP client path as a fallback.

## 6. Mapping pi events to JobEvent (job-events.md §2-3)

| pi | JobEvent | Notes |
|---|---|---|
| prompt command sent | `turn.started`, `message.user` | pi's user `message_end` confirms; `messageId` ours (pi has none). Attachments become `images` (base64) or paths in the text |
| `message_update` `text_delta` | `message.delta` | `messageId` = our id per assistant message (counter on `message_start role:assistant`) |
| `message_end` assistant | `message.assistant` (text parts joined), `thinking` per thinking block, `usage` | `usage` from `message.usage` (`input`, `output`, `cacheRead`->`cachedInputTokens`); omit `costUsd` (gap 9) |
| `thinking_delta` / `thinking_end` | `thinking.delta` / `thinking` | `ThinkingContent.redacted` -> `hidden: true` |
| `tool_execution_start` | `tool.started` | `callId`=`toolCallId`; category from name: `read`->read, `edit`/`write`->edit, `bash`->execute, `tools_*`->turnpanel, `mcp__*`->other, else other. `locations` from `args.path` |
| `tool_execution_update` | `tool.output` | `partialResult` is cumulative for bash: send only the new suffix |
| `tool_execution_end` | `tool.ended` | `isError`->`error`; a blocked call is `error` with the reason (or `cancelled` if rejected by a person). Large `result` -> blob (`OutputRef`); `edit` diff from `result.details` |
| `extension_ui_request` select/confirm from our ext | `approval.requested` | parse JSON in `title`; `options` map to `allow_once` / `reject_once` (+ `allow_always` only if our ext implements a rule store, which jobs.md §4 says to keep in pi's own settings: gap) |
| our `extension_ui_response` | `approval.resolved` | `by` from the broker |
| `extension_ui_request` notify | `notice` | `level` from `notifyType`; other fire-and-forget methods ignored |
| `queue_update` + later user `message_end` | `steer.user` | |
| `compaction_start` / `compaction_end` | `notice` code `compaction` (`manual`/`threshold`/`overflow`; failures `warning` with `errorMessage`) | |
| `auto_retry_start` | `notice` code `retry` (warning) | final failure also `error {code:"provider_error", retryable:false}` |
| `agent_settled` | `turn.ended` | outcome: `aborted:true` -> `stopped`; last assistant `stopReason:"error"` -> `failed` (+ `error`); else `done`. Process exit mid-run -> `interrupted` |
| `session_info_changed` | `job.title` | |
| `thinking_level_changed`, `entry_appended`, `turn_start/end`, `agent_start/end`, `message_start`, `toolcall_*`, `text_start/end` | (none) | `entry_appended`/unknown types: `notice unmapped_event` per spec |
| model switch (`set_model` response) | `job.model` (+ `model.loading` driven by our model manager, not pi) | |
| `plan.updated` | none in pi core | |

## 7. Captured transcripts (trimmed; `…` marks removed fields; system message omitted)

Text reply (prompt "say hi"):
```
{"id":"2","type":"response","command":"prompt","success":true,"data":{"disposition":"started"}}
{"type":"agent_start"}
{"type":"turn_start"}
{"type":"message_start","message":{"role":"system","content":"","sections":{…},"toolsAdded":[…]}}
{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":"say hi"}],"timestamp":1792951264870}}
{"type":"message_end","message":{"role":"user","content":[{"type":"text","text":"say hi"}],"timestamp":1792951264870}}
{"type":"message_start","message":{"role":"assistant","content":[{"type":"text","text":"Hello "}],…,"stopReason":"pending"}}
{"type":"message_update","usage":{…},"assistantMessageEvent":{"type":"text_start","contentIndex":0}}
{"type":"message_update","usage":{…},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"Hello "}}
{"type":"message_update","usage":{…},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"from the fake model."}}
{"type":"message_update","usage":{…},"assistantMessageEvent":{"type":"text_end","contentIndex":0,"content":"Hello from the fake model."}}
{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Hello from the fake model."}],"api":"openai-completions","provider":"fake","model":"fake-1","usage":{"input":40,"output":8,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":48,"cost":{…,"total":0}},"stopReason":"stop","responseId":"c1","rawStopReason":"stop","durationMs":12,"thinkingLevel":"off"}}
{"type":"turn_end","message":{…same…},"toolResults":[]}
{"type":"agent_end","messages":[…3],"willRetry":false}
{"type":"agent_settled","aborted":false}
```
Note the assistant `message_start` already contains the first chunk of content, so rely on `message_update`/`message_end`, not `message_start`, for text.

Tool call (bash), after the user message:
```
{"type":"message_start","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_1","name":"bash","arguments":{},"partialArgs":"","streamIndex":0}],…,"stopReason":"pending"}}
{"type":"message_update","usage":{…},"assistantMessageEvent":{"type":"toolcall_start","contentIndex":0,"id":"call_1","toolName":"bash"}}
{"type":"message_update","usage":{…},"assistantMessageEvent":{"type":"toolcall_delta","contentIndex":0,"delta":"{\"command\":\"echo hello from bash\"}"}}
{"type":"message_update","usage":{…},"assistantMessageEvent":{"type":"toolcall_end","contentIndex":0,"toolCall":{"type":"toolCall","id":"call_1","name":"bash","arguments":{"command":"echo hello from bash"}}}}
{"type":"message_end","message":{"role":"assistant","content":[{"type":"toolCall",…}],"usage":{"input":50,"output":10,…},"stopReason":"toolUse","rawStopReason":"tool_calls"}}
{"type":"tool_execution_start","toolCallId":"call_1","toolName":"bash","args":{"command":"echo hello from bash"}}
{"type":"tool_execution_update","toolCallId":"call_1","toolName":"bash","args":{…},"partialResult":{"content":[]}}
{"type":"tool_execution_update","toolCallId":"call_1","toolName":"bash","args":{…},"partialResult":{"content":[{"type":"text","text":"hello from bash\n"}],"details":{}}}
{"type":"tool_execution_end","toolCallId":"call_1","toolName":"bash","result":{"content":[{"type":"text","text":"hello from bash\n"}],"structuredContent":{"output":"hello from bash\n","truncated":false,"exit_code":0,"wall_time_seconds":0}},"isError":false,"durationMs":3}
{"type":"message_start","message":{"role":"toolResult","toolCallId":"call_1","toolName":"bash","content":[{"type":"text","text":"hello from bash\n"}],"isError":false,"durationMs":3}}
{"type":"message_end","message":{"role":"toolResult",…}}
{"type":"turn_end","message":{…"stopReason":"toolUse"},"toolResults":[…]}
{"type":"turn_start"} … assistant text "The command printed hello." … {"type":"turn_end",…} {"type":"agent_end","messages":[…5],"willRetry":false} {"type":"agent_settled","aborted":false}
```

Approval round trip (extension `tool_call` hook, host answers "Reject"):
```
{"type":"tool_execution_start","toolCallId":"call_1","toolName":"bash","args":{"command":"echo hello from bash"}}
{"type":"extension_ui_request","id":"4e102820-…","method":"select","title":"TP approval: bash {\"command\":\"echo hello from bash\"} in /…/work","options":["Allow once","Reject"]}
   host -> {"type":"extension_ui_response","id":"4e102820-…","value":"Reject"}
{"type":"tool_execution_end","toolCallId":"call_1","toolName":"bash","result":{"content":[{"type":"text","text":"Rejected by TurnPanel approver"}],"details":{}},"isError":true}
{"type":"message_end","message":{"role":"toolResult",…,"isError":true}}   (model continues; then agent_settled aborted:false)
```
With "Allow once" the same request is followed by the normal `tool_execution_update/end` as above.

Provider error (fake server returns HTTP 500; one of three identical attempts shown):
```
{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"500: {\"message\":\"upstream exploded\",\"type\":\"server_error\"}","durationMs":10,…}}
{"type":"turn_end","message":{…"stopReason":"error"…},"toolResults":[]}
{"type":"agent_end","messages":[…3],"willRetry":true}
{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":2000,"errorMessage":"500: …"}
{"type":"entry_appended","entry":{"type":"context_edit","id":"c1826fc1","parentId":"611de458","targetId":"611de458","replacement":null}}
{"type":"agent_start"} {"type":"turn_start"} … same error message_end … {"type":"agent_end",…,"willRetry":true}
{"type":"auto_retry_start","attempt":2,"delayMs":4000,…}  …  {"type":"auto_retry_start","attempt":3,"delayMs":8000,…} …
{"type":"agent_end","messages":[…1],"willRetry":false}
{"type":"auto_retry_end","success":false,"attempt":3,"finalError":"500: {…}"}
{"type":"agent_settled","aborted":false}
```

Abort while streaming (`abort` sent mid-request, with one rejected and one queued steer before it):
```
{"id":"b","type":"response","command":"prompt","success":false,"error":"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."}
{"type":"queue_update","steering":["actually do Y"],"followUp":[]}
{"id":"c","type":"response","command":"steer","success":true,"data":{"disposition":"queued"}}
{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"aborted","errorMessage":"Request aborted",…}}
{"type":"agent_end","messages":[…3],"willRetry":false}
{"type":"agent_settled","aborted":true}
{"id":"d","type":"response","command":"abort","success":true}
```

Steer delivered (no abort): `queue_update{steering:["actually do Y"]}`, first assistant turn finishes, `queue_update{steering:[]}`, `message_start/end role:"user" "actually do Y"`, second assistant turn, `agent_end`, `agent_settled`.

Other responses seen: `set_model` ok returns the Model (`{"id":"fake-2","provider":"fake","api":"openai-completions","contextWindow":128000,…}`), unknown id returns `{"success":false,"error":"Model not found: fake/nope"}`; `get_commands` lists extension, prompt and skill commands (`/llama`, `/mcp` built in).
