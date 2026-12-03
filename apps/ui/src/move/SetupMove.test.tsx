import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPage } from "../testing/harness";
import { createFakeMove, FAKE_BAD_CODES, FAKE_CHECK_PHRASE, FAKE_CODE } from "./fake";
import { SetupMovePage } from "./SetupMove";
import { SETUP_MOVE_PATH, type SetupMoveStatus } from "./types";

afterEach(() => {
  vi.unstubAllGlobals();
});

const status = (s: Partial<SetupMoveStatus>): SetupMoveStatus => ({
  state: "none",
  bytesDone: 0,
  bytesTotal: 12_600_000_000,
  snapshotsRestored: 0,
  error: null,
  moveId: "mov_1",
  source: "https://northwind.example.net",
  organization: { id: "wsp_northwind", name: "Northwind Studio" },
  ...s,
});

/** The page with the fake, or with a fixed status for the move this machine follows. */
function open(o: { needsOwner?: boolean; personal?: boolean; fixed?: SetupMoveStatus } = {}) {
  const fake = createFakeMove({ ticks: 1000 });
  renderPage(<SetupMovePage />, {
    route: "/setup/move",
    postJson: (path, body) => fake.postJson(path.split("?")[0] ?? path, body),
    getJson: (requestPath) => {
      const path = requestPath.split("?")[0] ?? requestPath;
      if (path === `${SETUP_MOVE_PATH}/eligibility`)
        return {
          eligible: o.needsOwner ?? true,
          personal: o.personal ?? false,
          reason: "This installation has spaces.",
        };
      if (path === SETUP_MOVE_PATH && o.fixed) return o.fixed;
      return fake.getJson(path);
    },
  });
  return { fake, user: userEvent.setup() };
}

async function enter(user: ReturnType<typeof userEvent.setup>, code: string) {
  const box = await screen.findByLabelText(/^Move code/);
  await user.clear(box);
  await user.type(box, code);
  await user.click(screen.getByRole("button", { name: "Continue" }));
}

describe("Move from another TurnPanel, in setup", () => {
  it("opens the code, shows the organization and the six words to confirm on the other machine", async () => {
    const { user, fake } = open();
    expect(await screen.findByRole("heading", { name: "Move from another TurnPanel" })).toBeInTheDocument();
    await enter(user, FAKE_CODE);
    expect(await screen.findByRole("heading", { name: "Moving Northwind Studio here" })).toBeInTheDocument();
    expect(screen.getByText("From https://northwind.example.net, 12.6 GB.")).toBeInTheDocument();
    const words = within(screen.getByRole("region", { name: "Check words" })).getAllByRole("listitem");
    expect(words.map((w) => w.textContent?.replace(/^\d+/, ""))).toEqual(FAKE_CHECK_PHRASE.split(" "));
    // A VM space on a machine without VMs is said, not refused (section 3.3).
    expect(screen.getByText("Some spaces won't start here")).toBeInTheDocument();
    expect(screen.getByText(/need a sandbox this machine cannot run/)).toBeInTheDocument();
    expect(fake.calls.find((c) => c.path === `${SETUP_MOVE_PATH}/open`)?.input).toEqual({ code: FAKE_CODE });
  });

  it.each([
    [FAKE_BAD_CODES.incomplete, /That code isn't complete/],
    [FAKE_BAD_CODES.expired, /expired or was replaced/],
    [FAKE_BAD_CODES.notFresh, /A move only goes to a fresh install/],
    [FAKE_BAD_CODES.older, /Update it to 0\.0\.0-nightly\.92 or later/],
    [FAKE_BAD_CODES.tooSmall, /needs 15\.0 GB free and has 9\.00 GB/],
    [FAKE_BAD_CODES.unreachable, /can't reach the TurnPanel the code is from/],
  ])("says why a code didn't open (%s)", async (code, words) => {
    const { user } = open();
    await enter(user, code);
    expect(await screen.findByRole("alert")).toHaveTextContent(words);
    expect(screen.getByRole("heading", { name: "Move from another TurnPanel" })).toBeInTheDocument();
  });

  it("shows the words again after a reload, until they are confirmed", async () => {
    open({
      fixed: status({ state: "waiting_confirmation", checkPhrase: FAKE_CHECK_PHRASE, bytesTotal: 0 }),
    });
    expect(await screen.findByRole("heading", { name: "Moving Northwind Studio here" })).toBeInTheDocument();
    const words = screen.getByRole("region", { name: "Check words" });
    for (const w of FAKE_CHECK_PHRASE.split(" ")) expect(within(words).getByText(w)).toBeInTheDocument();
  });

  it("follows the copy, with its progress", async () => {
    open({
      fixed: status({ state: "seeding", phase: "Copying the first full copy", bytesDone: 4_200_000_000 }),
    });
    expect(await screen.findByRole("heading", { name: "Copying Northwind Studio" })).toBeInTheDocument();
    expect(screen.getByText("4.20 GB of 12.6 GB")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop and start over" })).toBeInTheDocument();
  });

  it("waits for the switch, which happens on the other machine", async () => {
    open({ fixed: status({ state: "ready", bytesDone: 12_600_000_000, snapshotsRestored: 1 }) });
    expect(
      await screen.findByRole("heading", { name: "Ready: the switch happens on the other machine" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Copied, and kept up to date until the switch")).toBeInTheDocument();
  });

  it("is the organization after the switch, and opens sign-in", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const { user } = open({
      fixed: status({
        state: "switched",
        movedFrom: {
          moveId: "mov_1",
          source: "https://northwind.example.net",
          at: new Date().toISOString(),
        },
      }),
    });
    expect(
      await screen.findByRole("heading", { name: "Northwind Studio runs here now" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(assign).toHaveBeenCalledWith("/sign-in");
  });

  it("says the other machine cancelled, and starts again", async () => {
    open({ fixed: status({ state: "cancelled" }) });
    expect(await screen.findByText("The move was cancelled")).toBeInTheDocument();
    expect(screen.getByText(/It was cancelled on https:\/\/northwind\.example\.net/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Move code/)).toBeInTheDocument();
  });

  it("says a rolled back switch left the organization on the other machine", async () => {
    open({
      fixed: status({
        state: "rolled_back",
        error: "This machine didn't start healthy, so the move was rolled back.",
      }),
    });
    expect(await screen.findByRole("heading", { name: "The move didn't finish" })).toBeInTheDocument();
    expect(screen.getByText(/didn't start healthy/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start again" })).toBeInTheDocument();
  });

  it("refuses on a machine that is set up already", async () => {
    open({ needsOwner: false });
    expect(
      await screen.findByRole("heading", { name: "This TurnPanel is set up already" }),
    ).toBeInTheDocument();
  });
  it("shows a checked file after reload without asking for an online phrase", async () => {
    const { user, fake } = open({
      personal: true,
      fixed: status({ state: "waiting_confirmation", transport: "file", checkPhrase: "", spaces: [] }),
    });
    expect(await screen.findByText("Ready to import this Move file")).toBeInTheDocument();
    expect(screen.getByText(/source owner becomes your local person/)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Check words" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import this move" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Import this move" }));
    expect(fake.calls.some((c) => c.path === `${SETUP_MOVE_PATH}/import-file`)).toBe(true);
  });

  it("explains decryption, Personal accounts and file recovery before opening a move", async () => {
    const { user } = open({ personal: true });
    expect(await screen.findByText(/Personal accepts one owner only/)).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "A move file" }));
    expect(screen.getByText(/corresponding move code is required to decrypt/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });
  it.each(["ready", "failed"] as const)(
    "keeps the remote setup token when stopping or retrying %s",
    async (state) => {
      const assign = vi.fn();
      vi.stubGlobal("location", { ...window.location, search: "?token=remote-setup-link", assign });
      const { user } = open({ fixed: status({ state }) });
      await user.click(
        await screen.findByRole("button", {
          name: state === "ready" ? "Stop and start over" : "Start again",
        }),
      );
      expect(assign).toHaveBeenCalledWith("/setup/move?token=remote-setup-link");
    },
  );
});
