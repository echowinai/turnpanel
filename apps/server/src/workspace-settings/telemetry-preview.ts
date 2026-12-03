import type { settingsTools } from "@turnpanel/api";

/**
 * What telemetry would send, built from counts only (config-and-air-gap.md section 5). Never content: no prompts,
 * transcripts, file contents, secrets, names, email addresses, queries or URLs.
 */
export interface TelemetryFacts {
  version: string;
  platform: string;
  arch: string;
  vmCapable: boolean;
  spaces: number;
  people: number;
  nodes: number;
  harnessKinds: string[];
}

export const NEVER_SENT = [
  "Prompts, messages and transcripts",
  "File contents and file names",
  "Secret values",
  "People's names and email addresses",
  "Search queries and URLs",
];

export function previewTelemetry(f: TelemetryFacts): {
  events: settingsTools.TelemetryEvent[];
  neverSent: string[];
} {
  const bucket = (n: number) => (n <= 1 ? "1" : n <= 5 ? "2-5" : n <= 20 ? "6-20" : "21+");
  return {
    events: [
      {
        name: "workspace.started",
        properties: { version: f.version, platform: f.platform, arch: f.arch, vmCapable: f.vmCapable },
      },
      {
        name: "workspace.size",
        properties: { spaces: bucket(f.spaces), people: bucket(f.people), nodes: bucket(f.nodes) },
      },
      { name: "workspace.harnesses", properties: { kinds: f.harnessKinds } },
    ],
    neverSent: NEVER_SENT,
  };
}
