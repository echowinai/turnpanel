import type { ReactNode } from "react";
import type { SurfaceHost } from "../surfaces";

/** Markdown can contain both filesystem paths and links to pages in the app. */
export function pathFromLink(href: string): string | undefined {
  try {
    if (href.startsWith("file:///")) {
      const url = new URL(href);
      const path = decodeURIComponent(url.pathname);
      if (!path.startsWith("//")) return path.replace(/^\/(?=[A-Za-z]:\/)/, "");
    }
    const path = decodeURIComponent(href);
    return /^\/(?:work|space|mnt)(?:\/|$)/.test(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

export function ReferenceLink({
  path,
  host,
  children,
}: {
  path: string;
  host: Pick<SurfaceHost, "openPath" | "pathLink">;
  children: ReactNode;
}) {
  const href = host.pathLink?.(path);
  if (!href) return children;
  return (
    <a
      href={href}
      className="text-splash-ink hover:underline focus-visible:underline"
      onClick={(event) => {
        if (
          !host.openPath ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        host.openPath(path);
      }}
    >
      {children}
    </a>
  );
}
