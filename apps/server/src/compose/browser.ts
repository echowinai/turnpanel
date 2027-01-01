import { join } from "node:path";
import { endpoint, findChromium, type ServerConfig } from "@turnpanel/config";
import { HostChromium } from "../browser/host-chromium.js";
export function createHostChromium(o: {
  config: ServerConfig;
  dataDir: string;
  log(message: string): void;
}): HostChromium {
  const platform = o.config.platform ?? process.platform;
  return new HostChromium({
    configured: () => o.config.values.superSpaceBrowser,
    download: () => endpoint("chromeForTesting", o.config),
    dir: join(o.dataDir, "browsers"),
    find: () => findChromium(platform),
    platform,
    log: o.log,
  });
}
