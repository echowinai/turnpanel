import { ApiError, type Principal } from "@turnpanel/api";
import { type VoiceFrame, voiceInput } from "@turnpanel/api/voice-live";
import type { VoiceTopicHooks } from "../stream/server.js";
import type { VoiceSessions } from "./sessions.js";

/**
 * The `voice:<sessionId>` topic's side of the stream (api.md section 4). Pass the result as `voice` in the
 * stream server's deps: the stream server then checks ownership on `sub`, feeds microphone frames and
 * controls to the session, and sends speech down as binary frames.
 */
export function createVoiceTopicHooks(sessions: VoiceSessions): VoiceTopicHooks {
  return {
    authorise(principal: Principal, sessionId: string) {
      // The same answer for "no such session" and "someone else's", so ids can't be probed.
      if (!sessions.owns(sessionId, principal.personId)) {
        throw new ApiError("not_found", "That voice session has ended, or it isn't yours.");
      }
    },
    input(principal: Principal, sessionId: string, input: unknown) {
      const parsed = voiceInput.safeParse(input);
      if (parsed.success) sessions.control(sessionId, principal.personId, parsed.data);
    },
    audio(principal: Principal, sessionId: string, frame: VoiceFrame) {
      sessions.pushAudio(sessionId, principal.personId, frame);
    },
    subscribed(sessionId: string) {
      sessions.subscribed(sessionId);
    },
  };
}
