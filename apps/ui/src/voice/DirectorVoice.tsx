import { MicrophoneIcon } from "@heroicons/react/24/outline";
import type { VoiceSettingsView } from "@turnpanel/api/tools/voice";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useMatch, useNavigate } from "react-router";
import { useStreamStatus, useTool } from "../api/hooks";
import { IconButton } from "../design/button";
import { toast } from "../design/toast";
import { useDirector } from "../director/useDirector";
import { DirectorVoiceControls, LiveVoicePill } from "../director/VoicePill";
import { useVoiceClient } from "./hooks";
import { VoiceReviews } from "./VoiceReviews";

export function localVoiceUnavailable(data: VoiceSettingsView | undefined) {
  if (data?.modes?.agent === false)
    return "Voice is turned off for this organization. Ask an admin to enable it.";
  const gate = data?.effective?.agent;
  // Older servers report the Gemini gate here, even when local speech is ready.
  if (data?.voices && "local" in data.voices) {
    if (gate?.available === false && !("missingKey" in gate)) return gate.reason;
    if (!Array.isArray(data.voices.local) || !data.voices.local.includes("soprano"))
      return "No local speech engine is ready. Ask an admin to check the speech worker.";
  }
  return data?.localAvailable
    ? null
    : "Local voice is unavailable. Ask an admin to check the local speech worker.";
}

const Context = createContext<{ start?: () => void; active: boolean; off?: boolean }>({ active: false });
export const useDirectorVoice = () => useContext(Context);

export function DirectorVoiceButton({
  className = "size-9 shrink-0 rounded-full text-ink-muted hover:bg-wash sm:size-8",
}: {
  className?: string;
}) {
  const { start, active } = useDirectorVoice();
  if (!start || active) return null;
  return (
    <IconButton label="Talk to Director" className={className} onClick={start}>
      <MicrophoneIcon aria-hidden className="size-5" />
    </IconButton>
  );
}

/** The session lives as long as the signed-in frame, regardless of the visible job. */
export function DirectorVoice({ children, admin }: { children: ReactNode; admin: boolean }) {
  const status = useDirector(admin).data;
  const spaceId = status?.spaceId;
  const jobId = status?.jobId;
  const { data, isError, isPending, refetch } = useTool("voice.settings.get", spaceId ? { spaceId } : {}, {
    enabled: !!spaceId && admin,
    staleTime: 30000,
    retry: false,
  });
  const enabled = admin && status?.available && status.enabled && !!spaceId && !!jobId;
  const unavailable = localVoiceUnavailable(data);
  const available = enabled && !unavailable;
  // An admin switched voice off for the organization: an empty composer keeps its Send button.
  const off = data?.modes?.agent === false;
  const { client, snapshot } = useVoiceClient();
  const active = snapshot.phase === "starting" || snapshot.phase === "live";
  const [alerts, setAlerts] = useState(true);
  const disclosed = useRef(false);
  const bound = useRef<string | null>(null);
  const navigate = useNavigate();
  const { spaceId: space, jobId: job } = useMatch("/spaces/:spaceId/jobs/:jobId/*")?.params ?? {};
  const connection = useStreamStatus();
  const paused = status?.state === "paused";
  useEffect(() => {
    if (active && (!available || paused || bound.current !== jobId)) void client.stop();
  }, [available, paused, client, active, jobId]);
  useEffect(() => {
    if (snapshot.phase !== "live") return;
    const disconnected = connection !== "open";
    client.connection(disconnected);
    if (disconnected) {
      const timer = setTimeout(() => {
        void client.stop();
        toast("Voice disconnected. Start voice again to resume.");
      }, 8000);
      return () => clearTimeout(timer);
    }
  }, [connection, client, snapshot.phase]);
  useEffect(() => {
    if (snapshot.phase === "live" && connection === "open")
      client.directorOptions(
        space && job?.startsWith("job_") ? { spaceId: space, jobId: job } : null,
        alerts,
      );
  }, [client, space, job, alerts, snapshot.phase, connection]);
  useEffect(() => {
    if (snapshot.phase === "ended" && snapshot.error) toast(snapshot.error);
  }, [snapshot.phase, snapshot.error]);
  const start = useCallback(() => {
    if (paused) {
      toast("Resume Director to use voice.");
      void navigate("/director");
      return;
    }
    if (!available || !spaceId || !jobId) {
      toast(
        isError ? "Could not check local voice. Try again." : (unavailable ?? "Director is unavailable."),
      );
      void refetch();
      return;
    }
    if (!disclosed.current) {
      disclosed.current = true;
      toast({
        title: "The microphone stays on across pages until you end voice.",
        body: "Your server processes audio locally. The Director harness receives your words and keeps them in chat.",
      });
    }
    setAlerts(true);
    bound.current = jobId;
    void client.start({ mode: "agent", engine: "local", director: true, spaceId, jobId });
  }, [available, client, jobId, navigate, paused, unavailable, isError, refetch, spaceId]);
  return (
    <Context.Provider value={{ active, off, start: enabled && !isPending ? start : undefined }}>
      {children}
      {active ? (
        <LiveVoicePill
          client={client}
          snapshot={snapshot}
          reviews={(onReview, compact) =>
            status ? <VoiceReviews status={status} compact={compact} onReview={onReview} /> : null
          }
          controls={
            <DirectorVoiceControls
              alerts={alerts}
              toggle={() => setAlerts(!alerts)}
              review={
                snapshot.review?.includes("request=") || snapshot.review === "/director"
                  ? null
                  : snapshot.review
              }
              navigate={navigate}
            />
          }
        />
      ) : null}
    </Context.Provider>
  );
}
