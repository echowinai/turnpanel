import { afterEach, expect, it, vi } from "vitest";
import { createMicOpener, openMicrophone } from "./mic";

afterEach(() => vi.unstubAllGlobals());

it.each([
  { name: "normal Director", open: openMicrophone, director: true, reference: false },
  {
    name: "opted-in Director",
    open: createMicOpener({ renderReference: true }),
    director: true,
    reference: true,
  },
  {
    name: "ordinary voice even with opt-in",
    open: createMicOpener({ renderReference: true }),
    director: false,
    reference: false,
  },
])("uses the expected capture graph for $name", async ({ open, director, reference }) => {
  const mediaDevices = Object.assign(new EventTarget(), {
    getUserMedia: async () => ({ getTracks: () => [] }),
  });
  vi.stubGlobal("navigator", { mediaDevices });
  vi.stubGlobal(
    "AudioContext",
    class extends EventTarget {
      sampleRate = 16000;
      audioWorklet = { addModule: vi.fn() };
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      close() {}
    },
  );
  const port = { onmessage: null as null | ((event: { data: Float32Array | Float32Array[] }) => void) };
  const created = vi.fn();
  vi.stubGlobal(
    "AudioWorkletNode",
    class {
      port = port;
      constructor(_ctx: unknown, _name: string, options: AudioWorkletNodeOptions) {
        created(options);
      }
      disconnect() {}
    },
  );
  const sink = vi.fn();
  const mic = await open(sink, director);
  try {
    expect(created).toHaveBeenCalledWith({
      numberOfInputs: reference ? 2 : 1,
      numberOfOutputs: 0,
      processorOptions: { reference },
    });
    expect(!!mic.echo).toBe(reference);
    expect(!!mic.renderTap).toBe(reference);
    const block = Float32Array.from({ length: 320 }, (_, i) => Math.sin(i / 6) * 0.15);
    port.onmessage?.({ data: reference ? [block, block] : block });
    expect(sink).toHaveBeenCalledWith(reference ? new Float32Array(320) : block);
  } finally {
    mic.stop();
  }
  expect(port.onmessage).toBeNull();
});
