import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, useLocation } from "react-router";
import { expect, it, vi } from "vitest";
import { DirectorVoice, DirectorVoiceButton } from "./DirectorVoice";

const client = vi.hoisted(() => ({
  toast: vi.fn(),
  save: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  connection: vi.fn(),
  directorOptions: vi.fn(),
  onLevel: () => () => {},
}));
vi.mock("../design/toast", () => ({ toast: client.toast }));
vi.mock("../director/useDirector", () => ({
  useDirector: () => ({
    data: { available: true, enabled: true, state: "idle", spaceId: "spc_d", jobId: "job_d" },
  }),
}));
vi.mock("../api/hooks", () => ({
  useToolMutation: () => ({ mutate: client.save }),
  useStreamStatus: () => "open",
  useTool: () => ({
    data: {
      localAvailable: true,
      voices: { local: ["trelis", "soprano"] },
      settings: { localSpeech: client.save.mock.calls.at(-1)?.[0].settings.localSpeech ?? "trelis" },
    },
  }),
}));
vi.mock("./hooks", () => ({
  useVoiceClient: () => ({
    client,
    snapshot: {
      phase: client.start.mock.calls.length > client.stop.mock.calls.length ? "live" : "idle",
      state: "listening",
      lines: [],
      recording: true,
      review: "/inbox",
    },
  }),
}));
function Frame() {
  const location = useLocation();
  return (
    <DirectorVoice admin>
      <DirectorVoiceButton />
      <Link to="/settings">Settings</Link>
      <span>{location.pathname}</span>
    </DirectorVoice>
  );
}
it("starts directly and keeps the conversation bound while navigating and reviewing", async () => {
  const user = userEvent.setup();
  const { rerender } = render(
    <MemoryRouter initialEntries={["/spaces/spc_other/jobs/job_other"]}>
      <Frame />
    </MemoryRouter>,
  );
  await user.click(screen.getByRole("button", { name: "Talk to Director" }));
  expect(client.toast).toHaveBeenCalledWith({
    title: expect.stringContaining("microphone stays on across pages"),
    body: expect.stringContaining("Director harness receives your words"),
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  rerender(
    <MemoryRouter>
      <Frame />
    </MemoryRouter>,
  );
  expect(screen.getByRole("status", { name: "Recording" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Trelis", pressed: true })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Soprano" }));
  expect(client.save).toHaveBeenCalledWith({ spaceId: "spc_d", settings: { localSpeech: "soprano" } });
  expect(client.start).toHaveBeenCalledWith({
    mode: "agent",
    director: true,
    engine: "local",
    spaceId: "spc_d",
    jobId: "job_d",
  });
  expect(client.directorOptions).toHaveBeenCalledWith({ spaceId: "spc_other", jobId: "job_other" }, true);
  await user.click(screen.getByRole("button", { name: "Open Director" }));
  await user.click(screen.getByRole("button", { name: "Text view" }));
  expect(screen.getByText("/director")).toBeInTheDocument();
  await user.click(screen.getByText("Settings"));
  expect(screen.getByRole("region", { name: "Director replies" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Close text view" }));
  await user.click(screen.getByRole("button", { name: "Text view" }));
  expect(screen.getByText("/settings")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Soprano", pressed: true })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Trelis" }));
  expect(client.save).toHaveBeenLastCalledWith({ spaceId: "spc_d", settings: { localSpeech: "trelis" } });
  expect(client.directorOptions).toHaveBeenLastCalledWith(null, true);
  await user.click(screen.getByRole("button", { name: "Alerts on" }));
  expect(client.directorOptions).toHaveBeenLastCalledWith(null, false);
  await user.click(screen.getByRole("button", { name: "Review" }));
  expect(screen.getByText("/inbox")).toBeInTheDocument();
  expect(client.start).toHaveBeenCalledTimes(1);
  expect(client.stop).not.toHaveBeenCalled();
  expect(screen.getByRole("status", { name: "Recording" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "End the voice session" }));
  expect(client.stop).toHaveBeenCalledOnce();
  rerender(
    <MemoryRouter>
      <Frame />
    </MemoryRouter>,
  );
  expect(screen.queryByRole("status", { name: "Recording" })).toBeNull();
  expect(screen.getByRole("button", { name: "Talk to Director" })).toBeVisible();
});
