import { useState } from "react";

/**
 * The organization's logo as a small rounded square (screens.md section 7). Drawn only through an `<img>`, and
 * nothing at all when there is no logo or it fails to load, so the page keeps the look it had before there was one.
 */
export function OrgLogo({
  url,
  size = 14,
  className = "",
}: {
  url: string | null | undefined;
  /** Side in pixels. */
  size?: number;
  className?: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!url || failed === url) return null;
  return (
    <img
      src={url}
      alt=""
      aria-hidden="true"
      data-organization-logo=""
      width={size}
      height={size}
      draggable={false}
      onError={() => setFailed(url)}
      style={{ width: size, height: size }}
      className={`shrink-0 select-none rounded-[0.3em] bg-sheet object-contain ${className}`}
    />
  );
}
