import { describe, expect, it } from "vitest";
import { answeredElsewhere, journeyOf, wordsOf } from "./steps";

describe("the journeys", () => {
  it("gives Personal a local owner and agent setup without accounts or invitations", () => {
    expect(journeyOf("personal", { v1Found: false })).toEqual([
      "welcome",
      "agents",
      "first-space",
      "sign-in",
      "models",
      "done",
    ]);
  });
  it("gives Server the machine, address, email, space, agents and invitations", () => {
    expect(journeyOf("server", { v1Found: false })).toEqual([
      "welcome",
      "owner",
      "machine",
      "reaching",
      "email",
      "first-space",
      "harnesses",
      "invite",
      "done",
    ]);
  });

  it("is five pages on a computer whose deployment answered the rest (a TurnPanel Cloud computer)", () => {
    const cloud = {
      managed: new Set(["public_url", "mail_transport"]),
      ownerMadeElsewhere: true,
      machineManaged: true,
    };
    expect(journeyOf("server", { v1Found: false }).filter((id) => !answeredElsewhere(id, cloud))).toEqual([
      "welcome",
      "first-space",
      "harnesses",
      "invite",
      "done",
    ]);
  });

  it("says what skipping costs on every skippable page", () => {
    for (const id of journeyOf("server", { v1Found: true })) {
      const words = wordsOf(id, "server");
      if (words.skippable) expect(words.skipCost).toBeTruthy();
    }
  });
});

describe("pages answered elsewhere", () => {
  const none = { managed: new Set<string>(), ownerMadeElsewhere: false, machineManaged: false };

  it("leaves nothing out when the deployment manages nothing", () => {
    for (const id of journeyOf("server", { v1Found: true }))
      expect(answeredElsewhere(id, none), id).toBe(false);
  });

  it("leaves out each page by what it decides", () => {
    expect(answeredElsewhere("owner", { ...none, ownerMadeElsewhere: true })).toBe(true);
    expect(answeredElsewhere("machine", { ...none, machineManaged: true })).toBe(true);
    expect(answeredElsewhere("reaching", { ...none, managed: new Set(["public_url"]) })).toBe(true);
    expect(answeredElsewhere("reaching", { ...none, managed: new Set(["tunnel"]) })).toBe(true);
    expect(answeredElsewhere("email", { ...none, managed: new Set(["smtp_host"]) })).toBe(true);
    expect(answeredElsewhere("email", { ...none, managed: new Set(["mail_transport"]) })).toBe(true);
    // A managed setting that isn't the page's answer leaves it in.
    expect(answeredElsewhere("reaching", { ...none, managed: new Set(["smtp_host", "https_mode"]) })).toBe(
      false,
    );
    expect(answeredElsewhere("first-space", { ...none, managed: new Set(["tunnel"]) })).toBe(false);
  });
});
