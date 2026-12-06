import { ComputerDesktopIcon as ComputerGlyph } from "@heroicons/react/24/solid";
import type { Space } from "@turnpanel/api";
import { Link } from "react-router";
import type { RailMarker } from "../api/stream-events";
import { spaceOpenPath } from "../apps/home";
import type { ContextMenuNodes } from "../context-menu/ContextMenu";
import { useRowMenu } from "../design/row-menu";
import { splashStyle, swatchFor, TILE_TINT } from "../design/splash";
import { Tip } from "../design/tip";
import { DragIndicatorIcon } from "./DragIndicatorIcon";
import { describeSpace, ImageUpdateDot, Marker, MigratingChip, migrationOf, useImageMarker } from "./markers";
import { useSpaceClick } from "./useSpaceClick";

export const RAIL_TILE = "size-10";
/** v1's tile: 48px wide on a phone, 60px from 640px, centred in the 72px column. */
export const NAV_TILE =
  "sidebar-nav-rail flex w-12 shrink-0 flex-col items-center justify-center gap-1 py-1 sm:w-15";
/** The one box a glyph is drawn in: emoji, a letter and an image all normalise to 24px, centred. */
export const RAIL_GLYPH_BOX = "flex size-6 shrink-0 items-center justify-center overflow-hidden leading-none";

const isImage = (icon: string) => /^(https?:\/\/|data:image\/|\/)/.test(icon);

/** What a space's icon is drawn as: its image, its emoji, a computer for the Computer space, or its first letter. */
export function glyphKind(space: Space): "image" | "emoji" | "computer" | "letter" {
  const icon = space.icon?.trim() ?? "";
  if (icon) return isImage(icon) ? "image" : "emoji";
  return space.kind === "super" ? "computer" : "letter";
}

/**
 * The inside of any space icon tile. The Computer space (the host, not a sandbox) draws a computer unless
 * someone gave it an icon of its own, so it reads as the machine itself everywhere a space is shown.
 */
export function SpaceIconContent({ space, imageClass }: { space: Space; imageClass: string }) {
  const icon = space.icon?.trim() ?? "";
  switch (glyphKind(space)) {
    case "image":
      return <img src={icon} alt="" className={imageClass} />;
    case "emoji":
      return <>{icon}</>;
    case "computer":
      return <ComputerGlyph aria-hidden="true" className="size-[0.95em]" />;
    default:
      return <>{space.name.trim().charAt(0).toUpperCase() || "?"}</>;
  }
}

/**
 * The space's icon on a tile in its own splash colour. Falls back to the name's first letter.
 * `size="sm"` is the compact form for lists (such as the recents sidebar): the same shape at 28px.
 */
export function SpaceGlyph({
  space,
  size = "tile",
  className = "",
}: {
  space: Space;
  size?: "tile" | "sm";
  className?: string;
}) {
  const small = size === "sm";
  return (
    <span
      aria-hidden="true"
      data-rail-tile={small ? undefined : ""}
      style={{ ...splashStyle(swatchFor(space.id)), background: TILE_TINT }}
      className={`flex shrink-0 items-center justify-center rounded-sm font-display font-semibold text-splash-ink ${
        small ? "size-7" : RAIL_TILE
      } ${className}`}
    >
      <span
        className={`${RAIL_GLYPH_BOX} ${small ? "!size-4 text-[13px]" : "text-[20px]"}`}
        data-glyph={glyphKind(space)}
      >
        <SpaceIconContent space={space} imageClass="size-full object-contain" />
      </span>
    </span>
  );
}

/**
 * A space on the rail: its icon, large, in a circle of its own splash colour, with no name under it
 * (the tooltip and the drawer carry the name). Emoji, image or first letter.
 */
export function RailGlyph({ space }: { space: Space }) {
  return (
    <span
      aria-hidden="true"
      data-glyph={glyphKind(space)}
      style={{ background: TILE_TINT }}
      className="rail-space-icon flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-full border border-[color-mix(in_oklab,var(--color-splash)_28%,var(--color-line))] font-display text-[19px] font-semibold leading-none text-splash-ink sm:size-12 sm:text-[20px]"
    >
      <SpaceIconContent space={space} imageClass="size-6 object-contain sm:size-7" />
    </span>
  );
}

/** What a tile needs to be dragged in edit mode. Ids travel, never positions. */
export interface TileDnd {
  dragging: boolean;
  dropHere: boolean;
  onDragStart: (id: string) => void;
  onDragEnd: () => void;
  onDragOver: (id: string) => void;
  onDrop: (id: string) => void;
  /** Keyboard reordering: Arrow Up or Down moves the tile one place. */
  onMove: (id: string, delta: -1 | 1) => void;
}

export function SpaceTile({
  space,
  marker,
  selected,
  expanded,
  onNavigate,
  editing = false,
  dnd,
  menu,
}: {
  space: Space;
  marker: RailMarker;
  selected: boolean;
  /** The drawer form: the name sits beside the tile instead of in a tooltip. */
  expanded: boolean;
  onNavigate?: () => void;
  /** Edit mode: the tile is a drag handle, not a link. */
  editing?: boolean;
  dnd?: TileDnd;
  /** The right-click and long-press menu's rows, built when it opens. */
  menu?: () => ContextMenuNodes;
}) {
  const image = useImageMarker(space);
  const label = describeSpace(space, marker, image?.words);
  const migration = migrationOf(space);
  const row = useRowMenu(`${space.name} actions`, menu ?? (() => []), Boolean(menu) && !editing);
  // A single click resumes where the person was, a double click opens the Home app.
  const clicks = useSpaceClick(space.id, onNavigate);
  if (editing && dnd) {
    return (
      <button
        type="button"
        draggable
        aria-label={`${space.name}, drag to reorder`}
        aria-description="Drag to reorder, or press Arrow Up or Arrow Down to move it."
        data-rail-current={selected ? "" : undefined}
        data-space-id={space.id}
        onKeyDown={(e) => {
          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
          e.preventDefault();
          dnd.onMove(space.id, e.key === "ArrowUp" ? -1 : 1);
        }}
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", space.id);
          dnd.onDragStart(space.id);
        }}
        onDragEnd={dnd.onDragEnd}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          dnd.onDragOver(space.id);
        }}
        onDrop={(e) => {
          e.preventDefault();
          dnd.onDrop(space.id);
        }}
        style={splashStyle(swatchFor(space.id))}
        className={
          expanded
            ? `relative flex h-12 w-full cursor-grab items-center gap-3 rounded-sm px-3 active:cursor-grabbing ${
                dnd.dragging ? "opacity-40" : ""
              } ${
                dnd.dropHere
                  ? "bg-[color-mix(in_oklab,var(--color-splash)_10%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--color-splash)_35%,transparent)]"
                  : ""
              }`
            : `${NAV_TILE} rail-space group relative is-editing ${dnd.dragging ? "is-dragging" : ""} ${dnd.dropHere ? "is-drop-target" : ""}`
        }
        data-rail-tile={expanded ? undefined : ""}
      >
        {expanded ? (
          <>
            <SpaceGlyph space={space} />
            <span className="min-w-0 flex-1 truncate text-left text-ui text-ink">{space.name}</span>
          </>
        ) : (
          <>
            <RailGlyph space={space} />
            <span aria-hidden="true" className="rail-arrange-grip">
              <DragIndicatorIcon className="size-3" />
            </span>
          </>
        )}
      </button>
    );
  }
  const link = expanded ? (
    <Link
      {...row.props}
      to={spaceOpenPath(space.id)}
      aria-label={label}
      aria-current={selected ? "page" : undefined}
      data-rail-current={selected ? "" : undefined}
      {...clicks}
      style={splashStyle(swatchFor(space.id))}
      className={`relative flex h-12 w-full items-center gap-3 rounded-sm px-3 outline-offset-2 hover:bg-wash ${
        selected ? "bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))]" : ""
      } ${marker.offline ? "opacity-50" : ""}`}
    >
      <SpaceGlyph space={space} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-ui text-ink">{space.name}</span>
        {migration?.step ? (
          <span className="truncate text-micro text-ink-subtle">{migration.step}</span>
        ) : null}
      </span>
      <MigratingChip space={space} />
      {image ? <ImageUpdateDot security={image.security} /> : null}
      <Marker marker={marker} />
    </Link>
  ) : (
    <Link
      {...row.props}
      to={spaceOpenPath(space.id)}
      aria-label={label}
      aria-current={selected ? "page" : undefined}
      data-rail-current={selected ? "" : undefined}
      data-rail-tile=""
      data-rail-selected={selected ? "" : undefined}
      {...clicks}
      style={splashStyle(swatchFor(space.id))}
      className={`${NAV_TILE} rail-space group relative outline-none ${selected ? "is-active" : ""} ${
        marker.offline ? "opacity-50" : ""
      }`}
    >
      <RailGlyph space={space} />
      <Marker marker={marker} className="absolute right-0.5 top-0.5 sm:right-1" />
      {image ? (
        <ImageUpdateDot security={image.security} className="absolute bottom-1 right-1 sm:right-1.5" />
      ) : null}
      {migration ? (
        <span className="pointer-events-none absolute bottom-0.5 left-1/2 -translate-x-1/2">
          <MigratingChip space={space} compact />
        </span>
      ) : null}
    </Link>
  );
  return (
    <>
      {expanded ? (
        link
      ) : (
        <Tip label={label} hidden={row.open}>
          {link}
        </Tip>
      )}
      {row.menu}
    </>
  );
}
