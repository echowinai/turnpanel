import { useEffect, useState } from "react";

/**
 * An app's tile: its icon.svg when it ships one, else the first letter of its name on the app tint. The picture
 * is an <img> only (never inline markup, so nothing in the file can run), cropped to the tile's rounded shape.
 * A picture that fails to load falls back to the letter. The caller sizes and rounds the box with `className`.
 */
export function AppIcon({
  name,
  iconUrl,
  className = "",
  letterClassName = "",
}: {
  name: string;
  iconUrl?: string | null | undefined;
  className?: string;
  letterClassName?: string;
}) {
  const [failed, setFailed] = useState(false);
  // A new picture (the app was updated) gets another try.
  useEffect(() => setFailed(false), [iconUrl]);
  const letter = name.trim().charAt(0).toUpperCase() || "?";
  return (
    <span
      aria-hidden="true"
      data-app-icon={iconUrl && !failed ? "image" : "letter"}
      className={`flex shrink-0 items-center justify-center overflow-hidden ${className}`}
    >
      {iconUrl && !failed ? (
        <img
          src={iconUrl}
          alt=""
          draggable={false}
          onError={() => setFailed(true)}
          className="size-full object-cover"
        />
      ) : (
        <span className={letterClassName}>{letter}</span>
      )}
    </span>
  );
}
