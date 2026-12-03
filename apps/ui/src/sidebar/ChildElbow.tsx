/** The 12px inset every row shares (pl-3): a row's caret lives there, and tree lines drop from its centre. */
const CARET_GUTTER_PX = 12;
const GUIDE_X_PX = CARET_GUTTER_PX / 2;
/** One nesting step (pl-5). */
const INDENT_PX = 20;
/** How far a childless row's elbow reaches: through its empty caret gutter to just before its icon. */
const ELBOW_REACH_PX = INDENT_PX + CARET_GUTTER_PX + 4 - GUIDE_X_PX;

/**
 * The elbow in front of a nested job (v1's ChildElbow). It drops from the centre of the parent's caret and turns
 * toward the row's middle; a row with siblings below carries the line on down to them, so the group reads as one
 * branch. Drawn over the row with pointer events off, so a hover fill never hides it.
 */
export function ChildElbow({
  last,
  hasChildren,
  rowPx = 44,
}: {
  last: boolean;
  hasChildren: boolean;
  /** The height of the row it leads to; the elbow turns at its middle. */
  rowPx?: number;
}) {
  return (
    <span
      aria-hidden="true"
      data-child-elbow={last ? "last" : "mid"}
      className="pointer-events-none absolute inset-0"
    >
      {!last ? <span className="absolute inset-y-0 w-px bg-line" style={{ left: GUIDE_X_PX }} /> : null}
      <span
        className="absolute top-0 rounded-bl-[4px] border-b border-l border-line"
        style={{
          left: GUIDE_X_PX,
          height: rowPx / 2,
          width: hasChildren ? INDENT_PX - GUIDE_X_PX - 2 : ELBOW_REACH_PX,
        }}
      />
    </span>
  );
}
