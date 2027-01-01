import { ApiError, type DirectorStatus, newId } from "@turnpanel/api";
import type { VoiceInput } from "@turnpanel/api/voice-live";
import type { ToolRegistry } from "../registry/registry.js";
import type { Hub } from "../stream/hub.js";
import { DirectorAlerts } from "./director-alerts.js";
import { endsVoice } from "./goodbye.js";
import { JobBridge } from "./job-bridge.js";
import type { JobPort } from "./job-port.js";
import type { VoiceCredentials, VoiceSettingsStore } from "./settings.js";
import type {
  EngineSession,
  VoiceEngine,
  VoiceService,
  VoiceSession,
  VoiceSink,
  VoiceStartRequest,
} from "./types.js";

type EndReason = Parameters<VoiceSession["stop"]>[0];

export interface VoiceServiceOptions {
  log?: ReturnType<typeof import("./trace.js").voiceLog>;
  registry?: ToolRegistry;
  hub?: Hub;
  local?: VoiceEngine;
  gemini: VoiceEngine;
  settings: VoiceSettingsStore;
  credentials: VoiceCredentials;
  jobs: JobPort;
  newSessionId?: () => string;
}

/**
 * The one voice service (voice.md section 2): picks the engine for a mode, wires what was said to the job and
 * what the job answers back to the speaker, and hands the caller a session to push audio into.
 */
export class VoiceServiceImpl implements VoiceService {
  constructor(private readonly o: VoiceServiceOptions) {}

  async start(request: VoiceStartRequest, sink: VoiceSink): Promise<VoiceSession> {
    const { mode, personId, spaceId } = request;
    if (!this.o.settings.modes()[mode]) {
      throw new ApiError("forbidden", `An admin has turned off ${modeName(mode)} for this organization.`);
    }
    if (request.director && request.engine === "gemini")
      throw new ApiError("unavailable", "Director uses local voice.");
    const engine = request.engine === "gemini" ? this.o.gemini : this.o.local;
    if (!engine) throw new ApiError("unavailable", "Run local voice setup on the server and restart it.");
    if (engine.id === "local" && !request.jobId)
      throw new ApiError("invalid_input", "Local voice talks to a job. Say which one.");
    const { registry, hub } = this.o;
    const validate = async (opening = false) => {
      if (!request.director) return;
      if (!registry || !hub || engine.id !== "local" || !this.o.settings.modes().agent)
        throw new ApiError("forbidden", "Director voice is unavailable.");
      const d = (await registry.call({
        tool: "director.get",
        input: {},
        principal: request.principal,
      })) as DirectorStatus;
      if (
        !d.available ||
        !d.enabled ||
        !(d.state === "running" || d.state === "idle" || (!opening && d.state === "starting")) ||
        d.spaceId !== spaceId ||
        d.jobId !== request.jobId
      )
        throw new ApiError("forbidden", "Resume your Director to use voice.");
    };
    await validate(true);
    request.startup?.throwIfAborted();
    const gate = engine.availability(mode);
    if (!gate.available) throw new ApiError("unavailable", gate.reason);
    // Hub topics have no space scope. Check access before opening the worker or watching replies.
    if (engine.id === "local" && request.jobId)
      await this.o.jobs.history(request.principal, spaceId, request.jobId, 1);
    request.startup?.throwIfAborted();
    const prefs = this.o.settings.person(personId);
    const key = engine.id === "gemini" ? this.o.credentials.gemini(personId, spaceId)?.key : undefined;
    const id = (this.o.newSessionId ?? (() => newId("voiceSession")))();
    const trace = request.director ? this.o.log?.session(id) : undefined;
    const bridge = new JobBridge(this.o.jobs, {
      trace,
      reply: sink.reply,
      principal: request.principal,
      spaceId,
      director: request.director,
      jobId: request.jobId,
    });
    const abort = new AbortController();
    let ended = false;
    let speakerMuted = false;
    let speakerGeneration = 0;
    let engineSession: EngineSession | undefined;
    let alerts: DirectorAlerts | undefined;
    let view: import("@turnpanel/api/voice-live").VoiceView | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let unwatch: (() => void) | undefined;
    const finish = async (reason: NonNullable<EndReason>) => {
      if (ended) return;
      ended = true;
      abort.abort();
      clearInterval(timer);
      unwatch?.();
      alerts?.close();
      bridge.close();
      const closing = engineSession?.close();
      sink.ended(reason);
      await closing?.catch(() => undefined);
    };

    // What the engine can say about the session, as seen from outside.
    const guarded: VoiceSink = {
      ...sink,
      ended: (reason) => void finish(reason),
    };

    engineSession = await engine.open(
      {
        mode,
        language: request.language ?? prefs.language,
        personId,
        spaceId,
        geminiKey: key,
        geminiVoice: prefs.geminiVoice,
        localSpeech: prefs.localSpeech,
      },
      {
        sink: guarded,
        speechStarted: request.director
          ? () => {
              // Detection can be discarded without ever calling heard. Cut audio now,
              // retaining the turn and the word cursor so only new words can follow.
              engineSession?.supersede?.();
            }
          : undefined,
        trace,
        // Send the transcript as a message. Director handles decisions through its usual tools.
        capture: () => view,
        heard: async (text, visible) => {
          if (!request.director) return bridge.send(text, { spoken: true });
          if (endsVoice(text)) {
            trace?.write("session.goodbye");
            await finish("stopped");
            return "turn";
          }
          // Confirmed speech supersedes before any asynchronous access checks.
          bridge.suppress("new-speech");
          live.supersede?.();
          await validate().catch(async (err) => {
            await finish("stopped");
            throw err;
          });
          if (visible) {
            try {
              await this.o.jobs.history(request.principal, visible.spaceId, visible.jobId, 1);
            } catch {
              visible = undefined;
            }
          }
          if (ended) throw new ApiError("forbidden", "Voice ended.");
          trace?.write("director.send", { chars: text.length });
          return bridge.send(text, { spoken: true, voiceView: visible, voiceAlert: alerts?.reference });
        },
        delegate: (text, progress, signal) => {
          signal.addEventListener("abort", () => undefined, { once: true });
          return bridge.delegate(text, progress, signal);
        },
      },
    );

    if (request.startup?.aborted) {
      // The engine may already have reported its end before returning its handle.
      if (ended) await engineSession.close().catch(() => undefined);
      else await finish("stopped");
      throw request.startup.reason;
    }
    const live = engineSession;
    if (request.director && hub && registry) {
      let checking = false;
      const check = () => {
        if (checking || ended) return;
        checking = true;
        void validate()
          .catch(() => finish("stopped"))
          .finally(() => {
            checking = false;
          });
      };
      timer = setInterval(check, 30000).unref();
      unwatch = hub.subscribe(`director:${personId}`, check);
      alerts = new DirectorAlerts(
        hub,
        registry,
        request.principal,
        spaceId,
        () => !ended && !!live.readyForAlert?.() && hub.subscriberCount(`voice:${id}`) > 0,
        (text, route) => {
          sink.review?.(route);
          if (text && !speakerMuted) {
            trace?.write("alert.speak", { messageId: "alert", chars: text.length });
            live.speak(text, prefs.localSpeech, true);
          }
        },
      );
    }
    // The local engine has no model of its own: the job's reply is what gets said, a sentence at a time.
    if (engine.id === "local")
      bridge.readReplies(
        () => {
          const model = prefs.localSpeech;
          // A message that began silently stays silent through its final event.
          const generation = speakerGeneration;
          const audible = () => !speakerMuted && generation === speakerGeneration;
          return {
            sentence: (text) => {
              if (audible()) live.speak(text, model);
            },
            part:
              request.director && live.speakPart
                ? (id, text, final) => {
                    if (audible()) live.speakPart?.(id, text, final, model);
                  }
                : undefined,
          };
        },
        () => live.turnEnded(),
        () => live.supersede?.(),
      );
    // Policy, access or Director's state can change while history loads or the worker opens, and an engine can give
    // up before its caller has a session to end. Check again now that changes are watched, just before registration.
    await validate().catch(async (err) => {
      await finish("stopped");
      throw err;
    });
    if (request.startup?.aborted) {
      await finish("stopped");
      throw request.startup.reason;
    }
    return {
      id,
      debug: !!trace,
      ownsSpokenNote: (noteId) => !ended && bridge.spokenNoteId === noteId,
      mode,
      engine: engine.id,
      pushAudio: (pcm) => {
        if (!ended) {
          live.pushAudio(pcm);
          if (alerts && !live.readyForAlert?.()) alerts.activity();
        }
      },
      control: (input: VoiceInput) => {
        if (ended) return;
        if (input.type === "voice_debug") return trace?.client(input);
        if (input.type === "barge_in") trace?.write("cancel.receive.server");
        if (input.type === "view" && request.director) view = input.view ?? undefined;
        else if (input.type === "playback") alerts?.playback(input.playing);
        else if (input.type === "alerts") alerts?.setEnabled(input.enabled);
        else if (input.type === "speaker" && request.director) {
          if (speakerMuted !== input.muted) speakerGeneration++;
          speakerMuted = input.muted;
          alerts?.setSpeakerMuted(speakerMuted);
          if (speakerMuted) live.interrupt();
        } else if (input.type === "barge_in") {
          if (request.director && input.provisional) live.supersede?.();
          else {
            bridge.suppress("interrupt");
            live.interrupt();
          }
        } else if (input.type === "mute") live.setMuted(input.muted);
        else if (input.type === "commit") live.commit();
      },
      stop: (reason = "stopped") => finish(reason as NonNullable<EndReason>),
    };
  }
}

export function modeName(_mode: VoiceStartRequest["mode"]): string {
  return "the voice agent";
}
