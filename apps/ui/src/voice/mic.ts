import {
  applyOutputDevice,
  inputDeviceConstraint,
  isDeviceUnavailableError,
  loadPreferredDeviceId,
  SYSTEM_DEFAULT_DEVICE_ID,
} from "./audio-devices";
import captureUrl from "./capture.worklet.js?url";
import { UP_SAMPLE_RATE } from "./pcm";

/** The open microphone. The same audio context plays the reply, so echo cancellation sees both. */
export interface Mic {
  readonly context: AudioContext;
  /** The rate blocks arrive at: 16 kHz where the browser honours the request, else the device's own. */
  readonly sampleRate: number;
  stop(): void;
}

export type MicOpener = (onBlock: (block: Float32Array) => void) => Promise<Mic>;

/** Why the microphone couldn't open, in words that say what to do. */
export function micErrorMessage(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "The browser blocked the microphone. Allow it for this site in the address bar, then try again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "No microphone was found. Plug one in or choose one in your system settings, then try again.";
  }
  if (name === "NotReadableError") {
    return "The microphone is in use by another app. Close it there, then try again.";
  }
  if (!window.isSecureContext) {
    return "Browsers only allow the microphone on a secure page. Open TurnPanel over https or on this computer.";
  }
  return `The microphone couldn't start: ${err instanceof Error ? err.message : String(err)}`;
}

/**
 * Opens the microphone. Call it only from a press the person can see (voice.md section 3): the browser asks for
 * permission then, and the recording indicator is on for as long as the returned `Mic` is not stopped.
 */
export const openMicrophone: MicOpener = async (onBlock) => {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("This browser can't use a microphone.");
  const processing = {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  };
  const picked = loadPreferredDeviceId("input");
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { ...processing, ...inputDeviceConstraint(picked) },
    });
  } catch (err) {
    // A microphone that was unplugged since it was chosen falls back to the system's; any other failure surfaces.
    if (picked === SYSTEM_DEFAULT_DEVICE_ID || !isDeviceUnavailableError(err)) throw err;
    stream = await navigator.mediaDevices.getUserMedia({ audio: processing });
  }
  let context: AudioContext;
  try {
    context = new AudioContext({ sampleRate: UP_SAMPLE_RATE });
  } catch {
    context = new AudioContext();
  }
  try {
    // The reply plays through this same context, so this is where the chosen speaker applies.
    await applyOutputDevice(context, loadPreferredDeviceId("output"));
    await context.audioWorklet.addModule(captureUrl);
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, "voice-capture", { numberOfInputs: 1, numberOfOutputs: 0 });
    node.port.onmessage = (e: MessageEvent<Float32Array>) => onBlock(e.data);
    source.connect(node);
    if (context.state === "suspended") await context.resume();
    return {
      context,
      sampleRate: context.sampleRate,
      stop() {
        node.port.onmessage = null;
        source.disconnect();
        node.disconnect();
        for (const track of stream.getTracks()) track.stop();
        void context.close();
      },
    };
  } catch (err) {
    for (const track of stream.getTracks()) track.stop();
    void context.close();
    throw err;
  }
};
