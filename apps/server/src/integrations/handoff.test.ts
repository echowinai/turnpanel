import { describe, expect, it } from "vitest";
import { personEntersSecret } from "./tools.js";

const SPACE = "spc_01hzyabcdefghjkmnpqrstvwxy";

describe("handing a job's secret to the person", () => {
  it("fills the custom server form in with everything but the secret", () => {
    const err = personEntersSecret(SPACE, {
      target: "custom",
      route: "remote",
      owner: "person",
      settings: { url: "https://mcp.outreach.example.org/mcp", transport: "http", name: "founder-outreach" },
      secretHeaders: { Authorization: "Bearer hidden" },
    });
    expect(err.code).toBe("invalid_input");
    expect(err.details).toEqual({
      reason: "person_enters_secret",
      action: {
        id: "integrations.connect",
        params: {
          spaceId: SPACE,
          service: "custom",
          owner: "person",
          url: "https://mcp.outreach.example.org/mcp",
          transport: "http",
          name: "founder-outreach",
          header: "Authorization",
        },
      },
      link: `/spaces/${SPACE}/settings/integrations?view=custom&url=https%3A%2F%2Fmcp.outreach.example.org%2Fmcp&transport=http&name=founder-outreach&header=Authorization&owner=person`,
    });
    expect(JSON.stringify(err.details)).not.toContain("hidden");
  });

  it("names Authorization for a key, and another header by its own name", () => {
    const base = {
      target: "custom",
      route: "remote",
      owner: "space" as const,
      settings: { url: "https://mcp.example.org/mcp" },
    };
    expect(personEntersSecret(SPACE, { ...base, credential: "k" }).details).toMatchObject({
      action: { params: { header: "Authorization" } },
    });
    expect(personEntersSecret(SPACE, { ...base, secretHeaders: { "X-Api-Key": "k" } }).details).toMatchObject(
      {
        action: { params: { header: "X-Api-Key" } },
      },
    );
  });

  it("still builds the link when the space id isn't one the action's params take", () => {
    const err = personEntersSecret("spc_test", {
      target: "custom",
      route: "remote",
      owner: "person",
      settings: { url: "https://mcp.example.org/mcp" },
      credential: "k",
    });
    expect(err.details).toMatchObject({
      action: { params: { service: "custom", url: "https://mcp.example.org/mcp", header: "Authorization" } },
      link: expect.stringMatching(/^\/spaces\/spc_test\/settings\/integrations\?view=custom&/),
    });
  });

  it("opens a catalogue service's tile, without the custom form's fields", () => {
    const err = personEntersSecret(SPACE, {
      target: "notes",
      route: "key",
      owner: "space",
      settings: { url: "https://mcp.example.org/mcp" },
      credential: "k",
    });
    expect(err.details).toEqual({
      reason: "person_enters_secret",
      action: { id: "integrations.connect", params: { spaceId: SPACE, service: "notes", owner: "space" } },
      link: `/spaces/${SPACE}/settings/integrations?target=notes`,
    });
  });
});
