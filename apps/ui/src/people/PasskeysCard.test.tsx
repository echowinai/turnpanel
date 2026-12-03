import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { PasskeysCard } from "./PasskeysCard";

const show = (items: unknown[]) =>
  renderPage(<PasskeysCard />, {
    route: "/people/:personId",
    path: "/people/usr_p",
    tools: { "people.passkeys": () => ({ items }) },
  });

describe("the passkeys card", () => {
  it("says which address each passkey belongs to", async () => {
    show([
      {
        id: "a",
        name: "Laptop",
        address: "panel.example.org",
        createdAt: "2026-10-28T09:00:00Z",
        deviceType: "multiDevice",
      },
      { id: "b", name: "Key", address: null, createdAt: null, deviceType: "singleDevice" },
    ]);
    expect(await screen.findByText(/Works on panel\.example\.org/)).toBeInTheDocument();
    expect(screen.getByText("Made before addresses were recorded")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove Laptop" })).toBeInTheDocument();
  });

  it("names the address that works where this browser cannot make a passkey", async () => {
    show([]);
    expect(await screen.findByText("No passkeys yet.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add a passkey" })).toBeDisabled();
    expect(screen.getByText(/Passkeys work on this organization's own address/)).toBeInTheDocument();
  });
});
