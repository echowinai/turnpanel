import { join } from "node:path";

export async function createParakeet(
  { weights, threads },
  native = loadBinding(),
  platform = process.platform,
) {
  native = await native;
  native.setLogHandler(null);
  const backend = platform === "darwin" ? "metal" : "cpu";
  const model = await native.TranscribeModel.load(join(weights, "parakeet-tdt-0.6b-v2-Q8_0.gguf"), {
    backend,
  });
  let session;
  function dispose() {
    session?.dispose();
    model.dispose();
  }
  try {
    if (
      model.device.kind !== backend ||
      model.arch !== "parakeet" ||
      model.variant !== "tdt-0.6b-v2" ||
      model.capabilities.nativeSampleRate !== 16000
    )
      throw new Error("Unexpected recognizer or device");
    session = model.createSession({ nThreads: threads });
    const warm = await session.run(new Float32Array(16000));
    if (warm.aborted || warm.truncated) throw new Error("Incomplete warmup");
    return {
      dispose,
      async transcribe(samples, signal) {
        try {
          const result = await session.run(samples, { signal });
          return signal.aborted || result.aborted || result.truncated ? "" : result.text.trim();
        } catch (error) {
          // OutputRepetition also extends OutputTruncated. Never submit a partial prefix.
          if (error instanceof native.Aborted || error instanceof native.OutputTruncated) return "";
          throw error;
        }
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

async function loadBinding() {
  delete process.env.TRANSCRIBE_LIBRARY;
  const native = await import("transcribe-cpp");
  const tuple = process.platform === "darwin" ? "darwin-arm64-metal" : `linux-${process.arch}-cpu-vulkan`;
  if (
    native.artifactDir() !== join(import.meta.dirname, "node_modules/@transcribe-cpp", tuple) ||
    native.version().version.replace(/^v/, "") !== "0.6.0"
  )
    throw new Error("Unexpected native provider");
  return native;
}
