import { useState } from "react";
import {
  AVATAR_SIZE,
  avatarImageSrc,
  type PersonAvatarSize,
  personInitials,
  personToneClass,
} from "../people/avatar-model";
import "../people/people.css";

/**
 * A person's face: their photo, or their initials on a tone that is theirs on every screen. Decoration only:
 * the name is always in the label beside or inside it (use `PersonLink` where the face should open a profile).
 * A photo that fails to load falls back to the initials in the same box.
 */
export function PersonAvatar({
  name,
  id,
  email,
  image,
  size = "md",
  online,
  className = "",
  ringClassName = "",
}: {
  name: string;
  /** The person's id, which picks their tone; the name stands in when it isn't known. */
  id?: string | undefined;
  email?: string | null | undefined;
  image?: string | null | undefined;
  size?: PersonAvatarSize;
  /** Draws the small online dot on the corner. */
  online?: boolean;
  className?: string;
  /** A ring that separates overlapping faces from what is under them. */
  ringClassName?: string;
}) {
  const geometry = AVATAR_SIZE[size];
  const src = avatarImageSrc(image);
  const [failed, setFailed] = useState<string | null>(null);
  const photo = src !== null && failed !== src;
  return (
    <span aria-hidden="true" className={`relative inline-flex shrink-0 ${geometry.box} ${className}`}>
      {photo ? (
        <img
          src={src}
          alt=""
          draggable={false}
          onError={() => setFailed(src)}
          className={`size-full select-none rounded-full object-cover ${ringClassName}`}
        />
      ) : (
        <span
          data-person-avatar=""
          className={`flex size-full select-none items-center justify-center rounded-full font-display font-semibold leading-none ${personToneClass(id ?? name)} ${geometry.text} ${ringClassName}`}
        >
          {personInitials(name, email)}
        </span>
      )}
      {online ? (
        <span
          data-online=""
          className={`absolute -bottom-px -right-px rounded-full bg-accent ring-2 ring-sheet ${geometry.dot}`}
        />
      ) : null}
    </span>
  );
}
