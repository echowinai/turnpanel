import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { canUse } from "../api/capabilities";
import { renderPage } from "../testing/harness";
import { MemoryPage } from "./MemoryPage";

const tools = {
  "memory.list": () => ({ items: [], archivedCount: 0, folder: "/space/memory" }),
  "memory.settings.get": () => ({ inject: true, pastJobSearch: true, curator: true }),
};

describe("controls follow what the person may use", () => {
  it("shows Add a memory when the server lists memory.save", async () => {
    renderPage(<MemoryPage />, {
      tools,
      visible: ["memory.list", "memory.save"],
      me: { id: "u", role: "member" },
    });
    expect(await screen.findByRole("button", { name: "Add a memory" })).toBeInTheDocument();
  });

  it("hides it when the server doesn't list the tool for this person", async () => {
    renderPage(<MemoryPage />, { tools, visible: ["memory.list"], me: { id: "u", role: "member" } });
    await screen.findByText(/doesn't remember anything yet/);
    expect(screen.queryByRole("button", { name: "Add a memory" })).not.toBeInTheDocument();
  });

  it("hides it for a viewer even when no list could be read", async () => {
    renderPage(<MemoryPage />, {
      tools,
      me: { id: "u", role: "member" },
      space: { ...(await import("../testing/fixtures")).marketing, role: "viewer" },
    });
    await screen.findByText(/doesn't remember anything yet/);
    expect(screen.queryByRole("button", { name: "Add a memory" })).not.toBeInTheDocument();
  });

  it("decides by role and listing", () => {
    const member = { role: "member" as const };
    expect(canUse("people.invite", { me: member, visible: null })).toBe(false);
    expect(canUse("people.invite", { me: { role: "admin" }, visible: null })).toBe(true);
    expect(canUse("people.invite", { me: { role: "admin" }, visible: new Set(["people.list"]) })).toBe(false);
    expect(
      canUse("secrets.set", { me: member, space: { role: "member" }, visible: null, owner: "person" }),
    ).toBe(true);
    expect(
      canUse("secrets.set", { me: member, space: { role: "member" }, visible: null, owner: "space" }),
    ).toBe(false);
    expect(canUse("audit.query", { me: { role: "auditor" }, visible: null })).toBe(true);
  });
});
