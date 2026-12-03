import { Link } from "react-router";
import { PersonAvatar } from "../design/avatar";
import { Tip } from "../design/tip";
import type { PersonAvatarSize } from "./avatar-model";

export const personPath = (personId: string) => `/people/${personId}`;

/** A face that opens the person's profile, with their name on hover and as its accessible name. */
export function PersonLink({
  personId,
  name,
  image,
  size = "md",
  online,
  label,
  className,
  ringClassName,
}: {
  personId: string;
  name: string;
  image?: string | null | undefined;
  size?: PersonAvatarSize;
  online?: boolean;
  /** Overrides the name as the accessible label, such as "You (Sam Rivera)". */
  label?: string;
  className?: string | undefined;
  ringClassName?: string | undefined;
}) {
  return (
    <Tip label={label ?? name} side="bottom">
      <Link
        to={personPath(personId)}
        aria-label={label ?? name}
        className="inline-flex rounded-full focus-visible:outline-2 focus-visible:outline-primary"
      >
        <PersonAvatar
          name={name}
          id={personId}
          image={image}
          size={size}
          {...(online !== undefined ? { online } : {})}
          {...(className ? { className } : {})}
          {...(ringClassName ? { ringClassName } : {})}
        />
      </Link>
    </Tip>
  );
}
