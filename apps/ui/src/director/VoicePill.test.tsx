import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { VoiceClient, VoiceSnapshot } from "../voice/client";
import { LiveVoicePill } from "./VoicePill";

const snapshot = (patch: Partial<VoiceSnapshot> = {}): VoiceSnapshot => ({
  phase: "live",
  state: "listening",
  partial: null,
  lines: [],
  muted: false,
  playing: false,
  recording: true,
  error: null,
  endedReason: null,
  ...patch,
});

function fakeClient() {
  return {
    onLevel: () => () => {},
    setMuted: vi.fn(),
    interrupt: vi.fn(),
    stop: vi.fn(async () => {}),
  };
}

describe("Director's live voice pill", () => {
  it("says what the session is doing, shows the recording light and mutes and ends it", async () => {
    const client = fakeClient();
    render(<LiveVoicePill client={client as unknown as VoiceClient} snapshot={snapshot()} />);
    const pill = screen.getByRole("region", { name: "Voice session" });
    expect(pill).toHaveTextContent("Listening");
    expect(pill).toHaveTextContent("Say what you need");
    expect(screen.getByRole("status", { name: "Recording" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Mute" }));
    expect(client.setMuted).toHaveBeenCalledWith(true);
    await userEvent.click(screen.getByRole("button", { name: "End the voice session" }));
    expect(client.stop).toHaveBeenCalled();
  });

  it("keeps the words in a tray the person opens, and offers Interrupt only while it speaks", async () => {
    const client = fakeClient();
    const lines = [
      { role: "user" as const, text: "What is open on the garden shop launch?" },
      { role: "assistant" as const, text: "The price list review." },
    ];
    const { rerender } = render(
      <LiveVoicePill client={client as unknown as VoiceClient} snapshot={snapshot({ lines })} />,
    );
    expect(screen.queryByRole("button", { name: "Interrupt" })).toBeNull();
    expect(screen.queryByText("What is open on the garden shop launch?")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Show what was said" }));
    expect(screen.getByText("What is open on the garden shop launch?")).toBeInTheDocument();
    rerender(
      <LiveVoicePill
        client={client as unknown as VoiceClient}
        snapshot={snapshot({ lines, playing: true, error: "The connection dropped." })}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Interrupt" }));
    expect(client.interrupt).toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("The connection dropped.");
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

it("opens written replies explicitly, follows replacements, and dismisses without changing voice", async () => {
  const user = userEvent.setup();
  const client = { ...fakeClient(), setSpeakerMuted: vi.fn() };
  const pill = (text: string) => (
    <LiveVoicePill
      client={client as unknown as VoiceClient}
      controls={<span>Local voice</span>}
      snapshot={snapshot({
        speakerMuted: true,
        lines: [
          { role: "user", text: "My question" },
          { role: "assistant", text: "Spoken alert" },
        ],
        replies: text ? [{ messageId: "a", text }] : [],
      })}
    />
  );
  const { rerender } = render(pill(""));
  const button = screen.getByRole("button", { name: "Text view" });
  rerender(pill("First"));
  expect(screen.queryByText("First")).toBeNull();
  button.focus();
  await user.keyboard("{Enter}");
  expect(screen.getByText("First")).toBeVisible();
  rerender(pill("First answer"));
  const tray = screen.getByRole("region", { name: "Director replies" });
  expect(tray).toHaveTextContent("First answer");
  expect(tray).not.toHaveTextContent(/My question|Spoken alert/);
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Close text view" }));
  expect(button).toHaveFocus();
  rerender(pill("Another"));
  expect(screen.queryByText("Another")).toBeNull();
  await user.keyboard("{Enter}{Escape}");
  expect(button).toHaveAttribute("aria-expanded", "false");
  expect(client.setSpeakerMuted).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Unmute speaker" }));
  expect(client.setSpeakerMuted).toHaveBeenCalledWith(false);
  expect(client.setMuted).not.toHaveBeenCalled();
  expect(client.stop).not.toHaveBeenCalled();
});
