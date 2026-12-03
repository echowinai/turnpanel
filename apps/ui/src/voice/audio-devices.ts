/**
 * Which microphone voice mode listens to and which speaker it answers through, on this browser. Ported from
 * v1's lib/audio-devices.ts. The choice lives in localStorage because a device id is minted per browser
 * profile and origin, so it means nothing on another device. The empty id means "follow the system default".
 * Chromium's synthetic "default" and "communications" rows are hidden in favour of that one entry.
 */

export type AudioDeviceKind = "input" | "output";

/** The one row that is not a real device: follow whatever the OS is using. */
export const SYSTEM_DEFAULT_DEVICE_ID = "";

export type AudioDeviceOption = {
  /** Empty string for the system-default row (see SYSTEM_DEFAULT_DEVICE_ID). */
  deviceId: string;
  label: string;
};

/** The part of MediaDeviceInfo this module needs , injectable for tests. */
export type AudioDeviceInfo = {
  deviceId: string;
  kind: string;
  label: string;
};

const STORAGE_KEYS: Record<AudioDeviceKind, string> = {
  input: "turnpanel.ui.audio.inputDeviceId",
  output: "turnpanel.ui.audio.outputDeviceId",
};

/**
 * Chromium aliases that track the OS default instead of naming hardware.
 * Hidden from the pickers because SYSTEM_DEFAULT_DEVICE_ID already offers
 * that, with a label that doesn't read like a second copy of a real device
 * ("Default - MacBook Pro Microphone").
 */
const SYNTHETIC_DEVICE_IDS = new Set(["default", "communications"]);

const MEDIA_KIND: Record<AudioDeviceKind, string> = {
  input: "audioinput",
  output: "audiooutput",
};

/** Stand-in when the browser withholds labels (permission not yet granted). */
const UNLABELLED: Record<AudioDeviceKind, string> = {
  input: "Microphone",
  output: "Speaker",
};

/** The stored pick, or SYSTEM_DEFAULT_DEVICE_ID when unset/unreadable. */
export const loadPreferredDeviceId = (kind: AudioDeviceKind): string => {
  try {
    return localStorage.getItem(STORAGE_KEYS[kind]) ?? SYSTEM_DEFAULT_DEVICE_ID;
  } catch {
    // Private-mode browsers can throw on access; the default device is a
    // perfectly good answer.
    return SYSTEM_DEFAULT_DEVICE_ID;
  }
};

export const savePreferredDeviceId = (kind: AudioDeviceKind, deviceId: string): void => {
  try {
    if (deviceId === SYSTEM_DEFAULT_DEVICE_ID) {
      localStorage.removeItem(STORAGE_KEYS[kind]);
    } else {
      localStorage.setItem(STORAGE_KEYS[kind], deviceId);
    }
  } catch {
    // Not remembered after a reload.
  }
};

/**
 * Real devices of one kind, in enumeration order, with a usable label for
 * each. Before microphone permission is granted the browser blanks every
 * label, so unnamed rows are numbered ("Microphone 2") rather than rendered
 * as empty options.
 */
export const toAudioDeviceOptions = (
  devices: AudioDeviceInfo[],
  kind: AudioDeviceKind,
): AudioDeviceOption[] => {
  const seen = new Set<string>();
  const options: AudioDeviceOption[] = [];
  for (const device of devices) {
    if (device.kind !== MEDIA_KIND[kind]) continue;
    const deviceId = device.deviceId;
    if (!deviceId || SYNTHETIC_DEVICE_IDS.has(deviceId)) continue;
    if (seen.has(deviceId)) continue;
    seen.add(deviceId);
    const label = device.label.trim();
    options.push({
      deviceId,
      label: label || `${UNLABELLED[kind]} ${options.length + 1}`,
    });
  }
  return options;
};

/**
 * The pick to actually use: a stored device that is no longer present (headset
 * unplugged, dock removed) resolves back to the system default instead of
 * failing the session over a stale preference.
 */
export const resolvePreferredDeviceId = (preferred: string, options: AudioDeviceOption[]): string =>
  preferred && options.some((o) => o.deviceId === preferred) ? preferred : SYSTEM_DEFAULT_DEVICE_ID;

/** True when at least one device reported a label (i.e. permission granted). */
export const hasDeviceLabels = (devices: AudioDeviceInfo[]): boolean =>
  devices.some((d) => (d.kind === MEDIA_KIND.input || d.kind === MEDIA_KIND.output) && d.label.trim() !== "");

/** Audio inputs and outputs on this surface; empty lists where unsupported. */
export const listAudioDevices = async (): Promise<{
  inputs: AudioDeviceOption[];
  outputs: AudioDeviceOption[];
  labelled: boolean;
}> => {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
    // Insecure http:// origin or an ancient browser , the same condition that
    // hides the mic button entirely (voice-surface.ts).
    return { inputs: [], outputs: [], labelled: false };
  }
  const devices = await navigator.mediaDevices.enumerateDevices();
  return {
    inputs: toAudioDeviceOptions(devices, "input"),
    outputs: toAudioDeviceOptions(devices, "output"),
    labelled: hasDeviceLabels(devices),
  };
};

/**
 * True when this surface can route playback to a chosen speaker. Chromium
 * (so the desktop app and every Electron-hosted surface) implements
 * `AudioContext.setSinkId`; Safari and Firefox do not, and there the speaker
 * picker is shown as unavailable rather than as a control that does nothing.
 */
export const supportsOutputDeviceSelection = (): boolean => {
  if (typeof AudioContext === "undefined") return false;
  return typeof (AudioContext.prototype as Partial<{ setSinkId: unknown }>).setSinkId === "function";
};

/** getUserMedia's `audio` constraints for a pick , no constraint for default. */
export const inputDeviceConstraint = (deviceId: string): MediaTrackConstraints =>
  deviceId === SYSTEM_DEFAULT_DEVICE_ID ? {} : { deviceId: { exact: deviceId } };

/**
 * True for the failures a *stale* device pick produces , the device vanished
 * between being chosen and being opened. Distinguished from permission and
 * in-use errors, which must surface to the user rather than silently retry on
 * a different microphone.
 */
export const isDeviceUnavailableError = (err: unknown): boolean => {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "OverconstrainedError" ||
    err.name === "ConstraintNotSatisfiedError" ||
    err.name === "NotFoundError" ||
    err.name === "DevicesNotFoundError"
  );
};

/**
 * Point an AudioContext at a chosen speaker. Resolves false when the surface
 * can't route output or the device is gone , playback then continues on the
 * system default, which is better than dropping the answer on the floor.
 */
export const applyOutputDevice = async (ctx: AudioContext, deviceId: string): Promise<boolean> => {
  const sink = ctx as AudioContext & {
    setSinkId?: (id: string) => Promise<void>;
  };
  if (typeof sink.setSinkId !== "function") return false;
  try {
    // "" is the spec's own "system default" sink, so the sentinel passes
    // straight through.
    await sink.setSinkId(deviceId);
    return true;
  } catch (err) {
    console.warn("[audio] could not select output device:", err);
    return false;
  }
};
