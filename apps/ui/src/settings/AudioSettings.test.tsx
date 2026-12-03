import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadPreferredDeviceId } from "../voice/audio-devices";
import { AudioSettings } from "./AudioSettings";

const devices = [
  { deviceId: "mic-a", kind: "audioinput", label: "Desk mic" },
  { deviceId: "mic-b", kind: "audioinput", label: "Headset mic" },
  { deviceId: "spk-a", kind: "audiooutput", label: "Desk speakers" },
];

beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { enumerateDevices: async () => devices, addEventListener() {}, removeEventListener() {} },
  });
});
afterEach(() => {
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
});

describe("audio settings", () => {
  it("lists the microphones and remembers the pick", async () => {
    render(<AudioSettings />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("combobox", { name: "Microphone" }));
    await user.click(await screen.findByRole("option", { name: "Headset mic" }));
    expect(loadPreferredDeviceId("input")).toBe("mic-b");
  });

  it("explains an insecure page", () => {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
    render(<AudioSettings />);
    expect(screen.getByText(/won't list audio devices/)).toBeInTheDocument();
  });
});
