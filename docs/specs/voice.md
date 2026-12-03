# Voice

## 1. Supported mode

Server Edition supports the Gemini Live voice agent only. A voice session has mode `agent` and engine `gemini`. Local speech recognition, speech synthesis, dictation, local voice-model downloads/imports and the dictation shortcut are removed. Existing saved local-voice preferences are ignored. Existing downloaded voice files may be removed by the administrator; upgrades never delete user files automatically.

A person's settings contain the Gemini voice and language. Organization defaults contain the `agent` switch. `voice.models.manage` is no longer registered. No ONNX speech runtime is bundled.

## 2. Service and audio

The server owns the Gemini connection and keeps the key out of the browser. `voice.start` creates one session per person and returns its stream topic; starting another replaces the first. Microphone audio flows over the existing WebSocket as 16 kHz PCM, and spoken output returns as 24 kHz PCM. State, transcript, error, flush and end events use the same topic. Session ownership, reconnect grace, idle expiry, audit and shutdown cleanup remain enforced.

The browser opens the microphone only after a visible action and the first-use consent explaining that audio goes to Google. Recording remains visible while audio flows. Audio is never stored. Air-gapped mode disables Gemini Live.

## 4. The voice agent

- Opens with the person's Gemini key, held by the server; the browser never sees it. The key is a secret called `voice.gemini`: the person's own in that space, else the space's, else an organization secret an admin made available to the space (secrets.md §1).
- Runs in a space: it gets that space's `context.get` and a small set of registry tools (start or message a job, search memory, read a job's status, notify), with the person's rights. It can hand a task to a job ("I've started that in a job; I'll tell you when it's done").
- Ported by behaviour from v1: two tools for Gemini (`ask_agent` for work, `note_aside` with a kind for everything else), a non-blocking `ask_agent` so Gemini keeps talking while the job works, progress notes as interim results, a stop aside that stops the job's turn, a new request replacing the running one, resumption after Gemini's `goAway`. `ask_agent` becomes a message to the session's job (`jobs.send`) or starts a job when there is none (`jobs.start`), as the person, and the job's last assistant message goes back as the result. Not ported yet: spoken approvals, the usage ledger row, openers and fillers, and the registry tools beyond the job (memory search, notify), so the agent works through the job.
- The UI is an orb and a transcript (`apps/ui/src/voice/VoicePanel.tsx`); the v1 capsule styling is not ported.
- Air-gapped mode turns it off.

## 5. Audit

`voice.session_started` and `voice.session_ended` record mode, engine, reason, duration, space and job. Delegated job actions run with the person's existing rights.
