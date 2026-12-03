import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";
import { forgetBrowserViews } from "./browser/warm-view";
import { forgetThreads } from "./jobs/thread-cache";

afterEach(() => cleanup());

// The threads opened lately are kept across views (jobs/thread-cache.ts); each test starts with none.
afterEach(() => forgetThreads());
afterEach(() => forgetBrowserViews());

// Whole-app tests boot the shell and its lazy pages; under a full parallel run that can pass the default 1s wait.
configure({ asyncUtilTimeout: 4000 });

// Radix's select and menus lean on pointer capture and scrolling, which jsdom doesn't implement.
if (typeof Element !== "undefined") {
  const proto = Element.prototype as unknown as Record<string, unknown>;
  proto.hasPointerCapture ??= () => false;
  proto.setPointerCapture ??= () => {};
  proto.releasePointerCapture ??= () => {};
  proto.scrollIntoView ??= () => {};
  proto.scrollTo ??= () => {};
}
if (typeof window !== "undefined" && !window.ResizeObserver) {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
