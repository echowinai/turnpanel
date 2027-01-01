import { type DesktopInput, desktopClipboardReply, desktopInput } from "@turnpanel/api";
import { toast } from "./design/toast";

const notice = (title: string) => toast({ title, tone: "error" });

// Each subscription owns its pending gestures. A late response cannot update
// another tab, another space or a new controller's clipboard.
export function desktopClipboard(image: HTMLImageElement, send: (input: DesktopInput) => void) {
  let seq = 0;
  let active = false;
  let generation = 0;
  let pasteTimer: ReturnType<typeof setTimeout> | undefined;
  let plain = false;
  let pending:
    | {
        id: number;
        resolve: (text: string) => void;
        reject: () => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  const focused = () => active && document.activeElement === image && !document.hidden;
  function cancel() {
    generation++;
    clearTimeout(pasteTimer);
    plain = false;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject();
      pending = undefined;
    }
  }
  function paste(text: string) {
    if (!focused()) return;
    const input = desktopInput.safeParse({ action: "paste", text, id: ++seq, plain });
    plain = false;
    if (input.success) send(input.data);
    else notice("Paste plain text up to 128 KiB.");
  }
  async function readClipboard(current: number) {
    if (!focused() || current !== generation) return;
    try {
      const text = await navigator.clipboard.readText();
      if (current === generation) paste(text);
    } catch {
      if (current === generation) notice("Allow clipboard access or press Cmd or Ctrl+V on the desktop.");
    }
  }
  function onPaste(event: ClipboardEvent) {
    if (!focused()) return;
    clearTimeout(pasteTimer);
    generation++;
    event.preventDefault();
    paste(event.clipboardData?.getData("text/plain") ?? "");
  }
  document.addEventListener("paste", onPaste);
  image.addEventListener("blur", cancel);
  return {
    pasteFromDevice() {
      if (!active) return;
      image.focus();
      cancel();
      return readClipboard(generation);
    },
    control(value: boolean) {
      active = value;
      if (!value) cancel();
    },
    close() {
      active = false;
      cancel();
      document.removeEventListener("paste", onPaste);
      image.removeEventListener("blur", cancel);
    },
    key(
      event: Pick<
        KeyboardEvent,
        "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "preventDefault" | "repeat"
      >,
    ) {
      if (!focused() || event.altKey || !(event.ctrlKey || event.metaKey)) return false;
      const key = event.key.toLowerCase();
      if (key === "v") {
        // Prefer the native paste event. Some browsers omit it on an image.
        clearTimeout(pasteTimer);
        plain = event.shiftKey;
        const current = ++generation;
        pasteTimer = setTimeout(() => void readClipboard(current), 150);
        return true;
      }
      if (key !== "c" && key !== "x") return false;
      event.preventDefault();
      if (event.repeat) return true;
      cancel();
      const id = ++seq;
      const current = generation;
      const text = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          cancel();
          notice("Clipboard timed out. Update the desktop in Runtime and reconnect.");
        }, 5000);
        pending = { id, resolve, reject: () => reject(new Error("Copy cancelled")), timer };
      });
      // Start the write inside the user gesture, even when the remote app
      // takes a round trip to provide the selection (required by Safari).
      const write = async () => {
        try {
          if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
            const data = text.then((value) => new Blob([value], { type: "text/plain" }));
            void data.catch(() => {});
            await navigator.clipboard.write([new ClipboardItem({ "text/plain": data })]);
          } else {
            const value = await text;
            if (current === generation && focused()) await navigator.clipboard.writeText(value);
          }
        } catch {
          if (current === generation && focused()) notice("Allow clipboard access in this browser to copy.");
        }
      };
      void write();
      send({ action: key === "c" ? "copy" : "cut", id, terminalCopy: event.metaKey || event.shiftKey });
      return true;
    },
    receive(value: unknown) {
      const parsed = desktopClipboardReply.safeParse(value);
      if (!parsed.success || !focused()) return;
      const reply = parsed.data;
      if (reply.status === "pasted") return;
      if (pending?.id === reply.id) {
        if (reply.status === "copied" && reply.text) {
          clearTimeout(pending.timer);
          pending.resolve(reply.text);
          pending = undefined;
          return;
        }
        cancel();
      } else if (reply.status !== "failed") return;
      if (reply.status === "tooLarge") notice("Select up to 128 KiB of text to copy.");
      if (reply.status === "failed")
        notice("Clipboard unavailable. Run Prepare desktop in Runtime and reconnect.");
    },
  };
}
