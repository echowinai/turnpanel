import { toast } from "./toast";

/**
 * Writes `text` to the clipboard. `navigator.clipboard` exists only on secure origins (https or
 * localhost), so a phone opening the server by its LAN address over http falls back to a hidden
 * textarea and `execCommand("copy")`. So does a browser that has it but refuses the write (an embedded
 * window without clipboard permission, or a page that lost focus).
 */
export async function writeClipboard(text: string): Promise<void> {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Falls through to the textarea.
    }
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  try {
    area.select();
    if (!document.execCommand("copy")) throw new Error("The browser didn't allow copying.");
  } finally {
    area.remove();
  }
}

/** Copies `text` and says so, or says why not. Used by the context menus' "Copy ..." rows. */
export async function copyText(text: string, what: string): Promise<void> {
  try {
    await writeClipboard(text);
    toast({ title: `${what} copied`, tone: "success" });
  } catch {
    toast({
      title: `Couldn't copy ${what.toLowerCase()}`,
      body: "Your browser blocked clipboard access.",
      tone: "error",
    });
  }
}
