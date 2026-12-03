// A bundled Node entry point used by the shell before starting the server. Only paths go to stdout.
import { prepareDesktopStorage } from "./secrets/desktop-storage.js";
import { runProgram } from "./secrets/run-program.js";

const [configDir, dataDir, preferredKeyFile] = process.argv.slice(2);
try {
  if (!configDir || !dataDir) throw new Error("Desktop startup requires config and data directories.");
  const keyFile = await prepareDesktopStorage({
    configDir,
    dataDir,
    ...(preferredKeyFile ? { preferredKeyFile } : {}),
    platform: process.platform,
    run: runProgram,
    log: (message) => console.error(message),
  });
  console.log(JSON.stringify({ keyFile }));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
