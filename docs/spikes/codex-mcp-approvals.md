# Codex MCP approvals, ticket #158

## Observed failure

On 2026-11-14, the implementing Codex job initially rejected the Development
app's `report_progress` tool with `MCP tool call requires approval, but approval
policy is never`. `context.get` still worked. The job's approval policy was
`never`, its sandbox was `workspace-write`, and Git metadata was read-only.
After the job's environment was changed to external/full access, the same job
could call `jobs.list`, the Development app's `list_tickets`, `jobs.setTitle`
and `files.write` without an approval. The file smoke test wrote and deleted
one scratch file in the ticket worktree. A title longer than the API limit was
correctly rejected as invalid input, independently of permissions; a valid title
call reached the handler and retained the person's existing title.

The on-disk Codex config had no `approval_policy`, `sandbox_mode` or MCP server
entries. Managed jobs receive those through app-server RPC. The prior adapter
started `codex app-server` with update checks, analytics and feedback disabled,
and `-c sandbox_mode` from its namespace probe. It sent `approvalPolicy: never`
on thread start/resume and turn start, and a thread config containing:

```toml
[mcp_servers.turnpanel]
# URL and bearer_token_env_var are supplied by the job, never a literal token.
default_tools_approval_mode = "approve"
```

That default is insufficient when a per-tool rule asks for approval. It also
left the adapter's automatic approval handling disabled on an initially
Always allow session; previously it was enabled only after switching modes.
The replacement keeps the approval channel open with `on-request` and enables
that handling at session construction. The server default remains `approve`.
No sandbox capability is widened to solve MCP approvals.

The live MCP endpoint before this change sent `readOnlyHint: true` for
`jobs.list` and `false` for `jobs.setTitle`, `files.write` and the Development app's `list_tickets`. All four had
`openWorldHint: false`; none had destructive or idempotent hints. App tools
were classified as Act regardless of their actual effects. The new projection
and optional manifest annotations distinguish effects from access, and retain
connected MCP servers' own hints. Existing unannotated app tools remain
conservative until their authors supply hints.

## Repeatable validation

`apps/server/src/harnesses/codex/codex-adapter.integration.test.ts` runs the
installed Codex 0.164.0 app server against a local scripted Responses API and
MCP server, without provider credentials or charges. It covers read-only
`jobs_list` and `apps_demo_list_tickets`, and changing `jobs_setTitle` and
`files_write`, under both Always allow and Ask first. A per-tool prompt rule is
included in startup config. Calls in Ask first remain unexecuted until the
approval card is answered. Always allow completes without an approval card.

Adapter tests also inject a real-format MCP approval request into an initially
Always allow session and assert acceptance, while ordinary elicitation stays
interactive. Mode changes restart the process to refresh MCP defaults. Tests
check thread and turn policy generation for every supported mode and that
startup does not set `approval_policy`: Codex 0.164.0 rejects startup
`untrusted`, while its thread API still accepts that policy.

`packages/api/src/tool-annotations.test.ts` covers every static registry tool.
MCP transport, installed-app and connected-integration tests check the hints
that actually reach a listing, including a non-destructive remote mutation.
The mode matrix and sandbox configuration are documented in
[the harness contract](../specs/harnesses.md#7-permission-modes).
