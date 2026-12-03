import { useEffect, useId, useState } from "react";

/** Mermaid syntax rendered on demand by Pele. Invalid or incomplete input stays readable as code. */
export function Diagram({ source, fallback }: { source: string; fallback: React.ReactNode }) {
  const id = `diagram-${useId().replace(/[^A-Za-z0-9]/g, "")}`;
  const [result, setResult] = useState<{ source: string; svg: string } | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const [{ renderAsync }, { default: DOMPurify }] = await Promise.all([
          import("pele/lazy"),
          import("dompurify"),
        ]);
        const out = await renderAsync(source, {
          idPrefix: id,
          links: false,
          images: false,
          limit: 100_000,
          maxEdges: 1_000,
        });
        const svg = DOMPurify.sanitize(out.svg, {
          USE_PROFILES: { svg: true, svgFilters: true },
          FORBID_TAGS: ["foreignObject", "a", "script"],
        });
        if (live) setResult({ source, svg });
      } catch {
        if (live) setResult(null);
      }
    })();
    return () => {
      live = false;
    };
  }, [source, id]);
  if (!result || result.source !== source) return <>{fallback}</>;
  return (
    <figure
      aria-label="Diagram"
      className="diagram my-2 flex justify-center overflow-x-auto rounded-lg bg-well p-4 [&_svg]:h-auto [&_svg]:max-w-full"
      dangerouslySetInnerHTML={{ __html: result.svg }}
    />
  );
}
