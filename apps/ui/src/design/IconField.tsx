import { FaceSmileIcon } from "@heroicons/react/24/outline";
import { useEffect, useRef, useState } from "react";
import { shellInfo, showNativeEmojiPanel } from "../shell/desktop";
import { Button, field } from "./button";
import { EmojiPicker } from "./EmojiPicker";
import { lastGrapheme } from "./emoji-text";

/** Quick picks shown before opening the full picker, as v1's icon field offers. */
const PRESETS = [
  "\u{1F4BC}",
  "\u{1F4DA}",
  "\u{1F9EA}",
  "\u{1F3A8}",
  "\u{1F4C8}",
  "\u{1F6E0}️",
  "\u{1F680}",
  "\u{1F331}",
];

/**
 * The space icon field as v1 offers it: a text field (one emoji or letter), quick picks, and More emoji, which
 * opens the full searchable picker under the field. `onPick` fires when an emoji is chosen from either.
 */
export function IconField({
  id,
  value,
  onChange,
  onPick,
  readOnly = false,
  placeholder,
  className = "",
}: {
  id?: string | undefined;
  value: string;
  onChange: (next: string) => void;
  /** Called with an emoji chosen from the quick picks or the picker (not for typing). */
  onPick?: ((emoji: string) => void) | undefined;
  readOnly?: boolean;
  placeholder?: string | undefined;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  // True inside the desktop shell on a system that has its own emoji panel (macOS, Windows).
  const [native, setNative] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let live = true;
    void shellInfo()
      .then((info) => live && setNative(info !== null && info.platform !== "linux"))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  /** The system panel types into the focused field, so focus the icon field first; else the in-app picker. */
  const more = async () => {
    if (!native || open) return setOpen((o) => !o);
    input.current?.focus();
    if (!(await showNativeEmojiPanel())) setOpen(true);
  };
  const choose = (emoji: string) => {
    onChange(emoji);
    onPick?.(emoji);
    setOpen(false);
  };
  return (
    <div className={`flex min-w-0 flex-col gap-2 ${className}`}>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={id}
          ref={input}
          className={`${field} !bg-sheet w-24`}
          value={value}
          onChange={(e) => onChange(lastGrapheme(e.target.value))}
          readOnly={readOnly}
          placeholder={placeholder}
        />
        {readOnly ? null : (
          <>
            <Button size="sm" variant="neutral" aria-expanded={open} onClick={() => void more()}>
              <FaceSmileIcon className="size-4 shrink-0" aria-hidden="true" />
              More emoji
            </Button>
            {native ? (
              <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
                Browse all
              </Button>
            ) : null}
            {value ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  onChange("");
                  onPick?.("");
                }}
              >
                Use the first letter
              </Button>
            ) : null}
          </>
        )}
      </div>
      {readOnly ? null : (
        <div className="flex flex-wrap gap-1">
          {PRESETS.map((e) => (
            <button
              key={e}
              type="button"
              title={e}
              aria-label={`Use ${e}`}
              onClick={() => choose(e)}
              className={`h-9 w-9 rounded-sm text-[16px] leading-none transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 pointer-coarse:h-11 pointer-coarse:w-11 ${
                value.trim() === e ? "bg-splash/12" : "bg-well hover:bg-wash"
              }`}
            >
              {e}
            </button>
          ))}
        </div>
      )}
      {open && !readOnly ? (
        <EmojiPicker value={value} onSelect={choose} ariaLabel="Space icon emoji" />
      ) : null}
    </div>
  );
}
