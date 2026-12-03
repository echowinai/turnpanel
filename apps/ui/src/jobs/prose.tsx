import type { InlineSegment, InlineTag as InlineTagData } from "@turnpanel/ui-schema";
import { parseInlineTags } from "@turnpanel/ui-schema";
import { memo, useMemo } from "react";
import { pathFromLink, ReferenceLink } from "../files/location";
import { InlineTag, type SurfaceHost } from "../surfaces";
import { type Embeds, MessageMarkdown } from "./markdown";

/**
 * Assistant text: markdown (markdown.tsx) with the inline tags of surfaces.md §1 in it. A tag is a small live
 * element (a button, a link to a route) and is never produced by the markdown parser: each is swapped for a
 * placeholder the renderer draws it in, so the markdown around it is read whole and a tag in a table cell or a list
 * item stays there.
 */
export const Prose = memo(function Prose({
  text,
  host,
  streaming = false,
}: {
  text: string;
  host: SurfaceHost;
  streaming?: boolean;
}) {
  const placed = useMemo(() => placeTags(parseInlineTags(text)), [text]);
  const embeds = useMemo<Embeds>(
    () => ({
      indexOf: (href) => {
        if (!href?.startsWith(MARK)) return undefined;
        const i = Number(href.slice(MARK.length));
        return Number.isInteger(i) && placed.tags[i] ? i : undefined;
      },
      pathLink: (href, children) => {
        const path = pathFromLink(href);
        return path ? (
          <ReferenceLink path={path} host={host}>
            {children}
          </ReferenceLink>
        ) : null;
      },
      inline: (i) => {
        const tag = placed.tags[i];
        return tag ? (
          // In a line of text, a cell or a list item the chip is the text's height, so the line doesn't jump.
          <span className="inline-flex max-w-full align-baseline [&_button]:h-7 [&_button]:gap-1.5 [&_button]:px-2 [&_button_svg]:size-3.5 coarse:[&_button]:h-9">
            <InlineTag tag={tag} host={host} />
          </span>
        ) : null;
      },
      block: (indexes) => (
        // Pictures, videos and buttons stand apart from the text and from each other; buttons in a run share a row.
        <div className="my-3 flex flex-col gap-3 first:mt-0 last:mb-0">
          {tagRows(indexes.flatMap((i) => (placed.tags[i] ? [{ i, tag: placed.tags[i] }] : []))).map(
            (row) => (
              <div key={row[0]?.i} className="flex flex-wrap items-start gap-2">
                {row.map(({ i, tag }) => (
                  <InlineTag key={i} tag={tag} host={host} />
                ))}
              </div>
            ),
          )}
        </div>
      ),
    }),
    [placed, host],
  );
  return (
    <div className="min-w-0 break-words text-body text-ink [overflow-wrap:anywhere]">
      <MessageMarkdown streaming={streaming} embeds={embeds}>
        {placed.markdown}
      </MessageMarkdown>
    </div>
  );
});

/** The href of a tag's placeholder; markdown keeps a relative link as it is. */
const MARK = "#turnpanel-tag-";

/**
 * A line of prose that ends in tags, outside a table, list, quote or indented block. Its tags move to a paragraph of
 * their own, as they were drawn before tags were placed in the text: `Here's the report. <button …>` keeps the
 * button on its own row, and a tag on the line under a table doesn't become one of its rows.
 */
const TRAILING_TAGS =
  /^(?![ \t]|[>|]|[-*+][ \t]|\d+[.)][ \t]|[^\n]*\|)([^\n]*?)[ \t]*((?:\[\]\(#turnpanel-tag-\d+\)[ \t]*)+)$/gm;

const TAG_THEN_TAG = /(\[\]\(#turnpanel-tag-\d+\))[ \t]*(?:\n[ \t]*)+(?=\[\]\(#turnpanel-tag-\d+\))/g;

/** The text with each tag swapped for a placeholder link, and the tags in order. */
export function placeTags(segments: InlineSegment[]): { markdown: string; tags: InlineTagData[] } {
  const tags: InlineTagData[] = [];
  let markdown = "";
  for (const seg of segments) {
    if (seg.kind === "text") markdown += seg.text;
    else {
      markdown += `[](${MARK}${tags.length})`;
      tags.push(seg.tag);
    }
  }
  if (tags.length === 0) return { markdown, tags };
  markdown = markdown
    .replace(TRAILING_TAGS, (_, before: string, run: string) =>
      before.trim() ? `${before}\n\n${run.trim()}\n` : `\n${run.trim()}\n`,
    )
    // Tags on the lines after one another, blank lines between or not, are one run.
    .replace(TAG_THEN_TAG, "$1 ");
  return { markdown, tags };
}

/**
 * Rows for tags laid out as a block: a run of buttons shares a row, while a picture, video, set of choices or app
 * has one of its own so it never runs into the button after it.
 */
export function tagRows<T extends { tag: InlineTagData }>(items: T[]): T[][] {
  const isButton = (t: InlineTagData) => t.tag === "button" || t.tag === "action";
  const rows: T[][] = [];
  for (const item of items) {
    const last = rows.at(-1);
    if (last && isButton(item.tag) && last.every((x) => isButton(x.tag))) last.push(item);
    else rows.push([item]);
  }
  return rows;
}
