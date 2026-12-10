---
name: interactive-terminal
description: Use shared interactive terminals for servers, watchers, REPLs, TUIs and sensitive person handoffs.
---

Start `terminal.start` for long-running or interactive work: servers and watchers, REPLs, installers that ask questions, TUIs, ssh and database shells. Use a one-shot command for brief noninteractive work.

1. Start the command in the job's working directory. Tell the person it exists and can be opened under the job in the sidebar.
2. Call `terminal.read` with `waitFor` for the ready line or prompt. Do not sleep to guess when it is ready. Use snapshot for a TUI. Keep the returned cursor when checking output later.
3. Use `terminal.send` for text and keys such as Enter, Ctrl-C, Tab and arrows.
4. For passwords, 2FA, payments or anything sensitive, call `terminal.handToPerson` with a short reason. Never ask for a secret in chat. The person enters it directly in the terminal and presses I'm done, in the request panel or on the terminal. While they control it, agent input is paused and agent output is hidden. The call waits about 45 seconds; if it answers `finished: false`, call it again with the same sessionId to keep waiting (the person is not asked twice). Don't type or start another terminal for the same step meanwhile.
5. Report ready URLs; check `ports.list` for a server's listening port. Check sessions periodically with `terminal.list` and `terminal.read`.
6. Stop sessions you started when finished unless the person wants them kept.
