import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { ImportV1Page } from "./ImportV1Page";

const APP_DATA = "/Users/sam/Library/Application Support/TurnPanel";
const AGENTS = "/Users/sam/.turnpanel/agents";

const summary = {
  spaces: 3,
  people: 2,
  conversations: 12,
  scripts: 1,
  apps: 0,
  schedules: 2,
  models: 0,
  bytes: 2048,
};
const idle = {
  state: "idle",
  startedAt: null,
  finishedAt: null,
  steps: [],
  error: null,
};

const detection = (input: { appData?: string; agentsRoot?: string }) => {
  const named = Boolean(input.appData);
  return {
    found: named,
    alreadyImported: false,
    agentsRoots: named
      ? [{ profileId: "default", profileName: "Default", path: input.agentsRoot ?? AGENTS }]
      : [],
    appData: named ? (input.appData ?? null) : null,
    summary: named
      ? summary
      : { ...summary, spaces: 0, people: 0, conversations: 0, schedules: 0, scripts: 0 },
    canRunSpaces: true,
    checked: named
      ? [{ path: input.appData, what: "app_data", found: true, note: "v1's application data." }]
      : [
          { path: APP_DATA, what: "app_data", found: false, note: "Not there." },
          {
            path: "/Users/sam/Library/Application Support/ALEX",
            what: "app_data",
            found: false,
            note: "Not there.",
          },
          { path: AGENTS, what: "agents", found: false, note: "Not there." },
        ],
  };
};

describe("the v1 import page", () => {
  it("says where it looked, then imports from folders named by hand", async () => {
    const started: unknown[] = [];
    renderPage(<ImportV1Page />, {
      tools: {
        "import.detect": (input) => detection(input as { appData?: string }),
        "import.status": () => idle,
        "import.start": (input) => {
          started.push(input);
          return { ...idle, state: "running" };
        },
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("No v1 install was found")).toBeInTheDocument();
    expect(screen.getByText("/Users/sam/Library/Application Support/ALEX")).toBeInTheDocument();
    await user.type(screen.getByLabelText(/Application data/), "/Volumes/Old/TurnPanel");
    await user.click(screen.getByRole("button", { name: "Look there" }));
    expect(await screen.findByText("v1 was found")).toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Bring it over" }));
    await waitFor(() => expect(started).toEqual([{ appData: "/Volumes/Old/TurnPanel" }]));
  });

  it("keeps the folder fields when a named folder isn't v1's, and can go back to the usual places", async () => {
    const { ApiError } = await import("@turnpanel/api");
    renderPage(<ImportV1Page />, {
      tools: {
        "import.detect": (input) =>
          (input as { appData?: string }).appData
            ? new ApiError("invalid_input", "/tmp doesn't look like v1's application data.")
            : detection({}),
        "import.status": () => idle,
      },
    });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/Application data/), "/tmp");
    await user.click(screen.getByRole("button", { name: "Look there" }));
    expect(await screen.findByText(/doesn't look like v1's application data/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Application data/)).toHaveValue("/tmp");
    await user.click(screen.getByRole("button", { name: "Look in the usual places again" }));
    expect(await screen.findByText("No v1 install was found")).toBeInTheDocument();
  });

  it("still draws when the server is older than the page and doesn't say where it looked", async () => {
    const { checked: _, ...old } = detection({ appData: APP_DATA });
    renderPage(<ImportV1Page />, {
      tools: { "import.detect": () => old, "import.status": () => idle },
    });
    expect(await screen.findByText("v1 was found")).toBeInTheDocument();
    expect(screen.getByText(/restart TurnPanel and look again/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Bring it over" })).toBeInTheDocument();
  });
});
