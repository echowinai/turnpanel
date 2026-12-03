/**
 * What a person's avatar is made of, kept apart from the component so it can be tested without a DOM:
 * the initials, the stable colour tone, which photos may be drawn, and the fixed size of each avatar.
 */

/** How many placeholder tones there are; `people.css` paints each one from the theme's own colours. */
export const AVATAR_TONE_COUNT = 8;

/** First and last initial of a name, or of the local part of an email when there is no name. */
export function personInitials(name: string | null | undefined, email?: string | null): string {
  const source = (name ?? "").trim() || (email ?? "").split("@")[0] || "";
  const words = source.split(/[\s._-]+/).filter(Boolean);
  const letters =
    words.length >= 2
      ? [words[0], words[words.length - 1]].map((w) => [...(w ?? "")][0] ?? "")
      : [...(words[0] ?? "")].slice(0, 2);
  return letters.join("").toUpperCase() || "?";
}

/** A stable tone for a person: the same hash of their id on every screen and every launch. */
export function personToneIndex(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % AVATAR_TONE_COUNT;
}

export const personToneClass = (id: string): string => `person-tone person-tone-${personToneIndex(id)}`;

/** Only a small data image the server stored is drawn; a link to anywhere else never loads. */
export function avatarImageSrc(image: string | null | undefined): string | null {
  return typeof image === "string" && /^data:image\/(png|jpeg|webp);base64,/i.test(image) ? image : null;
}

export type PersonAvatarSize = "2xs" | "xs" | "sm" | "md" | "lg";

/** Every size is a fixed square, so a photo arriving or failing never moves what is around it. */
export const AVATAR_SIZE: Record<PersonAvatarSize, { box: string; text: string; dot: string }> = {
  "2xs": { box: "size-4", text: "text-[7px] tracking-tight", dot: "size-1" },
  xs: { box: "size-5", text: "text-[9px] tracking-tight", dot: "size-1.5" },
  sm: { box: "size-5", text: "text-[9px] tracking-tight", dot: "size-1.5" },
  md: { box: "size-8", text: "text-[13px]", dot: "size-2.5" },
  lg: { box: "size-16", text: "text-h3", dot: "size-3.5" },
};

/** The largest centred square of an image, as the source rectangle to draw. */
export function squareCropRect(width: number, height: number): { sx: number; sy: number; side: number } {
  const side = Math.max(0, Math.min(width, height));
  return {
    sx: Math.max(0, Math.round((width - side) / 2)),
    sy: Math.max(0, Math.round((height - side) / 2)),
    side,
  };
}

/** The size photos are cropped to, and the most the server keeps (`MAX_AVATAR_CHARS` in the API). */
export const AVATAR_EDGE_PX = 128;
export const AVATAR_QUALITIES: readonly number[] = [0.88, 0.78, 0.68, 0.55, 0.4];
