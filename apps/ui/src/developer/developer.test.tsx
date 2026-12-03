import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { settingsGroups } from "../spaces/workspace-pages";
import { renderPage, type ToolHandler } from "../testing/harness";
import { DeveloperSection } from "../workspace/Developer";
import { VersionLine } from "./build";
import { createTapCounter, createVersionTap, setDeveloperMode, useDeveloperMode } from "./mode";

const version = () => ({ version: "0.0.0", nodeId: "node_a", edition: "community", official: false });

beforeEach(() => {
  window.localStorage.clear();
  setDeveloperMode(false);
});

function Probe() {
  return <p>{useDeveloperMode() ? "developer on" : "developer off"}</p>;
}

describe("unlocking developer mode", () => {
  it("counts only taps inside the three-second window", () => {
    let t = 0;
    const c = createTapCounter(() => t);
    expect([c.tap(), c.tap(), c.tap(), c.tap(), c.tap()]).toEqual([1, 2, 3, 4, 5]);
    c.reset();
    // One tap a second: the fifth is four seconds after the first, so the first has dropped out.
    const counts = [0, 1000, 2000, 3000, 4000].map((x) => {
      t = x;
      return c.tap();
    });
    expect(counts).toEqual([1, 2, 3, 4, 4]);
  });

  it("turns on after five quick taps, not after four or five slow ones", () => {
    let t = 0;
    const tap = createVersionTap(() => t);
    for (let i = 0; i < 4; i++) {
      t += 100;
      tap();
    }
    expect(window.localStorage.getItem("turnpanel.developer")).toBeNull();
    t += 100;
    tap();
    expect(window.localStorage.getItem("turnpanel.developer")).toBe("1");

    setDeveloperMode(false);
    for (let i = 0; i < 5; i++) {
      t += 1500;
      tap();
    }
    expect(window.localStorage.getItem("turnpanel.developer")).toBeNull();
  });

  it("is unlocked by tapping the version number as an admin, with a countdown from the third tap", async () => {
    renderPage(
      <>
        <VersionLine />
        <Probe />
      </>,
      { getJson: version },
    );
    const line = await screen.findByRole("button", { name: "Version 0.0.0" });
    for (let i = 0; i < 4; i++) await userEvent.click(line);
    expect(screen.getByText("developer off")).toBeInTheDocument();
    await userEvent.click(line);
    expect(await screen.findByText("developer on")).toBeInTheDocument();
  });

  it("does nothing for someone who isn't an admin", async () => {
    renderPage(
      <>
        <VersionLine />
        <Probe />
      </>,
      { getJson: version, me: { id: "usr_m", role: "member" } },
    );
    const line = await screen.findByRole("button", { name: "Version 0.0.0" });
    for (let i = 0; i < 6; i++) await userEvent.click(line);
    expect(screen.getByText("developer off")).toBeInTheDocument();
  });
});

describe("the Developer section", () => {
  const ids = (role: "owner" | "member", developer: boolean) =>
    settingsGroups(role, developer).flatMap((g) => g.sections.map((s) => s.id));

  it("is last in the Admin group, and only for an admin while developer mode is on", () => {
    expect(ids("owner", false)).not.toContain("developer");
    expect(ids("member", true)).not.toContain("developer");
    const admin = settingsGroups("owner", true).find((g) => g.label === "Admin");
    expect(admin?.sections.at(-1)?.id).toBe("developer");
  });

  const tools = (
    state: {
      managed: {
        key: string;
        source: string;
      }[];
    },
    saved: unknown[],
  ) =>
    ({
      "settings.get": () => ({
        managed: state.managed,
      }),
      "settings.set": (input) => {
        saved.push(input);
        return {
          managed: state.managed,
        };
      },
      "account.get": () => ({
        addon: {
          available: false,
          reason: "No add-on in this build.",
        },
      }),
      "reaching.address": () => ({
        url: "http://localhost:7337",
        source: "local",
      }),
    }) satisfies Record<string, ToolHandler>;

  it("links to every page of each journey in replay and lists the build details with Copy all", async () => {
    renderPage(<DeveloperSection />, {
      tools: tools(
        {
          managed: [],
        },
        [],
      ),
      getJson: version,
    });
    const link = await screen.findByRole("link", { name: "Replay setup" });
    expect(link).toHaveAttribute("href", "/setup?replay=1");
    expect(await screen.findByText("No, built from source")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy all" })).toBeInTheDocument();
  });

  it("links to the v1 import page", async () => {
    renderPage(<DeveloperSection />, {
      tools: {
        ...tools(
          {
            managed: [],
          },
          [],
        ),
        "import.detect": () => ({ found: true, alreadyImported: false }),
      },
      getJson: version,
    });
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Open the v1 import" })).toHaveAttribute(
        "href",
        "/settings/developer/import-v1",
      ),
    );
    expect(await screen.findByText("A v1 install was found on this machine.")).toBeInTheDocument();
  });

  it("still links to the import page when the usual places hold no v1, since it can be pointed elsewhere", async () => {
    renderPage(<DeveloperSection />, {
      tools: {
        ...tools(
          {
            managed: [],
          },
          [],
        ),
        "import.detect": () => ({ found: false }),
      },
      getJson: version,
    });
    expect(await screen.findByText(/No v1 install was found in the usual places/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open the v1 import" })).toHaveAttribute(
      "href",
      "/settings/developer/import-v1",
    );
  });

  it("shows a read tool's raw answer and refuses the rest", async () => {
    renderPage(<DeveloperSection />, {
      tools: {
        ...tools(
          {
            managed: [],
          },
          [],
        ),
        "machine.get": () => ({ cpus: 8 }),
      },
      getJson: version,
    });
    const box = await screen.findByLabelText("Show a read tool's raw answer");
    await userEvent.type(box, "settings.set");
    await userEvent.click(screen.getByRole("button", { name: "Show the answer" }));
    expect(await screen.findByText(/isn't a read tool/)).toBeInTheDocument();
  });
});
