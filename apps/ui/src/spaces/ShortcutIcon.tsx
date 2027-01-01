import { AppIcon } from "../apps/AppIcon";
import type { Shortcut } from "./app-grid";
import { ShortcutGlyph } from "./ShortcutGlyphs";

const colors = [
  "bg-[linear-gradient(145deg,#9284ff,#5141c4)]",
  "bg-[linear-gradient(145deg,#22c2b0,#05617e)]",
  "bg-[linear-gradient(145deg,#ff9966,#b73363)]",
  "bg-[linear-gradient(145deg,#52bcfa,#2847c9)]",
  "bg-[linear-gradient(145deg,#ef81ca,#8d3098)]",
  "bg-[linear-gradient(145deg,#49c986,#07665f)]",
];

export function ShortcutIcon({ item, unread = false }: { item: Shortcut; unread?: boolean }) {
  if (item.app) {
    let hash = 0;
    for (const ch of item.app.id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    return (
      <AppIcon
        name={item.label}
        iconUrl={item.app.iconUrl}
        className={`size-8 rounded-[9px] ${colors[hash % colors.length]}`}
        letterClassName="font-display text-[18px] leading-none font-semibold text-[#fff]"
      />
    );
  }
  return <ShortcutGlyph page={item.page} unread={unread} />;
}
