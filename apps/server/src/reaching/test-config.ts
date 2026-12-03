import { loadServerConfig, type ServerConfig } from "@turnpanel/config";

/** A server configuration from environment-style values, for tests. */
export function testConfig(env: Record<string, string>): ServerConfig {
  return loadServerConfig({ env, platform: "linux", home: "/home/sam", readFile: () => "" });
}
