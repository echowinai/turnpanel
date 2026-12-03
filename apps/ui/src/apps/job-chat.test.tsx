import { act, render, screen } from "@testing-library/react";
import { createClient, setTurnpanel } from "@turnpanel/app-sdk";
import type { AppToHost, HostToApp, JobLink } from "@turnpanel/app-sdk/protocol";
import { JobChat } from "@turnpanel/app-sdk/react";
import { afterEach, describe, expect, it } from "vitest";

// The SDK's JobChat, as an app's page uses it, against a fake host on the other end of the channel.
const ports: MessagePort[] = [];
afterEach(() => {
  for (const p of ports.splice(0)) p.close();
});

function connectApp(answer: (jobId: string) => JobLink | { code: string; message: string }) {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1, port2);
  const seen: AppToHost[] = [];
  port2.onmessage = (e: MessageEvent<AppToHost>) => {
    const m = e.data;
    seen.push(m);
    if (m.type !== "host") return;
    const a = answer((m.args as { jobId: string }).jobId);
    port2.postMessage(
      ("state" in a
        ? { type: "response", id: m.id, ok: true, value: a }
        : { type: "response", id: m.id, ok: false, error: a }) satisfies HostToApp,
    );
  };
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
  return { seen };
}

const tick = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

describe("JobChat", () => {
  it("asks the host to draw the job's chat with its options, and removes it when it goes", async () => {
    const host = connectApp((jobId) => ({ jobId, state: "available", title: "Summary", status: "running" }));
    const { rerender, unmount } = render(
      <JobChat jobId="job_mine" readOnly compact style={{ height: 320 }} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Loading the job's chat…");
    await tick();
    const asks = host.seen.filter((m) => m.type === "host");
    expect(asks).toEqual([
      expect.objectContaining({
        method: "job.embed",
        args: { slot: expect.any(String), jobId: "job_mine", readOnly: true, compact: true },
      }),
    ]);
    const slot = (asks[0] as { args: { slot: string } }).args.slot;
    // Options change in place, under the same slot.
    rerender(<JobChat jobId="job_mine" compact style={{ height: 320 }} />);
    await tick();
    expect(host.seen.filter((m) => m.type === "host").at(-1)).toMatchObject({
      args: { slot, readOnly: false, compact: true },
    });
    unmount();
    await tick();
    expect(host.seen.at(-1)).toEqual({ type: "unembed", slot });
  });

  it("says a deleted job is gone, and that a job the app didn't start can't be shown", async () => {
    connectApp((jobId) =>
      jobId === "job_gone"
        ? { jobId, state: "missing" }
        : { code: "forbidden", message: "An app can open only the jobs it started." },
    );
    const { rerender } = render(<JobChat jobId="job_gone" />);
    expect(await screen.findByText("This job was deleted.")).toBeInTheDocument();
    rerender(<JobChat jobId="job_theirs" />);
    expect(await screen.findByText("This app can show only the jobs it started.")).toBeInTheDocument();
  });

  it("asks nothing without a job id", async () => {
    const host = connectApp((jobId) => ({ jobId, state: "available" }));
    render(<JobChat jobId={null} />);
    await tick();
    expect(host.seen).toEqual([]);
  });
});
