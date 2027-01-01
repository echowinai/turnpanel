import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Responder } from "./Approvals";
import { ElicitationCard } from "./Elicitation";
import type { RequestHost } from "./RequestCard";
import { pendingForYou, promptsOf, RequestPanel, useAnswered } from "./RequestPanel";
import type { Item } from "./transcript";

type Elicitation = Extract<Item, { type: "elicitation" }>;

const form: Elicitation = {
  type: "elicitation",
  key: "e:el1",
  elicitationId: "el1",
  server: "bookings",
  message: "A few details for the booking.",
  mode: "form",
  requestedSchema: {
    type: "object",
    properties: {
      name: { type: "string", title: "Your name", minLength: 2 },
      email: { type: "string", title: "Email", format: "email" },
      people: { type: "integer", title: "People", minimum: 1, maximum: 12, default: 2 },
      window: { type: "boolean", title: "Window seat", default: true },
      room: {
        type: "string",
        title: "Room",
        oneOf: [
          { const: "juniper", title: "Juniper" },
          { const: "maple", title: "Maple" },
        ],
        default: "juniper",
      },
      extras: {
        type: "array",
        title: "Extras",
        items: { type: "string", enum: ["projector", "whiteboard", "coffee"] },
        maxItems: 2,
      },
    },
    required: ["name", "people"],
  },
};

const link: Elicitation = {
  type: "elicitation",
  key: "e:el2",
  elicitationId: "el2",
  server: "bookings",
  message: "Pay the deposit to hold the room.",
  mode: "url",
  url: "https://pay.example.com/checkout/42?ref=job",
};

function responder(overrides: Partial<Responder> = {}): Responder {
  return { personId: "usr_sam", mayAnswer: () => true, respond: vi.fn(async () => ({})), ...overrides };
}

afterEach(() => vi.restoreAllMocks());

describe("an MCP form (elicitation, form mode)", () => {
  it("draws each field from the server's schema, with its defaults and which are optional", () => {
    render(<ElicitationCard item={form} responder={responder()} />);
    expect(screen.getByRole("heading", { name: "bookings needs some details" })).toBeInTheDocument();
    expect(screen.getByText("A few details for the booking.")).toBeInTheDocument();
    expect(screen.getByLabelText("Your name")).toHaveValue("");
    expect(screen.getByLabelText("Email (optional)")).toHaveAttribute("type", "email");
    expect(screen.getByLabelText("People")).toHaveValue(2);
    expect(screen.getByRole("checkbox", { name: "Window seat (optional)" })).toBeChecked();
    expect(screen.getByRole("combobox", { name: "Room" })).toHaveTextContent("Juniper");
    const extras = screen.getByRole("group", { name: "Extras (optional)" });
    expect(within(extras).getAllByRole("checkbox")).toHaveLength(3);
    expect(screen.getByText("What you enter goes to bookings.")).toBeInTheDocument();
  });

  it("checks the answers before sending, and says what is wrong next to the field", async () => {
    const r = responder();
    render(<ElicitationCard item={form} responder={r} />);
    await userEvent.type(screen.getByLabelText("Email (optional)"), "not-an-email");
    await userEvent.clear(screen.getByLabelText("People"));
    await userEvent.type(screen.getByLabelText("People"), "40");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(r.respond).not.toHaveBeenCalled();
    expect(screen.getByText("Your name is required.")).toBeInTheDocument();
    expect(screen.getByText("Email must be an email address.")).toBeInTheDocument();
    expect(screen.getByText("People must be at most 12.")).toBeInTheDocument();
    expect(screen.getByLabelText("Your name")).toHaveAttribute("aria-invalid", "true");
  });

  it("sends the checked values, typed as the schema says, and leaves empty optional fields out", async () => {
    const r = responder();
    render(<ElicitationCard item={form} responder={r} />);
    await userEvent.type(screen.getByLabelText("Your name"), "Sam Rivera");
    await userEvent.clear(screen.getByLabelText("People"));
    await userEvent.type(screen.getByLabelText("People"), "3");
    await userEvent.click(screen.getByRole("checkbox", { name: "coffee" }));
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(r.respond).toHaveBeenCalledWith({
      requestId: "el1",
      action: "accept",
      content: { name: "Sam Rivera", people: 3, window: true, room: "juniper", extras: ["coffee"] },
    });
  });

  it("declines or dismisses without sending anything", async () => {
    const r = responder();
    render(<ElicitationCard item={form} responder={r} />);
    await userEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(r.respond).toHaveBeenLastCalledWith({ requestId: "el1", action: "decline" });
    await userEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(r.respond).toHaveBeenLastCalledWith({ requestId: "el1", action: "cancel" });
  });

  it("keeps a field MCP doesn't define for forms as JSON rather than dropping it", async () => {
    const r = responder();
    const item: Elicitation = {
      ...form,
      requestedSchema: {
        type: "object",
        properties: { filters: { type: "object", title: "Filters" } },
        required: ["filters"],
      },
    };
    render(<ElicitationCard item={item} responder={r} />);
    const box = screen.getByLabelText("Filters");
    await userEvent.type(box, "{{ broken");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByText("Filters must be valid JSON.")).toBeInTheDocument();
    await userEvent.clear(box);
    await userEvent.type(box, '{{"floor": 2}');
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(r.respond).toHaveBeenCalledWith({
      requestId: "el1",
      action: "accept",
      content: { filters: { floor: 2 } },
    });
  });

  it("shows the form without buttons to someone who may not answer, and a sent form as a quiet line", () => {
    const { rerender } = render(
      <ElicitationCard item={form} responder={responder({ mayAnswer: () => false })} />,
    );
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
    expect(screen.getByText(/Waiting for the job.s owner to answer/)).toBeInTheDocument();
    rerender(
      <ElicitationCard
        item={{
          ...form,
          resolved: {
            action: "accept",
            content: { name: "Sam Rivera", people: 3, room: "maple", window: false },
            by: { type: "person", id: "usr_sam" },
          },
        }}
        responder={responder()}
      />,
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "bookings: A few details for the booking. Sent by you: Your name: Sam Rivera; People: 3; Room: Maple; Window seat: no",
      ),
    ).toBeInTheDocument();
  });

  it("shows a failed answer in words and keeps the form", async () => {
    const r = responder({
      respond: vi.fn(async () => Promise.reject(new Error("The harness isn't running."))),
    });
    render(<ElicitationCard item={form} responder={r} />);
    await userEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The harness isn't running.");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });
});

describe("an MCP link to open (elicitation, URL mode)", () => {
  it("shows the full address and its site before anything opens, and opens it only on the person's click", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const r = responder();
    render(<ElicitationCard item={link} responder={r} />);
    expect(screen.getByRole("heading", { name: "bookings asks you to open a page" })).toBeInTheDocument();
    expect(screen.getByText("https://pay.example.com/checkout/42?ref=job")).toBeInTheDocument();
    expect(screen.getByText("pay.example.com")).toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Open pay.example.com" }));
    expect(open).toHaveBeenCalledWith(
      "https://pay.example.com/checkout/42?ref=job",
      "_blank",
      "noopener,noreferrer",
    );
    expect(r.respond).toHaveBeenCalledWith({ requestId: "el2", action: "accept" });
  });

  it("won't open an address that isn't a plain web page, and still lets the person decline", async () => {
    const r = responder();
    render(<ElicitationCard item={{ ...link, url: "javascript:alert(1)" }} responder={r} />);
    expect(screen.queryByRole("button", { name: /^Open/ })).not.toBeInTheDocument();
    expect(screen.getByText(/TurnPanel won't open this address/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(r.respond).toHaveBeenCalledWith({ requestId: "el2", action: "decline" });
  });

  it("says when the person replied in the chat instead", () => {
    render(
      <ElicitationCard
        item={{
          ...link,
          resolved: { action: "cancel", by: { type: "person", id: "usr_sam" }, declined: true },
        }}
        responder={responder()}
      />,
    );
    expect(
      screen.getByText("bookings: Pay the deposit to hold the room. You replied in the chat instead."),
    ).toBeInTheDocument();
  });
});

describe("in the composer's place (the request panel, ticket #63)", () => {
  const host: RequestHost = {
    personId: "usr_sam",
    mayInstall: true,
    approveApp: vi.fn(async () => ({})),
    dismissApp: vi.fn(async () => ({})),
    consent: vi.fn(async () => ({})),
    appHref: "/spaces/spc_1/apps",
    automationHref: (id) => `/spaces/spc_1/automations/${id}`,
    mayCleanup: true,
    cleanup: vi.fn(async () => ({})),
    directorConfirm: vi.fn(async () => ({})),
  };

  function Panel({ items, r }: { items: Item[]; r: Responder }) {
    const { open, answered } = useAnswered(promptsOf(pendingForYou(items, r, host)));
    return (
      <RequestPanel
        prompts={open}
        items={items}
        responder={r}
        requestHost={host}
        harnessLabel="Claude Code"
        onAnswered={answered}
      />
    );
  }

  it.each([
    ["Allow for this job", { allow: true, rememberForJob: true }],
    ["Allow for this turn", { allow: true }],
  ] as const)("sends only the selected desktop scope for %s", async (button, content) => {
    const r = responder();
    const desktop: Elicitation = {
      ...form,
      server: "desktop",
      title: "Allow desktop control?",
      message: "Job access includes future turns.",
      requestedSchema: {
        type: "object",
        properties: { allow: { type: "boolean" }, rememberForJob: { type: "boolean" } },
        required: ["allow"],
      },
    };
    render(
      <MemoryRouter>
        <Panel items={[desktop]} r={r} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(r.respond).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: button }));
    expect(r.respond).toHaveBeenCalledExactlyOnceWith({ requestId: "el1", action: "accept", content });
  });

  it("grants turn-scoped desktop access only on an explicit click", async () => {
    const r = responder();
    const desktop: Elicitation = {
      ...form,
      server: "desktop",
      title: "Allow desktop control for this turn?",
      message: "Screenshots go to the current model provider.",
      requestedSchema: {
        type: "object",
        properties: { allow: { type: "boolean", title: "Share this desktop" } },
        required: ["allow"],
      },
    };
    render(
      <MemoryRouter>
        <Panel items={[desktop]} r={r} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getByText(desktop.message)).toBeInTheDocument();
    expect(r.respond).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Allow for this turn" }));
    expect(r.respond).toHaveBeenCalledExactlyOnceWith({
      requestId: "el1",
      action: "accept",
      content: { allow: true },
    });
  });

  it("declines a terminal permission without sending an affirmative answer", async () => {
    const r = responder();
    render(
      <ElicitationCard
        item={{
          ...form,
          server: "terminal",
          requestedSchema: {
            type: "object",
            properties: { allow: { type: "boolean", title: "Allow this terminal action" } },
            required: ["allow"],
          },
        }}
        responder={r}
      />,
    );
    expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(r.respond).toHaveBeenCalledExactlyOnceWith({ requestId: "el1", action: "decline" });
  });

  it.each([
    ["Yes", true],
    ["No", false],
  ] as const)("sends %s as a boolean for a single question", async (name, value) => {
    const r = responder();
    render(
      <ElicitationCard
        item={{
          ...form,
          requestedSchema: {
            type: "object",
            properties: {
              window: {
                type: "boolean",
                title: "Window seat?",
                description: "Seats are limited.",
                default: !value,
              },
            },
          },
        }}
        responder={r}
      />,
    );
    expect(screen.getByText("Seats are limited.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name }));
    expect(r.respond).toHaveBeenCalledExactlyOnceWith({
      requestId: "el1",
      action: "accept",
      content: { window: value },
    });
  });

  it("takes the composer's place like other requests, names the server, and answers from there", async () => {
    const r = responder();
    render(
      <MemoryRouter>
        <Panel items={[form, link]} r={r} />
      </MemoryRouter>,
    );
    const panel = screen.getByRole("region", { name: "bookings needs some details" });
    expect(within(panel).getByText(/Details requested: bookings/)).toBeInTheDocument();
    expect(within(panel).getByText("1 of 2")).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole("button", { name: "Not now" }));
    expect(r.respond).toHaveBeenCalledWith({ requestId: "el1", action: "cancel" });
    // Answered from here, it leaves at once and the next one takes its place.
    const next = await screen.findByRole("region", { name: "bookings asks you to open a page" });
    expect(within(next).getByText(/Page to open: bookings/)).toBeInTheDocument();
  });
});

describe("a terminal handed to the person", () => {
  const handoff: Elicitation = {
    type: "elicitation",
    key: "e:el3",
    elicitationId: "el3",
    server: "terminal",
    title: "Terminal needs you",
    message:
      "Enter the deploy key passphrase. Enter sensitive information only in the terminal, then press I'm done.",
    mode: "form",
    terminalSessionId: "term_7",
    requestedSchema: { type: "object", properties: {} },
  };
  const inSpace = (item: Elicitation, r: Responder) => (
    <MemoryRouter initialEntries={["/spaces/spc_1/jobs/job_1"]}>
      <Routes>
        <Route path="/spaces/:spaceId/jobs/:jobId" element={<ElicitationCard item={item} responder={r} />} />
        <Route path="/spaces/:spaceId/terminal" element={<p>Terminal page</p>} />
      </Routes>
    </MemoryRouter>
  );

  it("asks for nothing to tick: one I'm done button answers it", async () => {
    const r = responder();
    render(inSpace(handoff, r));
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "I'm done" }));
    expect(r.respond).toHaveBeenCalledWith({ requestId: "el3", action: "accept", content: {} });
  });

  it("still answers a request that carried the old finished checkbox", async () => {
    const r = responder();
    const older: Elicitation = {
      ...handoff,
      requestedSchema: {
        type: "object",
        properties: { finished: { type: "boolean", title: "I finished in the terminal" } },
        required: ["finished"],
      },
    };
    render(inSpace(older, r));
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "I'm done" }));
    expect(r.respond).toHaveBeenCalledWith({
      requestId: "el3",
      action: "accept",
      content: { finished: true },
    });
  });

  it("opens the terminal, or says the person can't do it", async () => {
    const r = responder();
    render(inSpace(handoff, r));
    await userEvent.click(screen.getByRole("button", { name: "Can't do it" }));
    expect(r.respond).toHaveBeenCalledWith({ requestId: "el3", action: "decline" });
    await userEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    expect(screen.getByText("Terminal page")).toBeInTheDocument();
  });
});
