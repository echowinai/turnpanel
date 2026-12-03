import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { createFakeMove, FAKE_CHECK_PHRASE, FAKE_CODE } from "./fake";
import { MoveSection } from "./MoveSettings";
import type { Move } from "./types";

const future = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();
const target = {
  fingerprint: "SHA256:k3Y8hQ2m9fJ1xW0tPz7L4nV6bR5cD2aE8uG0iO3sT1y",
  platform: "linux",
  arch: "x86_64",
  address: "studio-2.example.net",
  turnpanelVersion: "0.0.0-nightly.90",
};

function open(
  o: { initial?: Partial<Move>; ticks?: number; multiNode?: boolean; role?: "owner" | "admin" } = {},
) {
  const fake = createFakeMove({
    ticks: o.ticks ?? 1000,
    multiNode: o.multiNode,
    initial: o.initial ?? null,
    now: () => Date.now(),
  });
  renderPage(<MoveSection />, {
    me: { id: "usr_sam", role: o.role ?? "owner" },
    getJson: (path) => fake.getJson(path),
    tools: { ...fake.tools, "backups.targets.list": () => ({ items: [] }) },
  });
  const sent = (name: string) => fake.calls.filter((c) => c.path === `/api/v1/tools/${name}`);
  return { fake, sent, user: userEvent.setup() };
}

describe("Settings, Move to another machine", () => {
  it("plans the move, then gives the code once and waits for the other machine", async () => {
    const { user, sent } = open();
    expect(await screen.findByRole("heading", { name: "What moves" })).toBeInTheDocument();
    expect(await screen.findByText("12.6 GB")).toBeInTheDocument();
    expect(screen.getByText("Render farm")).toBeInTheDocument();
    expect(screen.getByText("Base images")).toBeInTheDocument();
    expect(screen.getByText(/HTTPS certificate, Trusted proxies/)).toBeInTheDocument();
    const how = screen.getByRole("radiogroup", { name: "How to carry the organization" });
    expect(within(how).getByRole("radio", { name: /Directly/ })).toBeChecked();

    await user.click(screen.getByRole("button", { name: "Get a move code" }));
    expect(await screen.findByRole("textbox", { name: "Move code" })).toHaveValue(FAKE_CODE);
    expect(screen.getByRole("heading", { name: "Move from another TurnPanel" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Import a move" })).toHaveAttribute("href", "/setup/move");
    expect(screen.getByText("Waiting for the other machine")).toBeInTheDocument();
    expect(sent("move.start").at(-1)?.input).toEqual({ transport: "direct", undoHours: 24 });
  });

  it("can't start while the organization runs on more than one node", async () => {
    open({ multiNode: true });
    expect(await screen.findByText("This organization can't move yet")).toBeInTheDocument();
    expect(screen.getByText(/runs on more than one node/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Get a move code" })).toBeDisabled();
  });

  it("checks the six words the other machine shows before copying", async () => {
    const { user, sent } = open({
      initial: { state: "paired", target, checkPhrase: FAKE_CHECK_PHRASE, awaitingConfirmation: true },
    });
    expect(await screen.findByText("A machine used the code")).toBeInTheDocument();
    expect(screen.getByText("studio-2.example.net")).toBeInTheDocument();
    const field = screen.getByLabelText(/The words the other machine shows/);
    await user.type(field, "maple orbit candle river frost amber");
    await user.click(screen.getByRole("button", { name: "Confirm and start copying" }));
    expect(await screen.findByText(/Those words don't match/)).toBeInTheDocument();
    await user.clear(field);
    await user.type(field, FAKE_CHECK_PHRASE);
    await user.click(screen.getByRole("button", { name: "Confirm and start copying" }));
    expect(await screen.findByRole("region", { name: "Copy progress" })).toBeInTheDocument();
    expect(sent("move.confirm").at(-1)?.input).toMatchObject({ checkPhrase: FAKE_CHECK_PHRASE });
  });

  it("switches now after saying how long TurnPanel will be away, and shows the switch's steps", async () => {
    const { user, sent } = open({
      ticks: 1,
      initial: {
        state: "ready_to_switch",
        target,
        snapshots: [{ id: "a1", phase: "seed", at: new Date().toISOString(), bytes: 12_600_000_000 }],
      },
    });
    expect(await screen.findByText("Ready to switch", { selector: "p" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Switch now" }));
    const dialog = await screen.findByRole("dialog", { name: "Switch to the other machine now?" });
    expect(within(dialog).getByText(/comes back here by itself/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Switch now" }));
    expect(await screen.findByRole("list", { name: "Switch progress" })).toBeInTheDocument();
    expect(sent("move.switch").at(-1)?.input).toMatchObject({ at: "now" });
  });

  it("schedules the switch for a time", async () => {
    const { user, sent } = open({
      initial: { state: "ready_to_switch", target, snapshots: [] },
    });
    await screen.findByText("Ready to switch", { selector: "p" });
    const when = screen.getByLabelText("Or switch at");
    await user.type(when, "2030-01-15T14:00");
    await user.click(screen.getByRole("button", { name: "Schedule" }));
    await waitFor(() =>
      expect(sent("move.switch").at(-1)?.input).toMatchObject({ at: expect.stringMatching(/^2030-01-15/) }),
    );
  });

  it("undoes after the switch, saying the other machine's changes are lost", async () => {
    const { user, sent } = open({
      initial: {
        state: "switched",
        target,
        switchedAt: new Date().toISOString(),
        undoUntil: future(20),
        downtimeSeconds: 184,
      },
    });
    expect(await screen.findByText("The organization runs on the other machine")).toBeInTheDocument();
    expect(screen.getByText(/3 minutes without TurnPanel/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Undo the move" }));
    const dialog = await screen.findByRole("dialog", { name: "Undo the move?" });
    expect(
      within(dialog).getByText(/Anything done on the other machine since then is lost/),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole("checkbox"));
    await user.click(within(dialog).getByRole("button", { name: "Undo the move" }));
    expect(await screen.findByText("The last move was rolled back")).toBeInTheDocument();
    expect(sent("move.undo").at(-1)?.input).toMatchObject({ targetOff: true });
  });

  it("stops here to make a file only after saying so", async () => {
    const { user, sent } = open();
    await screen.findByText("12.6 GB");
    await user.click(screen.getByRole("radio", { name: /With a file/ }));
    await user.click(screen.getByRole("button", { name: "Stop and make the file" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop here and make the file?" });
    await user.click(within(dialog).getByRole("button", { name: "Stop and make the file" }));
    await waitFor(() => expect(sent("move.start").at(-1)?.input).toMatchObject({ transport: "file" }));
  });

  it("cancels before the switch", async () => {
    const { user, sent } = open({
      initial: {
        state: "seeding",
        target,
        progress: {
          phase: "Copying the first full copy",
          bytesDone: 4_200_000_000,
          bytesTotal: 12_600_000_000,
          etaSeconds: 240,
        },
      },
    });
    expect(await screen.findByText("4.20 GB of 12.6 GB, about 4 minutes left")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel the move" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel the move?" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel the move" }));
    expect(await screen.findByText("The last move was cancelled")).toBeInTheDocument();
    expect(sent("move.cancel")).toHaveLength(1);
  });

  it("lets admins who aren't the owner see a move but not act", async () => {
    open({ role: "admin" });
    expect(await screen.findByText("Only the organization's owner moves it")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Get a move code" })).not.toBeInTheDocument();
  });
});
