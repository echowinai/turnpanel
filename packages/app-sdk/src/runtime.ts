import { type ComponentType, createElement, type ReactNode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { type ClientEnvironment, connect, type Turnpanel } from "./client.js";
import { setTurnpanel } from "./current.js";
import { catchLinks } from "./links.js";

/**
 * The entry the host build wraps around an app: connects to the host, applies the theme and mount to
 * `<html>`, reports the app's height for inline cards, and renders the app's default export.
 */
export async function start(
  App: ComponentType,
  env: ClientEnvironment = window as unknown as ClientEnvironment,
) {
  const root = document.getElementById("root");
  if (!root) throw new Error("The host page has no #root element.");
  let tp: Turnpanel;
  try {
    tp = await connect(env);
  } catch (error) {
    root.textContent = error instanceof Error ? error.message : String(error);
    return;
  }
  setTurnpanel(tp);
  const apply = () => {
    const html = document.documentElement;
    html.dataset.theme = tp.context.theme;
    html.dataset.mount = tp.context.mount;
  };
  apply();
  tp.onContext(apply);

  // Console output and uncaught errors go to the host too, so the building agent sees them in apps.test and apps.logs.
  for (const level of ["log", "info", "warn", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      tp.ui.log(level, args.map((a) => (typeof a === "string" ? a : safeJson(a))).join(" "));
    };
  }
  addEventListener("error", (e) => tp.ui.log("error", `${e.message} (${e.filename}:${e.lineno})`, "error"));
  addEventListener("unhandledrejection", (e) =>
    tp.ui.log("error", `Unhandled rejection: ${safeJson(e.reason)}`, "error"),
  );

  // External links open outside TurnPanel through the host (a new tab or the default browser), never in the app's frame.
  catchLinks(document, tp.link.open, (text) => tp.ui.log("warn", text));

  // The host shows its loading state until the app's first render is committed (apps.md §4, "Opening without a blank screen").
  createRoot(root).render(createElement(FirstRender, { onRendered: tp.ui.ready }, createElement(App)));

  if (tp.context.mount === "inline" && typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => tp.ui.resize(document.documentElement.scrollHeight)).observe(document.body);
  }
}

/** Calls `onRendered` once, after the first commit of its children. */
function FirstRender({ onRendered, children }: { onRendered(): void; children?: ReactNode }) {
  useEffect(() => onRendered(), [onRendered]);
  return children;
}

function safeJson(value: unknown): string {
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
