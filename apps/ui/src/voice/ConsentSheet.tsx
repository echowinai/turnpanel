import { ConfirmDialog } from "../design/kit";
import type { ConsentKind } from "./hooks";

/** The first-use sheet: says where the voice goes before the microphone opens (voice.md section 3). */
export function ConsentSheet({
  open,
  onOpenChange,
  onAccept,
}: {
  kind: ConsentKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAccept: () => void;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Use your microphone?"
      confirmLabel="Allow the microphone"
      onConfirm={onAccept}
    >
      <p>Your voice and spoken replies go to Google through Gemini Live. Audio is not stored.</p>
      <p>A recording light shows whenever the microphone is on.</p>
    </ConfirmDialog>
  );
}
