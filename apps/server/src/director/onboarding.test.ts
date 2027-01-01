import type { directorTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { formatOnboardingSnapshot, onboardingStartNote, resetStartNote } from "./onboarding.js";

type OverviewSpace = directorTools.OverviewSpace;

function sampleSpaces(): OverviewSpace[] {
  return [
    {
      id: "spc_dev",
      name: "Development",
      status: "running",
      resources: [
        { kind: "apps", id: "app_pr", name: "PR Queue", status: "installed" },
        { kind: "services", id: "svc_api", name: "api-server", status: "running" },
        { kind: "services", id: "svc_worker", name: "queue-worker", status: "failed" },
        { kind: "automations", id: "aut_dep", name: "Dependency check", status: "failed" },
        { kind: "jobs", id: "job_1", name: "Fix auth", status: "waiting" },
        { kind: "skills", id: "deploy-check", name: "deploy-check", status: "shared" },
      ],
      unavailable: [],
      more: ["jobs"],
      counts: { apps: 1, services: 2, automations: 1, jobs: 8, skills: 1 },
    },
    {
      id: "spc_empty",
      name: "Sandbox",
      status: "stopped",
      resources: [],
      unavailable: ["services"],
      more: [],
      counts: { apps: 0, services: 0, automations: 0, jobs: 0, skills: 0 },
    },
  ];
}

describe("Director onboarding assessment", () => {
  it("formats active spaces with non-nominal issues prioritized and truncation markers preserved", () => {
    const text = formatOnboardingSnapshot(sampleSpaces());
    expect(text).toContain("Development (spc_dev, running)");
    expect(text).toContain("services (2): queue-worker [failed], api-server");
    expect(text).toContain("automations (1): Dependency check [failed]");
    expect(text).toContain("jobs (8+): Fix auth [waiting], +more");
    expect(text).toContain("Sandbox (spc_empty, stopped): unavailable: services");
  });

  it("caps very large workspaces cleanly and tells Director to inspect remaining spaces", () => {
    const many: OverviewSpace[] = Array.from({ length: 80 }, (_, i) => ({
      id: `spc_${i}`,
      name: `Project Space Number ${i} With Descriptive Name`,
      status: "running",
      resources: [
        { kind: "apps", id: `app_${i}`, name: `Dashboard ${i}`, status: "installed" },
        { kind: "services", id: `svc_${i}`, name: `service-${i}`, status: "running" },
      ],
      unavailable: [],
      more: [],
      counts: { apps: 1, services: 1 },
    }));
    const text = formatOnboardingSnapshot(many);
    expect(text.length).toBeLessThan(4_300);
    expect(text).toContain("more space");
    expect(text).toContain("director.overview");
  });

  it("guides Director to inspect spaces read-only, save durable project memory, and brief the person", () => {
    const note = onboardingStartNote({
      personName: "Sam Rivera",
      directorName: "Atlas",
      snapshot: sampleSpaces(),
    });
    expect(note.kind).toBe("director.started");
    expect(note.summary).toContain("initial workspace assessment");
    expect(note.agentText).toContain("You are Atlas, Sam Rivera's Director");
    expect(note.agentText).toContain("Development (spc_dev, running)");
    expect(note.agentText).toContain("memory.save");
    expect(note.agentText).toContain('kind: "project"');
    expect(note.agentText).toContain("Never run shell commands");
    expect(note.agentText).toContain("never end with [quiet]");
  });

  it("falls back to asking Director to call director.overview when no snapshot was preloaded", () => {
    const note = onboardingStartNote({
      personName: "Sam Rivera",
      directorName: "Director",
      snapshot: undefined,
    });
    expect(note.agentText).toContain("Start by calling director.overview");
    expect(note.agentText).toContain("memory.save");
  });

  it("skips memory saving when the workspace has no project spaces yet", () => {
    const note = onboardingStartNote({
      personName: "Sam Rivera",
      directorName: "Director",
      snapshot: [],
    });
    expect(note.agentText).toContain("director_routing");
    expect(note.agentText).toContain("keep the defaults");
    expect(note.agentText).toContain("No project spaces exist yet");
    expect(note.agentText).toContain("nothing to save to memory yet");
  });

  it("uses a lightweight restart note on Start over so private memory is preserved without re-onboarding", () => {
    const note = resetStartNote({ personName: "Sam Rivera", directorName: "Atlas" });
    expect(note.kind).toBe("director.started");
    expect(note.agentText).toContain("Atlas, Sam Rivera's Director");
    expect(note.agentText).toContain("Your private memory from earlier work is intact");
    expect(note.agentText).not.toContain("memory.save");
  });
});
