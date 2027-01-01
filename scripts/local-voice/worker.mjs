import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { createParakeet } from "./parakeet.mjs";
import { serve } from "./protocol.mjs";

async function main() {
  process.env.ORT_DISABLE_TELEMETRY = "1";
  // Never satisfy a missing worker dependency from the server's node_modules.
  const manifest = (path) =>
    JSON.parse(readFileSync(join(import.meta.dirname, path, "package.json"), "utf8"));
  for (const [name, version] of Object.entries(manifest(".").dependencies)) {
    if (manifest(join("node_modules", name)).version !== version)
      throw new Error("Unexpected voice dependency");
  }
  const { createDetector } = await import("./speech-detector.mjs");
  const { default: createSoprano, UnsafeSpeech } = await import("./soprano.mjs");
  const options = {
    weights: join(import.meta.dirname, "weights"),
    threads: Math.min(4, availableParallelism()),
  };
  const asr = await createParakeet(options);
  let detector, tts;
  try {
    detector = await createDetector(join(options.weights, "silero_vad.onnx"));
    tts = await createSoprano(options);
    await serve({ asr, detector, tts, UnsafeSpeech }, process.stdin, process.stdout);
  } finally {
    asr.dispose();
    await detector?.dispose();
    await tts?.close();
  }
}
function fatal() {
  console.error("Local voice worker failed. Check the device and rerun setup.");
  process.exit(1);
}
process.stdout.on("error", fatal);
main().catch(fatal);
