import { ApiError } from "@turnpanel/api";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useApi, useStream } from "../api/hooks";
import { VoiceClient, type VoiceSnapshot } from "./client";
import { openMicrophone } from "./mic";

/** The key a person's consent is remembered under. Bump the version when what is shared changes. */
export const CONSENT_KEY = "turnpanel.voice.consent.v1";

export type ConsentKind = "agent";

export function hasConsent(kind: ConsentKind): boolean {
  try {
    return window.localStorage.getItem(`${CONSENT_KEY}.${kind}`) === "yes";
  } catch {
    return false;
  }
}

export function rememberConsent(kind: ConsentKind): void {
  try {
    window.localStorage.setItem(`${CONSENT_KEY}.${kind}`, "yes");
  } catch {
    // Without storage the sheet shows again next time, which is the safe direction.
  }
}

/**
 * One voice client for the life of the component, wired to the page's API client and stream. The session is
 * ended when the component goes away, so leaving a screen never leaves a microphone open.
 */
export function useVoiceClient(): { client: VoiceClient; snapshot: VoiceSnapshot } {
  const api = useApi();
  const stream = useStream();
  const client = useMemo(
    () =>
      new VoiceClient({
        open: (topic, handlers) => {
          if (!stream)
            throw new Error("The connection to the server isn't ready. Reload the page and try again.");
          return stream.open(topic, handlers);
        },
        startSession: async ({ mode, spaceId, jobId, engine, director }) => {
          const session = await api.callTool(
            "voice.start",
            { mode, jobId, ...(director ? { director } : {}), ...(engine ? { engine } : {}) },
            { space: spaceId },
          );
          if (engine === "local" && session.engine !== "local") {
            await api.callTool("voice.stop", { sessionId: session.sessionId }).catch(() => undefined);
            throw new ApiError("unavailable", "Local voice could not start. Check the server’s voice setup.");
          }
          return session;
        },
        stopSession: async (sessionId) => {
          await api.callTool("voice.stop", { sessionId });
        },
        openMic: openMicrophone,
      }),
    [api, stream],
  );
  useEffect(() => () => void client.stop(), [client]);
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  return { client, snapshot };
}
