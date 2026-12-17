# Voice

## 1. Supported mode

Voice sessions have mode `agent`. Gemini Live remains the default engine. An operator can opt in to a separate `local` engine for reviewed Director messages. The existing organization switch applies to both engines.

A person's settings contain the Gemini voice and language. Organization defaults contain the `agent` switch. `voice.models.manage` is no longer registered. No ONNX speech runtime is bundled.

## 2. Service and audio

The server owns the Gemini connection and keeps the key out of the browser. `voice.start` creates one session per person and returns its stream topic; starting another replaces the first. Microphone audio flows over the existing WebSocket as 16 kHz PCM, and spoken output returns as 24 kHz PCM. State, transcript, error, flush and end events use the same topic. Session ownership, reconnect grace, idle expiry, audit and shutdown cleanup remain enforced.

For Gemini, the browser opens the microphone only after a visible action and the first-use consent explaining that audio goes to Google. Recording remains visible while audio flows. Audio is never stored. Air-gapped mode disables Gemini Live.

**Ending a quiet call.** After 30 seconds of silence while listening, Gemini says “Goodbye! Feel free to call me again if you need anything” in the person's language, then the session ends as idle. Speech, a pending job request and spoken replies pause the countdown. The closing line never goes to the job. The browser lets queued speech finish before closing the audio context. A missing goodbye response times out after 10 seconds.

**Avoiding feedback.** The browser sends silence while any audio is queued for playback and for 300 ms after the last sample. It resumes listening automatically. Even sustained loud input can be the reply coming back through the speakers. The person can press **Interrupt** to cut in and clear the queue. A provider interruption alone never flushes local audio. The live panel shows when the microphone is paused for playback.

Each new utterance allows a single spoken reply or a tool call. A pending request can have one brief acknowledgement. A finished job request allows a spoken answer. The server uses Gemini's speech start signal when available and falls back to nonempty input transcripts. Progress, tool responses and spoken output cannot start another request or cancel the current one. Extra calls get a silent response.

## 3. Director

The microphone in Director's header and the empty composer's voice button share one session. Both pass the current Director space and job to `voice.start`. Each spoken request goes to that conversation as a message. The current harness handles the work with the usual Director rules. Gemini speaks the answer to the request, skipping any previous turn when queued and leaving button markup on screen. Approvals stay on screen. The live controls show the microphone state, transcript, Mute and End, even when Work covers the chat. Leaving the page, starting over or pausing closes the session.

When the only missing prerequisite is a key, `voice.settings.get` marks the unavailable agent with `missingKey: true`. The microphone then offers to save a personal `voice.gemini` secret in Director's space with broker delivery before asking for microphone consent. Settings, Director also lets the person replace that key and choose the voice used in their next session across spaces. A stored key only proves that a credential exists. Gemini checks it on connection.

**Voice previews.** In Director settings, selecting a voice stages it until Save voice. Preview uses the same space key and organization controls as a call. The session-only space tool `voice.preview` takes a supported `geminiVoice` and returns a short, fixed greeting as base64 PCM16 at the downlink rate. It opens a separate Gemini connection without tools, microphone, job or conversation history so listening never replaces a call. Stop, changing the selection or leaving settings stops playback.

### Local voice

When `TURNPANEL_LOCAL_VOICE_WORKER` points to an executable and the organization allows voice, `voice.settings.get` reports `localAvailable`. Director shows **Local voice** next to the Gemini microphone. See [worker setup](../../scripts/local-voice/README.md). Local speech needs no Gemini credential and never falls back to a cloud voice provider. Director still uses the configured harness.

Recording requires a click. The browser buffers at most 35 seconds, closes the microphone and sends 16 kHz mono PCM over a session started with `engine: "local"`. A `commit` returns a final English transcript to the session owner. Only **Send to Director** sends reviewed text via the ordinary job API. The speech worker cannot invoke tools, grant approvals or alter prompts.

A fresh session accepts `local_speak` with up to 240 characters and a female or male voice, and streams 24 kHz PCM until the listening state returns. Readback speaks the draft. After a send, the client follows the matching turn for up to two minutes. Long or formatted replies, approvals and queued work get a brief on-screen direction instead. Stop and close end speech or observation without stopping the job. Audio and unsubmitted drafts are transient.

## 4. The Gemini voice agent

- Opens with the person's Gemini key, held by the server; the browser never sees it. The key is a secret called `voice.gemini`: the person's own in that space, else the space's, else an organization secret an admin made available to the space (secrets.md §1).
- Runs in a space: it gets that space's `context.get` and a small set of registry tools (start or message a job, search memory, read a job's status, notify), with the person's rights. It can hand a task to a job ("I've started that in a job; I'll tell you when it's done").
- Gemini answers greetings directly and ignores background noise. Neither needs a tool response, which can prompt an extra spoken turn. It calls `ask_agent` once for work or `stop_request` to cancel a pending request. A replacement request cancels the previous one. If the request is still pending after 1.2 seconds, the server sends one interim response with `pending: true` and `willContinue: true`. Gemini acknowledges it briefly in the person’s language, then waits quietly. Fast answers skip the acknowledgement. Progress stays in the chat. The final answer is scheduled after any speech in progress. The session resumes after Gemini's `goAway`.
- `ask_agent` becomes a message to the session's job (`jobs.send`) or starts a job when there is none (`jobs.start`), as the person. Spoken approvals, the usage ledger row and registry tools beyond the job are not implemented.
- The UI is an orb and a transcript (`apps/ui/src/voice/VoicePanel.tsx`); the v1 capsule styling is not ported.
- Air-gapped mode turns it off.

## 5. Audit

`voice.session_started` and `voice.session_ended` record mode, engine, reason, duration, space and job. Delegated job actions run with the person's existing rights.
