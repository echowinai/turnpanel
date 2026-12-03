# Ticket #118 review evidence

Before and after component screenshots at 1280×800, rendered with the actual
`JobRow`, `AgentGroupRow`, `QuietLine` and `ToolRow` components and bundled design
tokens/fonts in a temporary Vite fixture. These are controlled review fixtures,
not screenshots of a signed-in production job. The before fixture reproduces the
three fallback lines; after shows the agent group, running child and compact row.

![Before](before.png)

![After](after.png)

The recorded protocol fixture is
`apps/server/src/harnesses/codex/fixtures/subagent-activity.jsonl`, from Codex
0.166.0 with multi-agent v2 and a local scripted provider. In this protocol the
activity carries only `agentThreadId`, `agentPath`, `kind`, and optional model and
effort. The task name in the path (`billing`) supplies the initial title. A child
user message or thread preview, when supplied, supplies its task title and prompt.
The recorded v2 run supplies neither a user-message item nor a nonempty preview;
TurnPanel does not invent that missing prompt. Its assistant reply is recorded in
the child's own transcript. Older collaboration runs retain their full prompts.

Upstream protocol reference:
[OpenAI Codex ThreadStartResponse](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/json/v2/ThreadStartResponse.json).

Validation uses Node 24.22.1. The VM is musl-based; the npm sqlite-vec binary needs
glibc. For database tests only, sqlite-vec 0.1.9 was compiled locally from its
upstream amalgamation with Zig targeting aarch64-linux-musl. Only the worktree's
untracked installed binary was replaced; no dependency or base image changed.

Focused checks: Codex mapper/adapter, native child-job service and transcript/UI
suites passed. Type checking and the production build passed. Full-suite and lint
runs also ran; the VM's existing browser live-view/app-renderer and process cleanup
failures, and the existing `llama-engine.real.test.ts` direct environment read,
prevent an entirely green repository run. The browser live-view and process cleanup
failures and lint rule were reproduced from a clean snapshot of the base revision.
The optional real Codex 0.166.0 adapter run passed five of six tests. Its approval
test still expects the command inside `detail`, while the current approval contract
puts it in `command`; the same assertion fails on the base snapshot. The protocol
recordings themselves ran successfully against the local provider.
