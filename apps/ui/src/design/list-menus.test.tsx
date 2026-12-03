import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { Outlet } from "react-router";
import { describe, expect, it } from "vitest";
import { AppsPage } from "../apps/AppsPage";
import { AutomationsPage } from "../automations/AutomationsPage";
import { FilesPage } from "../files/FilesPage";
import { MemoryPage } from "../memory/MemoryPage";
import { SkillsPage } from "../skills/SkillsPage";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { PeoplePage } from "../workspace/People";

/** Every list that offers a right-click and long-press menu calls the same tool its own buttons do. */
const rightClick = (text: string | RegExp) =>
  userEvent.pointer({ keys: "[MouseRight]", target: screen.getByText(text) });

describe("context menus on lists", () => {
  it("files: Delete asks first, then writes with delete", async () => {
    const { callTool } = renderPage(<FilesPage />, {
      tools: {
        "files.list": (input) =>
          (input as { path: string }).path === "/mnt"
            ? new ApiError("not_found", "No shares.")
            : {
                path: "/work",
                entries: [
                  {
                    name: "plan.md",
                    path: "/work/plan.md",
                    kind: "file",
                    size: 10,
                    modifiedAt: "2026-10-01T09:00:00.000Z",
                  },
                ],
              },
        "files.write": () => ({ path: "/work/plan.md", size: 0 }),
      },
    });
    await screen.findByText("plan.md");
    await rightClick("plan.md");
    expect(await screen.findByRole("menuitem", { name: "Copy path" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(callTool).toHaveBeenCalledWith(
      "files.write",
      { path: "/work/plan.md", delete: true },
      expect.anything(),
    );
  });

  it("memory: Pin saves pinned, Delete asks first", async () => {
    const { callTool } = renderPage(<MemoryPage />, {
      tools: {
        "memory.list": () => ({
          items: [
            {
              name: "style-guide",
              description: "How we write",
              kind: "reference",
              pinned: false,
              path: "/space/memory/style-guide.md",
              body: "Short sentences.",
              archived: false,
            },
          ],
          archivedCount: 0,
          folder: "/space/memory",
        }),
        "memory.settings.get": () => ({ inject: true, pastJobSearch: true, curator: true }),
        "memory.save": () => ({ ok: true }),
        "memory.forget": () => ({ ok: true }),
      },
    });
    await screen.findByText("style-guide");
    await rightClick("style-guide");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Pin" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "memory.save",
        { name: "style-guide", pinned: true },
        expect.anything(),
      ),
    );
    await rightClick("style-guide");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(callTool).not.toHaveBeenCalledWith("memory.forget", expect.anything(), expect.anything());
    await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "memory.forget",
        { name: "style-guide", archived: false },
        expect.anything(),
      ),
    );
  });

  it("skills: opens and copies the folder path", async () => {
    renderPage(<SkillsPage />, {
      tools: {
        "skills.find": () => ({
          items: [
            {
              name: "release-notes",
              description: "Draft notes",
              path: "skills/release-notes",
              thirdParty: false,
              imported: false,
              triggers: [],
              fileCount: 1,
              scripts: [],
              scriptWarning: null,
              selfEvolving: true,
              selfEvolvingLocked: null,
            },
          ],
        }),
        "skills.review": () => ({ items: [] }),
      },
    });
    await screen.findByText("release-notes");
    await rightClick("release-notes");
    expect(await screen.findByRole("menuitem", { name: "Edit skill" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Copy folder path" })).toBeInTheDocument();
  });

  it("automations: Run now calls automations.run", async () => {
    const { callTool } = renderPage(<AutomationsPage />, {
      tools: {
        "automations.list": () => ({
          items: [
            {
              id: "a1",
              file: "digest",
              name: "Daily digest",
              description: null,
              enabled: true,
              status: "active",
              statusReason: null,
              triggerSummary: "Every day at 9:00",
              triggerKind: "schedule",
              actionType: "job",
              runAs: "space",
              consented: null,
              nextRunAt: null,
              lastRunAt: null,
              lastRunStatus: null,
              webhookPath: null,
              hasWebhookSecret: false,
              definition: null,
            },
          ],
        }),
        "automations.run": () => ({ status: "started", reason: null }),
      },
    });
    await screen.findByText("Daily digest");
    await rightClick("Daily digest");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Run now" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith("automations.run", { id: "a1" }, expect.anything()),
    );
  });

  it("apps: Open is offered for an installed app", async () => {
    renderPage(<AppsPage />, {
      tools: {
        "apps.list": () => ({
          items: [
            {
              id: "app_budget",
              name: "Budget tracker",
              description: "Spend",
              version: "1",
              status: "installed",
              enabled: true,
              capabilities: [],
              views: [],
              problem: null,
            },
          ],
        }),
      },
    });
    await screen.findByText("Budget tracker");
    await rightClick("Budget tracker");
    expect(await screen.findByRole("menuitem", { name: "Open" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Open in new window" })).not.toBeInTheDocument();
  });

  it("people: Change role calls people.setRole, and nobody can change the owner", async () => {
    const person = (id: string, name: string, role: string) => ({
      id,
      name,
      email: `${name.split(" ")[0]?.toLowerCase()}@example.org`,
      role,
      shortId: id,
      createdAt: "2026-10-01T09:00:00.000Z",
      removedAt: null,
    });
    const { callTool } = renderPage(<PeoplePage />, {
      routes: [
        {
          element: <Outlet context={{ spaces: [marketing] }} />,
          children: [{ path: "/", element: <PeoplePage /> }],
        },
      ],
      tools: {
        "people.list": () => ({
          items: [person("usr_a", "Priya Shah", "member"), person("usr_b", "Sam Rivera", "owner")],
          next: null,
        }),
        "people.setRole": () => person("usr_a", "Priya Shah", "admin"),
      },
    });
    await screen.findByText("Priya Shah");
    await rightClick("Sam Rivera");
    expect(await screen.findByRole("menuitem", { name: "Copy email" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Change role" })).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await rightClick("Priya Shah");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Change role" }));
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "Admin" }));
    await waitFor(() =>
      expect(callTool).toHaveBeenCalledWith(
        "people.setRole",
        { personId: "usr_a", role: "admin" },
        expect.anything(),
      ),
    );
  });
});
