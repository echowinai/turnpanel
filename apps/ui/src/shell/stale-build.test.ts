import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearToasts } from "../design/toast";
import { checkForNewBuild, entryOf, resetStaleBuildCheck } from "./stale-build";

const page = (entry: string) =>
  `<!doctype html><html><head><script type="module" crossorigin src="${entry}"></script></head><body></body></html>`;

function runEntry(src: string | null) {
  for (const s of document.querySelectorAll("script")) s.remove();
  if (!src) return;
  const s = document.createElement("script");
  s.type = "module";
  s.setAttribute("src", src);
  document.head.append(s);
}

function serve(html: string, contentType = "text/html; charset=utf-8") {
  const fetchMock = vi.fn(
    async () => new Response(html, { status: 200, headers: { "content-type": contentType } }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  resetStaleBuildCheck();
  clearToasts();
});
afterEach(() => {
  vi.unstubAllGlobals();
  runEntry(null);
});

describe("entryOf", () => {
  it("reads the hashed entry script from a built index.html", () => {
    expect(entryOf(page("/assets/index-AbC123.js"))).toBe("/assets/index-AbC123.js");
  });
  it("has nothing for a development page", () => {
    expect(entryOf(`<script type="module" src="/src/main.tsx"></script>`)).toBeNull();
  });
});

describe("checkForNewBuild", () => {
  it("offers a reload when the server serves another build", async () => {
    runEntry("/assets/index-old111.js");
    const fetchMock = serve(page("/assets/index-new222.js"));
    expect(await checkForNewBuild()).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith("/", expect.objectContaining({ cache: "no-store" }));
    // Offered once per page: later checks don't ask again.
    expect(await checkForNewBuild(true)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when the build is the same, and doesn't ask again within a minute", async () => {
    runEntry("/assets/index-same.js");
    const fetchMock = serve(page("/assets/index-same.js"));
    expect(await checkForNewBuild()).toBe(false);
    expect(await checkForNewBuild()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does nothing on a development page or when the answer isn't the app's page", async () => {
    runEntry("/src/main.tsx");
    const fetchMock = serve(page("/assets/index-new.js"));
    expect(await checkForNewBuild(true)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    runEntry("/assets/index-old.js");
    serve("TurnPanel is restarting", "text/plain");
    expect(await checkForNewBuild(true)).toBe(false);
  });
});
