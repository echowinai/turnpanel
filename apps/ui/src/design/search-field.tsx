import { MagnifyingGlassIcon, XMarkIcon } from "@heroicons/react/16/solid";
import { type RefObject, useRef } from "react";
import { field } from "./button";

/**
 * The search box of a list (v1's SearchInput): a magnifier, a clear button, and Escape that clears. `hint` is a
 * short count such as "3 found", shown on the right while nothing is typed to clear.
 */
export function SearchField({
  value,
  onChange,
  label,
  placeholder = label,
  hint,
  className = "",
  inputRef,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder?: string;
  hint?: string | undefined;
  className?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const local = useRef<HTMLInputElement | null>(null);
  const ref = inputRef ?? local;
  return (
    <div className={`relative flex items-center ${className}`}>
      <MagnifyingGlassIcon
        aria-hidden="true"
        className="pointer-events-none absolute left-3 size-4 text-ink-subtle"
      />
      <input
        ref={ref}
        type="search"
        aria-label={label}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.stopPropagation();
            onChange("");
          }
        }}
        className={`${field} pl-9 ${value ? "pr-10 coarse:pr-12" : hint ? "pr-20" : "pr-3"} [&::-webkit-search-cancel-button]:appearance-none`}
      />
      {value ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            onChange("");
            ref.current?.focus();
          }}
          className="absolute right-1.5 inline-flex size-7 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:right-0 coarse:size-11"
        >
          <XMarkIcon aria-hidden="true" className="size-4" />
        </button>
      ) : hint ? (
        <span className="pointer-events-none absolute right-3 text-micro text-ink-subtle">{hint}</span>
      ) : null}
    </div>
  );
}
