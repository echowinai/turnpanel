import { beforeEach, describe, expect, it } from "vitest";
import {
  hasDeviceLabels,
  inputDeviceConstraint,
  loadPreferredDeviceId,
  resolvePreferredDeviceId,
  SYSTEM_DEFAULT_DEVICE_ID,
  savePreferredDeviceId,
  toAudioDeviceOptions,
} from "./audio-devices";

const devices = [
  { deviceId: "default", kind: "audioinput", label: "Default - Desk mic" },
  { deviceId: "mic-a", kind: "audioinput", label: "Desk mic" },
  { deviceId: "mic-b", kind: "audioinput", label: "" },
  { deviceId: "spk-a", kind: "audiooutput", label: "Headphones" },
  { deviceId: "cam", kind: "videoinput", label: "Camera" },
];

describe("audio devices", () => {
  beforeEach(() => window.localStorage.clear());

  it("lists real devices of one kind and numbers the unlabelled ones", () => {
    expect(toAudioDeviceOptions(devices, "input")).toEqual([
      { deviceId: "mic-a", label: "Desk mic" },
      { deviceId: "mic-b", label: "Microphone 2" },
    ]);
    expect(toAudioDeviceOptions(devices, "output")).toEqual([{ deviceId: "spk-a", label: "Headphones" }]);
  });

  it("remembers a pick and forgets it when it goes back to the system default", () => {
    expect(loadPreferredDeviceId("input")).toBe(SYSTEM_DEFAULT_DEVICE_ID);
    savePreferredDeviceId("input", "mic-a");
    expect(loadPreferredDeviceId("input")).toBe("mic-a");
    savePreferredDeviceId("input", SYSTEM_DEFAULT_DEVICE_ID);
    expect(loadPreferredDeviceId("input")).toBe("");
  });

  it("falls back to the default for a device that is no longer connected", () => {
    const options = toAudioDeviceOptions(devices, "input");
    expect(resolvePreferredDeviceId("mic-a", options)).toBe("mic-a");
    expect(resolvePreferredDeviceId("gone", options)).toBe("");
  });

  it("asks for an exact device only when one was chosen", () => {
    expect(inputDeviceConstraint("")).toEqual({});
    expect(inputDeviceConstraint("mic-a")).toEqual({ deviceId: { exact: "mic-a" } });
  });

  it("knows when the browser withheld the labels", () => {
    expect(hasDeviceLabels(devices)).toBe(true);
    expect(hasDeviceLabels([{ deviceId: "x", kind: "audioinput", label: "" }])).toBe(false);
  });
});
