import type { VoiceSink } from "./types.js";

export interface Recorded {
  states: string[];
  transcripts: { role: string; text: string; final: boolean }[];
  audio: { samples: number; rate: number }[];
  flushes: number;
  errors: { code: string; message: string }[];
  ended: string[];
}

export function recordingSink(): VoiceSink & { rec: Recorded } {
  const rec: Recorded = { states: [], transcripts: [], audio: [], flushes: 0, errors: [], ended: [] };
  return {
    rec,
    state: (s) => void rec.states.push(s),
    transcript: (role, text, final) => void rec.transcripts.push({ role, text, final }),
    audio: (pcm, rate) => void rec.audio.push({ samples: pcm.length, rate }),
    flush: () => void rec.flushes++,
    error: (code, message) => void rec.errors.push({ code, message }),
    ended: (reason) => void rec.ended.push(reason),
  };
}
