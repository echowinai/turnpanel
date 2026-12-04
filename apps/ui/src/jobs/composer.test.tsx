import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushComposerDrafts, resetComposerDraftsForTests } from "../composer/drafts";
import { resetSuggestionsForTests } from "../composer/suggestions";
import { renderPage } from "../testing/harness";
import { Composer, sendMode } from "./Composer";

const base = { steering: true, compaction: true, modelSwitch: true, images: true, nativeSkills: true };

const tools = {
  "voice.settings.get": () => ({ settings: {}, effective: {} }),
  "skills.find": () => ({
    items: [
      {
        name: "write-release-notes",
        description: "Draft notes from merged changes",
        path: "x",
        thirdParty: false,
      },
      { name: "brand-voice", description: "Our tone of voice", path: "y", thirdParty: false },
    ],
  }),
};

function show(
  overrides: Partial<Parameters<typeof Composer>[0]> = {},
  extra: Record<string, () => unknown> = {},
) {
  const onSend = vi.fn(async (_m: { text: string; attachments: unknown[] }) => ({
    delivered: "turn" as const,
  }));
  const onStop = vi.fn(async () => ({}));
  const view = renderPage(
    <Composer
      spaceId="spc_marketing"
      harnessLabel="pi"
      capabilities={base}
      turnActive={false}
      archived={false}
      canAct
      onSend={onSend}
      onStop={onStop}
      {...overrides}
    />,
    { tools: { ...tools, ...extra } },
  );
  return { onSend, onStop, ...view };
}

const field = () => screen.getByLabelText("Message pi");

/** Pastes an image into the field, as a screenshot from the clipboard. */
function paste(file: File) {
  fireEvent.paste(field(), {
    clipboardData: {
      getData: () => "",
      items: [{ kind: "file", type: file.type, getAsFile: () => file }],
      files: [file],
    },
  });
}

/** What each files.write call was asked. */
const writes = (write: ReturnType<typeof vi.fn>) =>
  write.mock.calls.map((c) => (c as unknown[])[0] as { path: string; delete?: boolean });

beforeEach(() => {
  window.localStorage.clear();
  resetComposerDraftsForTests();
});

describe("the composer", () => {
  it("takes focus when its page opens, but leaves a field that already has it", async () => {
    show();
    await waitFor(() => expect(field()).toHaveFocus());
    cleanup();
    const other = document.createElement("input");
    document.body.append(other);
    other.focus();
    show();
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(other).toHaveFocus();
    other.remove();
  });

  it("sends between turns, steers while working where the harness can, and queues where it can't", () => {
    expect(sendMode({ steering: true }, false).kind).toBe("send");
    expect(sendMode({ steering: true }, true).kind).toBe("steer");
    expect(sendMode({ steering: false }, true)).toMatchObject({ kind: "queue", label: "Queue" });
  });

  it("labels the button Steer for a steering harness mid-turn, and sends the text", async () => {
    const { onSend } = show({ turnActive: true });
    await userEvent.type(field(), "Use the blue one");
    await userEvent.click(screen.getByRole("button", { name: "Steer" }));
    expect(onSend).toHaveBeenCalledWith({ text: "Use the blue one", attachments: [] });
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
  });

  it("says a message would wait for a harness that can't be steered, only once one is typed", async () => {
    show({ turnActive: true, capabilities: { ...base, steering: false } });
    expect(screen.getByRole("button", { name: "Queue" })).toBeDisabled();
    expect(screen.getByPlaceholderText("Queue the next message…")).toBeInTheDocument();
    // An empty field claims nothing is queued.
    expect(screen.queryByText(/sent when this turn ends/)).not.toBeInTheDocument();
    await userEvent.type(field(), "Then the tests");
    expect(screen.getByText(/sent when this turn ends/)).toBeInTheDocument();
  });

  it("has no Stop between turns, and the send button reads Send", () => {
    show();
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
  });

  it("stops the turn from the dock", async () => {
    const { onStop } = show({
      turnActive: true,
      harnessLabel: "pi",
      run: { startedAt: Date.now() - 83_000, model: "claude-sonnet-4" },
    });
    expect(screen.getByText("claude-sonnet-4")).toBeInTheDocument();
    expect(screen.getByLabelText(/Run elapsed time 1:2\d/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStop).toHaveBeenCalled();
  });

  it("hides the composer for an archived job and for someone who can only read", () => {
    show({ archived: true });
    expect(screen.getByText(/archived/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Message pi")).not.toBeInTheDocument();
  });

  it("sends on Enter, and Shift+Enter makes a new line instead", async () => {
    const { onSend } = show();
    await userEvent.type(field(), "one{Shift>}{Enter}{/Shift}two");
    expect(onSend).not.toHaveBeenCalled();
    expect((field() as HTMLTextAreaElement).value).toBe("one\ntwo");
    await userEvent.type(field(), "{Enter}");
    await waitFor(() => expect(onSend).toHaveBeenCalledWith({ text: "one\ntwo", attachments: [] }));
    expect((field() as HTMLTextAreaElement).value).toBe("");
  });

  it("keeps a large paste as a chip and sends it whole with the message", async () => {
    const { onSend } = show();
    const big = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    await userEvent.type(field(), "Look at this:");
    fireEvent.paste(field(), { clipboardData: { getData: () => big, items: [], files: [] } });
    expect(await screen.findByRole("group", { name: /Pasted text 1/ })).toBeInTheDocument();
    expect((field() as HTMLTextAreaElement).value).toBe("Look at this:");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(onSend.mock.calls[0]?.[0].text).toBe(`Look at this:\n\n[Pasted text]\n${big}`);
    expect(screen.queryByRole("group", { name: /Pasted text/ })).not.toBeInTheDocument();
  });

  it("leaves a short paste in the field", () => {
    show();
    fireEvent.paste(field(), { clipboardData: { getData: () => "short", items: [], files: [] } });
    expect(screen.queryByRole("group", { name: /Pasted text/ })).not.toBeInTheDocument();
  });

  it("uploads a pasted image as soon as it is attached, so Send doesn't upload it again", async () => {
    const write = vi.fn(() => ({}));
    const { onSend } = show({}, { "files.write": write });
    paste(new File(["x"], "shot.png", { type: "image/png" }));
    expect(await screen.findAllByRole("button", { name: "Remove shot.png" })).not.toHaveLength(0);
    // Up before anything is sent.
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByRole("progressbar", { name: "Uploading" })).not.toBeInTheDocument(),
    );
    expect(onSend).not.toHaveBeenCalled();
    // Files alone are something to send.
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(write).toHaveBeenCalledTimes(1);
    const sent = onSend.mock.calls[0]?.[0];
    expect(sent?.text).toBe("Attached: shot.png");
    expect(sent?.attachments).toEqual([expect.objectContaining({ path: writes(write)[0]?.path })]);
  });

  it("previews an attached file and closes back to the same draft, focus in the field", async () => {
    const write = vi.fn(() => ({}));
    const { onSend } = show({}, { "files.write": write });
    paste(new File(["x"], "shot.png", { type: "image/png" }));
    await userEvent.type(field(), "Use this one");
    await userEvent.click(await screen.findByRole("button", { name: "Preview shot.png" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Preview shot.png" })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(field()).toHaveFocus());
    expect((field() as HTMLTextAreaElement).value).toBe("Use this one");
    expect(screen.getAllByRole("button", { name: "Remove shot.png" })).not.toHaveLength(0);
    expect(writes(write).some((w) => w.delete)).toBe(false);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("keeps attached files, and their uploads, when it goes away and comes back", async () => {
    let finish: () => void = () => {};
    const write = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({});
        }),
    );
    const onSend = vi.fn(async (_m: { text: string; attachments: unknown[] }) => ({
      delivered: "queued" as const,
    }));
    // A request takes the composer's place mid-turn, then goes once it is answered.
    function Page() {
      const [away, setAway] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setAway((a) => !a)}>
            Toggle
          </button>
          {away ? null : (
            <Composer
              spaceId="spc_marketing"
              harnessLabel="pi"
              capabilities={{ ...base, steering: false }}
              turnActive
              archived={false}
              canAct
              draftKey="job:job_1"
              preserveAttachments
              echoes
              onSend={onSend}
              onStop={async () => ({})}
            />
          )}
        </>
      );
    }
    renderPage(<Page />, { tools: { ...tools, "files.write": write } });
    paste(new File(["x"], "shot.png", { type: "image/png" }));
    expect(await screen.findByRole("progressbar", { name: "Uploading" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Toggle" }));
    expect(screen.queryByLabelText("Message pi")).not.toBeInTheDocument();
    // The upload finishes while the composer is away.
    await act(async () => finish());
    await userEvent.click(screen.getByRole("button", { name: "Toggle" }));
    expect(screen.getAllByRole("button", { name: "Remove shot.png" })).not.toHaveLength(0);
    await waitFor(() =>
      expect(screen.queryByRole("progressbar", { name: "Uploading" })).not.toBeInTheDocument(),
    );
    // Queued during the turn, the message carries the file, uploaded only the once.
    await userEvent.type(field(), "And this one");
    await userEvent.click(screen.getByRole("button", { name: "Queue" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(write).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0].attachments).toEqual([
      expect.objectContaining({ path: writes(write)[0]?.path }),
    ]);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Remove shot.png" })).not.toBeInTheDocument(),
    );
  });

  it("takes a file picked while it was away, once it comes back", async () => {
    const write = vi.fn(() => ({}));
    const picked: HTMLInputElement[] = [];
    const create = document.createElement.bind(document);
    const spy = vi
      .spyOn(document, "createElement")
      .mockImplementation((tag: string, options?: ElementCreationOptions) => {
        const el = create(tag, options);
        if (tag === "input") {
          picked.push(el as HTMLInputElement);
          vi.spyOn(el, "click").mockImplementation(() => {});
        }
        return el;
      });
    function Page() {
      const [away, setAway] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setAway((a) => !a)}>
            Toggle
          </button>
          {away ? null : (
            <Composer
              spaceId="spc_marketing"
              harnessLabel="pi"
              capabilities={base}
              turnActive
              archived={false}
              canAct
              draftKey="job:job_1"
              preserveAttachments
              onSend={async () => ({ delivered: "steer" as const })}
              onStop={async () => ({})}
            />
          )}
        </>
      );
    }
    try {
      renderPage(<Page />, { tools: { ...tools, "files.write": write } });
      await userEvent.click(screen.getAllByRole("button", { name: /Attach/ })[0] as HTMLElement);
      const input = picked.at(-1) as HTMLInputElement;
      // The composer goes while the file dialog is open; the file is chosen after.
      await userEvent.click(screen.getByRole("button", { name: "Toggle" }));
      const file = new File(["x"], "notes.txt", { type: "text/plain" });
      Object.defineProperty(input, "files", { value: [file] });
      act(() => input.onchange?.(new Event("change")));
      await userEvent.click(screen.getByRole("button", { name: "Toggle" }));
      expect(screen.getAllByRole("button", { name: "Remove notes.txt" })).not.toHaveLength(0);
      await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    } finally {
      spy.mockRestore();
    }
  });

  it("waits on Send for a file still uploading, then sends it", async () => {
    let finish: () => void = () => {};
    const write = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({});
        }),
    );
    const { onSend } = show({}, { "files.write": write });
    paste(new File(["x"], "shot.png", { type: "image/png" }));
    expect(await screen.findByRole("progressbar", { name: "Uploading" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => finish());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(write).toHaveBeenCalledTimes(1);
  });

  /** A files.write that holds until `finish` (or `fail`) is called. */
  const heldWrite = () => {
    const held = { finish: () => {}, fail: () => {} };
    const write = vi.fn(
      () =>
        new Promise((resolve, reject) => {
          held.finish = () => resolve({});
          held.fail = () => reject(new Error("The space is full."));
        }),
    );
    return { write, held };
  };

  it("keeps an Enter pressed while a file uploads, and sends the field with it once the file is up", async () => {
    const { write, held } = heldWrite();
    const { onSend } = show({}, { "files.write": write });
    paste(new File(["x"], "shot.png", { type: "image/png" }));
    expect(await screen.findByRole("progressbar", { name: "Uploading" })).toBeInTheDocument();
    await userEvent.type(field(), "Look at{Enter}");
    // Kept, not sent: Send rests until the file is up.
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(onSend).not.toHaveBeenCalled();
    // The field stays the person's while it waits: what is typed now goes too.
    await userEvent.type(field(), " this");
    await act(async () => held.finish());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]?.[0]).toEqual({
      text: "Look at this",
      attachments: [expect.objectContaining({ path: writes(write)[0]?.path })],
    });
  });

  it("forgets a kept Enter on Escape, and doesn't send when the file fails", async () => {
    const { write, held } = heldWrite();
    const { onSend } = show({}, { "files.write": write });
    paste(new File(["x"], "shot.png", { type: "image/png" }));
    await userEvent.type(field(), "One{Enter}");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    await act(async () => held.finish());
    await waitFor(() =>
      expect(screen.queryByRole("progressbar", { name: "Uploading" })).not.toBeInTheDocument(),
    );
    expect(onSend).not.toHaveBeenCalled();
    cleanup();

    const second = heldWrite();
    const view = show({}, { "files.write": second.write });
    paste(new File(["x"], "shot.png", { type: "image/png" }));
    await userEvent.type(field(), "Two{Enter}");
    await act(async () => second.held.fail());
    expect(await screen.findAllByText(/Not sent: a file didn.t upload/)).not.toHaveLength(0);
    expect(view.onSend).not.toHaveBeenCalled();
    expect((field() as HTMLTextAreaElement).value).toBe("Two");
  });

  it("deletes an uploaded file from the space when its chip is removed", async () => {
    const write = vi.fn(() => ({}));
    const { onSend } = show({}, { "files.write": write });
    paste(new File(["x"], "shot.png", { type: "image/png" }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    const [uploadedTo] = writes(write);
    await userEvent.click(screen.getAllByRole("button", { name: "Remove shot.png" })[0] as HTMLElement);
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    expect(writes(write)[1]).toEqual(expect.objectContaining({ path: uploadedTo?.path, delete: true }));
    expect(screen.queryAllByRole("button", { name: "Remove shot.png" })).toHaveLength(0);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("puts two pasted screenshots of the same name in places of their own", async () => {
    const write = vi.fn(() => ({}));
    show({}, { "files.write": write });
    paste(new File(["a"], "shot.png", { type: "image/png" }));
    paste(new File(["b"], "shot.png", { type: "image/png" }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    const [a, b] = writes(write);
    expect(a?.path).toMatch(/^\/space\/\.jobs\/uploads\/[^/]+\/shot\.png$/);
    expect(a?.path).not.toBe(b?.path);
  });

  it("says beside a file that failed to upload before anything is sent, and Retry uploads it again", async () => {
    let calls = 0;
    const write = vi.fn(() => {
      calls += 1;
      return calls === 1 ? new Error("The space is full.") : {};
    });
    const { onSend } = show({}, { "files.write": write });
    paste(new File(["x"], "shot.png", { type: "image/png" }));
    // The chip says it failed, with the reason, before Send is ever pressed.
    expect(await screen.findAllByTitle("The space is full.")).not.toHaveLength(0);
    await userEvent.click(screen.getAllByRole("button", { name: "Retry attachment" })[0] as HTMLElement);
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryAllByTitle("The space is full.")).toHaveLength(0));
    // A retry never sends by itself.
    expect(onSend).not.toHaveBeenCalled();
  });

  it("on the job page, takes a sent screenshot out of the field with the text, and brings both back if it fails", async () => {
    const png = new File(["x"], "shot.png", { type: "image/png" });
    let settle: (ok: boolean) => void = () => {};
    const onSend = vi.fn(
      () =>
        new Promise<{ delivered: "turn" }>((resolve, reject) => {
          settle = (ok) => (ok ? resolve({ delivered: "turn" }) : reject(new Error("Couldn't reach pi.")));
        }),
    );
    show({ echoes: true, onSend }, { "files.write": () => ({}) });
    fireEvent.paste(field(), {
      clipboardData: {
        getData: () => "",
        items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
        files: [png],
      },
    });
    await userEvent.type(field(), "What's wrong here?");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    // While it is on its way, the field is empty: no text and no screenshot.
    expect(field()).toHaveValue("");
    expect(screen.queryAllByRole("button", { name: "Remove shot.png" })).toHaveLength(0);
    await act(async () => settle(false));
    expect(await screen.findAllByText("Couldn't reach pi.")).not.toHaveLength(0);
    expect(field()).toHaveValue("What's wrong here?");
    expect(screen.queryAllByRole("button", { name: "Remove shot.png" })).not.toHaveLength(0);
    // Sent again and delivered, it's gone for good.
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    await act(async () => settle(true));
    expect(field()).toHaveValue("");
    expect(screen.queryAllByRole("button", { name: "Remove shot.png" })).toHaveLength(0);
  });

  it("takes files dropped on the page, and lets one be removed", async () => {
    show();
    const file = new File(["x"], "brief.pdf", { type: "application/pdf" });
    const dataTransfer = { types: ["Files"], files: [file] };
    act(() => {
      fireEvent.dragEnter(window, { dataTransfer });
    });
    expect(await screen.findByText("Drop documents here")).toBeInTheDocument();
    act(() => {
      fireEvent.drop(window, { dataTransfer });
    });
    expect(await screen.findAllByRole("button", { name: "Remove brief.pdf" })).not.toHaveLength(0);
    await userEvent.click(screen.getAllByRole("button", { name: "Remove brief.pdf" })[0] as HTMLElement);
    expect(screen.queryAllByRole("button", { name: "Remove brief.pdf" })).toHaveLength(0);
  });

  it("refuses images for a harness that can't read them, and says so", async () => {
    const { onSend } = show({ capabilities: { ...base, images: false } });
    const png = new File(["x"], "shot.png", { type: "image/png" });
    fireEvent.paste(field(), {
      clipboardData: {
        getData: () => "",
        items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
        files: [png],
      },
    });
    await userEvent.type(field(), "hi{Enter}");
    expect(await screen.findAllByText(/can't read images/)).not.toHaveLength(0);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("opens the skills menu on / and completes with Tab", async () => {
    show();
    await userEvent.type(field(), "/");
    expect(await screen.findByRole("option", { name: /brand-voice/ })).toBeInTheDocument();
    await userEvent.keyboard("{ArrowDown}{Tab}");
    expect((field() as HTMLTextAreaElement).value).toBe("/write-release-notes ");
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
  });

  it("closes the skills menu on Escape without sending", async () => {
    const { onSend } = show();
    await userEvent.type(field(), "/br");
    await screen.findByRole("option", { name: /brand-voice/ });
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("offers no skills menu where the harness doesn't run skills by name", async () => {
    show({ capabilities: { ...base, nativeSkills: false } });
    await userEvent.type(field(), "/");
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
  });

  it("remembers unfinished text per job, and sending clears it", async () => {
    show({ draftKey: "job:one" });
    await userEvent.type(field(), "half a thought");
    cleanup();
    show({ draftKey: "job:one" });
    expect((field() as HTMLTextAreaElement).value).toBe("half a thought");
    await userEvent.type(field(), "{Enter}");
    await waitFor(() => expect((field() as HTMLTextAreaElement).value).toBe(""));
    flushComposerDrafts();
    expect(window.localStorage.getItem("turnpanel.drafts.composer")).toBeNull();
  });

  it("shows what failed to send and keeps the text", async () => {
    const { onSend } = show();
    onSend.mockRejectedValueOnce(new Error("The server is down."));
    await userEvent.type(field(), "retry me{Enter}");
    expect(await screen.findAllByText("The server is down.")).not.toHaveLength(0);
    expect((field() as HTMLTextAreaElement).value).toBe("retry me");
  });

  it("turns the send circle into the voice control when there is nothing to send", async () => {
    const start = vi.fn();
    show({ voice: { start, active: false, blocked: null, label: "Talk to this job" } });
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Talk to this job" }));
    expect(start).toHaveBeenCalled();
    await userEvent.type(field(), "hello");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("reads Start job on the new job page and says why it can't send yet", () => {
    show({ sendLabel: "Start job", disabledReason: "Sign in to claude first." });
    expect(screen.getByRole("button", { name: "Start job" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Start job" })).toHaveAttribute(
      "title",
      "Sign in to claude first.",
    );
  });

  it("won't send on Enter either while it says why it can't", async () => {
    const { onSend } = show({ sendLabel: "Start job", disabledReason: "Sign in to claude first." });
    await userEvent.type(field(), "hello{Enter}");
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("suggested replies", () => {
  const offer = { key: "trn_1:9", items: ["Now add tests for it", "Explain the change"] };
  const value = () => (field() as HTMLTextAreaElement).value;

  beforeEach(() => resetSuggestionsForTests());

  /** The composer with suggestions the test changes later, as the job's events would. */
  function showLive(overrides: Partial<Parameters<typeof Composer>[0]>) {
    let change: (next: typeof offer | null) => void = () => {};
    function Live() {
      const [suggestions, setSuggestions] = useState<typeof offer | null>(offer);
      change = setSuggestions;
      return (
        <Composer
          spaceId="spc_marketing"
          harnessLabel="pi"
          capabilities={base}
          turnActive={false}
          archived={false}
          canAct
          onSend={async () => ({ delivered: "turn" as const })}
          onStop={async () => ({})}
          {...overrides}
          suggestions={suggestions}
        />
      );
    }
    renderPage(<Live />, { tools });
    return { change: (next: typeof offer | null) => act(() => change(next)) };
  }

  it("are typed into an empty composer, selected, and sent only with Send", async () => {
    const { onSend } = show({ draftKey: "job:one", suggestions: offer });
    await waitFor(() => expect(value()).toBe("Now add tests for it"));
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText("Suggestion filled in")).toHaveAttribute("aria-live", "polite");
    await waitFor(() => expect(field()).toHaveFocus());
    const el = field() as HTMLTextAreaElement;
    await waitFor(() => expect([el.selectionStart, el.selectionEnd]).toEqual([0, el.value.length]));
    // Only the first is used: nothing shows above the field, and the others are nowhere.
    expect(screen.queryByRole("group", { name: "Suggested replies" })).not.toBeInTheDocument();
    expect(screen.queryByText("Explain the change")).not.toBeInTheDocument();
    // Not a draft: nothing is kept for the job while it is untouched.
    flushComposerDrafts();
    expect(window.localStorage.getItem("turnpanel.drafts.composer")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith({ text: "Now add tests for it", attachments: [] });
  });

  it("are replaced by what the person types", async () => {
    show({ draftKey: "job:one", suggestions: offer });
    await waitFor(() => expect(value()).toBe("Now add tests for it"));
    const el = field() as HTMLTextAreaElement;
    await waitFor(() => expect([el.selectionStart, el.selectionEnd]).toEqual([0, 20]));
    await userEvent.keyboard("Ship it");
    expect(value()).toBe("Ship it");
    expect(screen.queryByRole("button", { name: "Clear suggestion" })).not.toBeInTheDocument();
  });

  it("are sent with Enter", async () => {
    const { onSend } = show({ draftKey: "job:one", suggestions: offer });
    await waitFor(() => expect(value()).toBe("Now add tests for it"));
    const el = field() as HTMLTextAreaElement;
    await waitFor(() => expect([el.selectionStart, el.selectionEnd]).toEqual([0, 20]));
    await userEvent.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "Now add tests for it", attachments: [] });
  });

  it("clear with Backspace or Delete, and don't come back", async () => {
    show({ draftKey: "job:one", suggestions: offer });
    await waitFor(() => expect(value()).toBe("Now add tests for it"));
    const el = field() as HTMLTextAreaElement;
    await waitFor(() => expect([el.selectionStart, el.selectionEnd]).toEqual([0, 20]));
    await userEvent.keyboard("{Backspace}");
    expect(value()).toBe("");
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(value()).toBe("");

    cleanup();
    show({ draftKey: "job:two", suggestions: offer });
    await waitFor(() => expect(value()).toBe("Now add tests for it"));
    const next = field() as HTMLTextAreaElement;
    await waitFor(() => expect([next.selectionStart, next.selectionEnd]).toEqual([0, 20]));
    await userEvent.keyboard("{Delete}");
    expect(value()).toBe("");
  });

  it("are selected when the field gets focus, if it didn't have it", async () => {
    show({ suggestions: offer });
    await waitFor(() => expect(value()).toBe("Now add tests for it"));
    const el = field() as HTMLTextAreaElement;
    el.blur();
    expect(el).not.toHaveFocus();
    await userEvent.click(el);
    await waitFor(() => expect([el.selectionStart, el.selectionEnd]).toEqual([0, 20]));
    await userEvent.keyboard("Ship it");
    expect(value()).toBe("Ship it");
  });

  it("clear with Escape or the clear button, and don't come back", async () => {
    show({ draftKey: "job:one", suggestions: offer });
    await waitFor(() => expect(value()).toBe("Now add tests for it"));
    await userEvent.click(screen.getByRole("button", { name: "Clear suggestion" }));
    expect(value()).toBe("");
    expect(screen.queryByRole("group", { name: "Suggested replies" })).not.toBeInTheDocument();
    cleanup();
    show({ draftKey: "job:one", suggestions: offer });
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(value()).toBe("");

    cleanup();
    show({ draftKey: "job:two", suggestions: offer });
    await waitFor(() => expect(value()).toBe("Now add tests for it"));
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(value()).toBe("");
  });

  it("never overwrite a draft, typed or saved", async () => {
    show({ draftKey: "job:one" });
    await userEvent.type(field(), "half a thought");
    cleanup();
    show({ draftKey: "job:one", suggestions: offer });
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(value()).toBe("half a thought");
    expect(screen.queryByRole("group", { name: "Suggested replies" })).not.toBeInTheDocument();
  });

  it("leave when they go stale, unless the person edited them", async () => {
    const live = showLive({ draftKey: "job:one" });
    await waitFor(() => expect(value()).toBe("Now add tests for it"));
    live.change(null);
    await waitFor(() => expect(value()).toBe(""));

    cleanup();
    const next = showLive({ draftKey: "job:two" });
    await waitFor(() => expect(value()).toBe("Now add tests for it"));
    const input = field() as HTMLTextAreaElement;
    await waitFor(() => expect([input.selectionStart, input.selectionEnd]).toEqual([0, 20]));
    await userEvent.keyboard("{End}, then lint");
    next.change(null);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(value()).toBe("Now add tests for it, then lint");
  });

  it("don't show at all when the person turned filling in off", async () => {
    show({ draftKey: "job:one", suggestions: offer, prefillSuggestions: false });
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(value()).toBe("");
    expect(field()).not.toHaveAttribute("placeholder", "Now add tests for it");
    expect(screen.queryByRole("group", { name: "Suggested replies" })).not.toBeInTheDocument();
    expect(screen.queryByText("Explain the change")).not.toBeInTheDocument();
  });

  it("don't raise a phone's keyboard by themselves", async () => {
    const matchMedia = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: q === "(pointer: coarse)",
      media: q,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    try {
      show({ draftKey: "job:one", suggestions: offer });
      await waitFor(() => expect(value()).toBe("Now add tests for it"));
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      expect(field()).not.toHaveFocus();
    } finally {
      window.matchMedia = matchMedia;
    }
  });
});

describe("slash commands", () => {
  const harnessCommands = [
    { name: "compact", source: "harness" as const, description: "Clear history but keep a summary" },
    {
      name: "review",
      source: "harness" as const,
      description: "Review a pull request",
      argumentHint: "[pr]",
    },
    { name: "fix-issue", source: "project" as const, description: "Fix an issue", argumentHint: "<issue>" },
  ];
  function withCommands(extra: Partial<Parameters<typeof Composer>[0]> = {}) {
    const ran = vi.fn();
    const turnpanelCommands = () => [
      {
        key: "turnpanel:compact",
        name: "compact",
        source: "turnpanel" as const,
        description: "Compact",
        run: () => ran("compact"),
      },
      {
        key: "turnpanel:model",
        name: "model",
        source: "turnpanel" as const,
        description: "Change the model",
        argumentHint: "<model>",
        suggestions: [
          { value: "opus", label: "Opus 5.5" },
          { value: "sonnet", label: "Sonnet 5.5" },
        ],
        run: (args: string) => ran("model", args),
      },
    ];
    const view = show({
      harnessLabel: "Claude Code",
      capabilities: { ...base, nativeSkills: false },
      harnessCommands,
      commandsKnown: true,
      turnpanelCommands,
      ...extra,
    });
    return { ...view, ran };
  }
  const box = () => screen.getByLabelText("Message Claude Code") as HTMLTextAreaElement;

  it("lists the harness's commands and TurnPanel's, each with where it comes from", async () => {
    withCommands();
    await userEvent.type(box(), "/");
    const list = await screen.findByRole("listbox", { name: "Commands" });
    expect(within(list).getByRole("group", { name: "Claude Code" })).toBeInTheDocument();
    expect(within(list).getByRole("group", { name: "Project" })).toBeInTheDocument();
    expect(within(list).getByRole("group", { name: "TurnPanel" })).toBeInTheDocument();
    const review = within(list).getByRole("option", { name: /\/review/ });
    expect(review).toHaveTextContent("[pr]");
    expect(review).toHaveTextContent("Review a pull request");
    expect(box()).toHaveAttribute("role", "combobox");
    expect(box()).toHaveAttribute("aria-controls", list.id);
    expect(box().getAttribute("aria-activedescendant")).toBeTruthy();
  });

  it("filters as you type, fuzzily, and only at the start of the message", async () => {
    withCommands();
    await userEvent.type(box(), "/fxi");
    expect(await screen.findByRole("option", { name: /\/fix-issue/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /\/review/ })).not.toBeInTheDocument();
    await userEvent.clear(box());
    await userEvent.type(box(), "look at /review");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("runs a TurnPanel command here instead of sending it, preferring it where the harness has the same name", async () => {
    const { onSend, ran } = withCommands();
    await userEvent.type(box(), "/compact{Enter}");
    await waitFor(() => expect(ran).toHaveBeenCalledWith("compact"));
    expect(onSend).not.toHaveBeenCalled();
    expect(box().value).toBe("");
  });

  it("sends the harness's own command as the message when it is picked from the list", async () => {
    const { onSend, ran } = withCommands();
    await userEvent.type(box(), "/compact");
    await userEvent.click(await screen.findByRole("option", { name: /\/compact.*Claude Code/ }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith({ text: "/compact", attachments: [] }));
    expect(ran).not.toHaveBeenCalled();
  });

  it("completes the name with Tab and waits for a required argument, then sends it", async () => {
    const { onSend } = withCommands();
    await userEvent.type(box(), "/fix-is{Tab}");
    expect(box().value).toBe("/fix-issue ");
    expect(screen.getByText("<issue>")).toBeInTheDocument();
    await userEvent.type(box(), "42{Enter}");
    await waitFor(() => expect(onSend).toHaveBeenCalledWith({ text: "/fix-issue 42", attachments: [] }));
  });

  it("offers known values for an argument, and runs the command with the one picked", async () => {
    const { ran } = withCommands();
    await userEvent.type(box(), "/model{Enter}");
    expect(box().value).toBe("/model ");
    const values = await screen.findByRole("listbox", { name: "Values for /model" });
    expect(within(values).getAllByRole("option")).toHaveLength(2);
    await userEvent.type(box(), "son{Enter}");
    await waitFor(() => expect(ran).toHaveBeenCalledWith("model", "sonnet"));
  });

  it("asks once before sending an unknown /word as text", async () => {
    const { onSend } = withCommands();
    await userEvent.type(box(), "/tmp is full{Enter}");
    expect(await screen.findByText(/isn't a command here/)).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
    await userEvent.type(box(), "{Enter}");
    await waitFor(() => expect(onSend).toHaveBeenCalledWith({ text: "/tmp is full", attachments: [] }));
  });

  it("just sends an unknown /word when the harness hasn't said what it has", async () => {
    const { onSend } = withCommands({ commandsKnown: false });
    await userEvent.type(box(), "/tmp is full{Enter}");
    await waitFor(() => expect(onSend).toHaveBeenCalledWith({ text: "/tmp is full", attachments: [] }));
  });

  it("closes on Escape and moves with the arrows", async () => {
    const { onSend } = withCommands();
    await userEvent.type(box(), "/");
    await screen.findByRole("listbox");
    const first = box().getAttribute("aria-activedescendant");
    await userEvent.keyboard("{ArrowDown}");
    expect(box().getAttribute("aria-activedescendant")).not.toBe(first);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  });
});
