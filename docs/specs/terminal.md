# Interactive terminals

## Ownership and execution

The existing terminal service owns both personal shells and intentional job terminals. `terminal.start` starts a real guest PTY using the job owner's OS account, working directory and delivered environment. Its guest process carries the job ID, so port discovery attributes servers to that job. Ordinary harness background tasks never become terminal entries.

A space holds at most 32 live terminals, a job at most five and a member at most five. Concurrent launches reserve capacity before awaiting the guest. An archived job cannot launch a terminal; archiving or deleting it stops its sessions, and archiving also ends every other process the job and its helpers left in the space (SIGTERM, then SIGKILL, as a takeover does). Job sessions keep running without viewers and across ordinary later job turns. Takeover, moving a job and stray-process cleanup end all job processes, including terminals, through the existing guest launcher. Terminal access checks current ownership as well as the session job ID, so a new owner cannot reach the previous owner's session. After server restart, PTYs whose screens the service no longer owns are stopped before new terminals launch; reconnecting people retain existing screens. File-mode secret removal uses the same job ID as the PTY process, while each terminal keeps its own egress binding lifetime. Ended sessions retain their screen and exit code for 60 seconds, then disappear.

Personal shells retain their existing owner-only rules and idle timeout. Job terminals are visible to members with Act access in the space. A space-owned automation terminal can be controlled by space admins through the broker. Another member may watch, but cannot type, resize, stop or restart until the owner explicitly hands them control with `terminal.control`. A job token can access only its own sessions. The existing broker checks space membership, caller exposure and access before the service checks session ownership.

## Screen and transport

The existing `terminal:<spaceId>:<terminalId>` realtime channel carries a replay of the current headless xterm state, live base64 output, state changes and the final exit code. Unicode 11 width tables match the browser. A new subscriber resets and hydrates from the bounded screen snapshot before applying later output. Attaching and detaching never creates or kills a job process. Resize changes the PTY and screen together. Scrollback is bounded to 5000 rows per screen, with at most 500 columns and 200 viewport rows.

`state` contains the terminal summary, a per-viewer writable flag and optionally `typing: agent | person`. Read-only viewers follow the authoritative dimensions and send neither input nor resize. Summary includes the job, owner, title, controller, waiting reason, size and last output time. A quiet question-shaped final line marks the session waiting for input; sending input clears that heuristic. Explicit sensitive handoffs remain waiting until the person finishes.

## Agent API

- `terminal.start`: optional command, cwd, env, title and size; returns sessionId, terminalId and topic.
- `terminal.send`: sessionId, input and optional Enter, Ctrl-C, Ctrl-D, arrows, Tab or Esc keys.
- `terminal.read`: optional since cursor, snapshot, waitFor literal text or regex and timeoutMs (at most 30 seconds). Without a pattern, waits for 150 ms of quiet. Waiting wakes on output or state changes; screen rendering and regex matching are cached until new output arrives. Returns cleaned output, cursor, matched, timedOut, truncated, running and exitCode. Omitted since advances from the previous read. Snapshot reads the active screen including TUIs. Normal reads feed only new output through an emulator, collapsing redraws and stripping ANSI. Raw pending output is capped at 128 KiB; answers at 32 Ki characters with an explicit truncation marker. Regex runs in an isolated worker with a 250 ms execution limit.
- `terminal.list`: job callers see only their sessions; people see their own shells and shared job sessions.
- `terminal.stop`: ends a session and everything it started, background jobs and child processes included (SIGHUP, then SIGKILL after a second, through the guest's process-tree signal), and answers once the process has ended (at most a few seconds), so the next `terminal.list` or `terminal.read` already shows it exited. A terminal whose shell ends by itself takes what it left running with it, since nothing would show or stop it afterwards (ticket #204). `terminal.restart` is a person action that restarts its original command, cwd and environment.
- `terminal.handToPerson`: blocks agent input, hides output from agents and asks the person through the existing elicitation/request panel, with an Open terminal link and a completion acknowledgement.
- `terminal.control`: a person takes control or gives it back; the owner can explicitly name another member to hand control to.

The effective job permission mode governs start and send. Plan refuses; Ask first and file-edit modes use the existing request panel for explicit per-action approval; Auto and Always allow act directly. A rejected approval never sends input or starts a process. Start and stop are recorded in activity.

## Sensitive input

Person keystrokes travel directly from the realtime channel to the PTY, never to job events or tool calls. PTY echo-off password prompts remain hidden naturally. While a person controls a job terminal, no output enters the agent's screen or pending output buffer. Agent reads return a hidden marker. Giving back discards the agent screen and pending output rather than copying sensitive cells from the human screen. Only subsequent output becomes readable. A process that independently prints sensitive data after control returns is subject to the normal secret-redaction boundary; agents should never request secrets in chat.

## UI and guidance

Intentional job terminals appear immediately under their job with a terminal icon, title, running or waiting status and activity dot. Every start, state change and end of a job terminal publishes `terminals.changed` on `space:<spaceId>:jobs` (bursts coalesced per space to one every 100 ms, an end at once), and the sidebar reads `terminal.list` again on it. The sidebar shows only running sessions and removes each row as soon as the list reports that the terminal ended. A slow poll covers a missed event. Clicking opens the existing Terminal page at that session, preserving the shared process. Closing its tab detaches; Stop ends it. Shared controls provide Take control/Give back, Ctrl-C, Restart, Stop, Copy output and Open in new window. The existing mobile key bar and xterm soft keyboard handling apply. Tool steps have friendly terminal labels and direct session links. Waiting terminals also inform the job row's background status.

Both MCP instructions and context.get carry guidance on interactive versus one-shot execution, waiting for readiness, sensitive handoffs, port discovery and cleanup. The shipped interactive-terminal skill reinforces it.

This extends the earlier personal-terminal-only contract in screens.md and api.md to port v1's intentional interactive sessions. The implementation uses the existing guest PTY and screen owner, rather than v1's Electron-specific process registry or compatibility formats.
