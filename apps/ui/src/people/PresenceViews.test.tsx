import { act, screen, waitFor } from "@testing-library/react";
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";
import { StreamProvider } from "../api/hooks";
import { type SocketLike, StreamClient } from "../api/stream";
import { findChrome, uiStylesheet } from "../testing/chrome";
import { renderPage } from "../testing/harness";
import { openJobOf, PresenceReporter, SpacePresenceLine, TypingIndicator } from "./PresenceViews";

class FakeSocket implements SocketLike {
  readyState = 1;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  sent: Record<string, unknown>[] = [];
  send(data: string | Uint8Array) {
    this.sent.push(JSON.parse(data as string));
  }
  close() {}
  event(sub: string, event: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify({ op: "event", sub, event }) }));
  }
  get presenceSub(): string {
    return (this.sent.find((f) => f.op === "sub") as { id: string }).id;
  }
}

function mount(ui: React.ReactElement, options: Parameters<typeof renderPage>[1] = {}) {
  const socket = new FakeSocket();
  const stream = new StreamClient({ socket: () => socket });
  renderPage(<StreamProvider client={stream}>{ui}</StreamProvider>, options);
  // The stream connects when the first subscription arrives.
  return { socket, open: () => act(() => socket.onopen?.({})) };
}

const here = (...people: [id: string, name: string, typing?: string][]) => ({
  type: "presence",
  people: people.map(([personId, name, typing]) => ({
    personId,
    name,
    jobId: typing ?? null,
    typingJobId: typing ?? null,
  })),
});

describe("who is in the space", () => {
  it("joins the space and says which job is open", async () => {
    const { socket, open } = mount(<PresenceReporter spaceId="spc_marketing" />);
    open();
    await waitFor(() =>
      expect(socket.sent.find((f) => f.op === "sub")).toMatchObject({
        topic: "space:spc_marketing:presence",
      }),
    );
    expect(openJobOf("/spaces/spc_marketing/jobs/job_1")).toBe("job_1");
    expect(openJobOf("/spaces/spc_marketing/jobs/new")).toBeNull();
    expect(openJobOf("/spaces/spc_marketing/memory")).toBeNull();
  });

  it("elsewhere, shows your face with your photo even when you are the only one here, then the Invite button", async () => {
    const me = "usr_01j0000000000000000000sam";
    const { socket, open } = mount(
      <SpacePresenceLine spaceId="spc_marketing" after={<button type="button">Invite</button>} />,
      {
        getJson: (path) => {
          if (path === "/api/sign-in/methods") return { turnpanel: false, personal: false };
          throw new Error(`unexpected ${path}`);
        },
        tools: {
          "people.inSpace": () => ({
            items: [{ id: me, name: "Sam Rivera", image: "data:image/png;base64,AAAA" }],
          }),
        },
      },
    );
    // The button is there before anyone's presence arrives.
    expect(await screen.findByRole("button", { name: "Invite" })).toBeInTheDocument();
    open();
    await waitFor(() => expect(socket.sent.some((f) => f.op === "sub")).toBe(true));
    socket.event(socket.presenceSub, here([me, "Sam Rivera"]));
    const face = await screen.findByRole("link", { name: "You (Sam Rivera)" });
    await waitFor(() =>
      expect(face.querySelector("img")).toHaveAttribute("src", "data:image/png;base64,AAAA"),
    );
  });

  it("removes the people row entirely when the last face leaves and there is no Invite", async () => {
    const { socket, open } = mount(<SpacePresenceLine spaceId="spc_marketing" />, {
      getJson: () => ({ turnpanel: false }),
    });
    open();
    await waitFor(() => expect(socket.sent.some((f) => f.op === "sub")).toBe(true));
    expect(document.querySelector("[data-space-people]")).toBeNull();
    socket.event(socket.presenceSub, here(["usr_p", "Priya Shah"]));
    expect(await screen.findByRole("list", { name: "In this space now" })).toBeInTheDocument();
    socket.event(socket.presenceSub, here());
    await waitFor(() => expect(document.querySelector("[data-space-people]")).toBeNull());
  });

  it.skipIf(!findChrome())(
    "keeps token spacing above and below one, several and wrapping faces",
    async () => {
      const { socket, open } = mount(<SpacePresenceLine spaceId="spc_marketing" />, {
        getJson: () => ({ turnpanel: false }),
      });
      open();
      await waitFor(() => expect(socket.sent.some((f) => f.op === "sub")).toBe(true));
      const browser = await chromium.launch({ executablePath: findChrome() as string });
      try {
        for (const count of [1, 3, 20]) {
          socket.event(
            socket.presenceSub,
            here(...Array.from({ length: count }, (_, i): [string, string] => [`usr_${i}`, `Person ${i}`])),
          );
          const row = await screen.findByRole("list", { name: "In this space now" });
          const html = row.parentElement?.outerHTML ?? "";
          const css = await uiStylesheet(html);
          for (const theme of ["light", "dark"]) {
            const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
            try {
              await page.setContent(
                `<html data-theme="${theme}"><style>${css}</style><body><div style="width:240px">${html}</div></body></html>`,
              );
              const spacing = await page.locator("[data-space-people]").evaluate((el) => {
                const style = getComputedStyle(el);
                return [style.marginTop, style.paddingBottom];
              });
              expect(spacing).toEqual(["8px", "8px"]);
            } finally {
              await page.close();
            }
          }
        }
      } finally {
        await browser.close();
      }
    },
    30_000,
  );

  it("says who is typing in this job and no one else", async () => {
    const { socket, open } = mount(<TypingIndicator spaceId="spc_marketing" jobId="job_1" />);
    open();
    await waitFor(() => expect(socket.sent.some((f) => f.op === "sub")).toBe(true));
    const me = "usr_01j0000000000000000000sam";
    socket.event(
      socket.presenceSub,
      here([me, "Sam Rivera", "job_1"], ["usr_p", "Priya Shah", "job_1"], ["usr_l", "Lee Okafor", "job_2"]),
    );
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Priya Shah is typing"));
    socket.event(socket.presenceSub, here([me, "Sam Rivera"]));
    await waitFor(() => expect(screen.getByRole("status")).toBeEmptyDOMElement());
  });
});
