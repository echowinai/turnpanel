import { useState } from "react";
import { Button, field } from "../design/button";
import { writeClipboard } from "../design/clipboard";

/** A value the person must copy (an invitation link, a new key): mono, selectable, with one Copy action. */
export function CopyField({
  value,
  label,
  multiline = false,
}: {
  value: string;
  label: string;
  multiline?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={`flex gap-2 ${multiline ? "items-start" : "items-center"}`}>
      {multiline ? (
        <textarea
          readOnly
          aria-label={label}
          value={value}
          rows={value.split("\n").length}
          onFocus={(e) => e.currentTarget.select()}
          className={`${field} h-auto min-w-0 flex-1 resize-none py-2 font-mono text-micro`}
        />
      ) : (
        <input
          readOnly
          aria-label={label}
          value={value}
          onFocus={(e) => e.currentTarget.select()}
          className={`${field} min-w-0 flex-1 font-mono`}
        />
      )}
      <Button
        size="sm"
        variant="neutral"
        onClick={() => {
          void writeClipboard(value);
          setCopied(true);
        }}
      >
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}
