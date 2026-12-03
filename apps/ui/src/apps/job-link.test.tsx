import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createClient, setTurnpanel } from "@turnpanel/app-sdk";
import type { AppToHost, HostToApp, JobLink } from "@turnpanel/app-sdk/protocol";
import { useJobLink } from "@turnpanel/app-sdk/react";
import { afterEach, describe, expect, it } from "vitest";

// The SDK's useJobLink, as an app's button uses it, against a fake host on the other end of the channel.
const ports: MessagePort[] = [];
afterEach(() => {
  for (const p of ports.splice(0)) p.close();
});

function connectApp(answer: (jobId: string, method: string) => JobLink) {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1, port2);
  const seen: string[] = [];
  port2.onmessage = (e: MessageEvent<AppToHost>) => {
    const m = e.data;
    if (m.type !== "host") return;
    const jobId = (m.args as { jobId: string }).jobId;
    seen.push(`${m.method}:${jobId}`);
    port2.postMessage({
      type: "response",
      id: m.id,
      ok: true,
      value: answer(jobId, m.method),
    } satisfies HostToApp);
  };
  const push = (data: unknown) =>
    port2.postMessage({ type: "event", topic: "job.status", data } satisfies HostToApp);
  setTurnpanel(
    createClient(port1, {
      appId: "app_01jtestaaaaaaaaaaaaaaaaaaa",
      theme: "light",
      mount: "page",
      viewId: null,
      props: {},
      person: { displayName: "Sam Rivera" },
      sdkVersion: "1",
    }),
  );
  return { seen, push };
}

function OpenJob({ jobId }: { jobId: string | null }) {
  const job = useJobLink(jobId);
  return (
    <div>
      <button type="button" disabled={!job.canOpen} onClick={() => void job.open()}>
        Open the job
      </button>
      {job.link?.state === "missing" ? <p>That job was deleted.</p> : null}
    </div>
  );
}

describe("useJobLink", () => {
  it("enables the button for a job that is there, and opens it on a click", async () => {
    const host = connectApp((jobId) => ({ jobId, state: "available", title: "Summary", status: "idle" }));
    render(<OpenJob jobId="job_mine" />);
    const button = screen.getByRole("button", { name: "Open the job" });
    expect(button).toBeDisabled();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(button).toBeEnabled();
    await userEvent.click(button);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(host.seen).toEqual(["job.check:job_mine", "job.open:job_mine"]);
  });

  it("disables the button and says so when the job is gone", async () => {
    connectApp((jobId) => ({ jobId, state: "missing" }));
    render(<OpenJob jobId="job_gone" />);
    expect(await screen.findByText("That job was deleted.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open the job" })).toBeDisabled();
  });

  it("asks nothing without a job id, and checks again when the job's status changes", async () => {
    let state: JobLink["state"] = "available";
    const host = connectApp((jobId) => ({ jobId, state }));
    const { rerender } = render(<OpenJob jobId={null} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(host.seen).toEqual([]);
    rerender(<OpenJob jobId="job_mine" />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    state = "archived";
    host.push({ jobId: "job_mine", status: "idle" });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(host.seen).toEqual(["job.check:job_mine", "job.check:job_mine"]);
    expect(screen.getByRole("button", { name: "Open the job" })).toBeEnabled();
  });
});
