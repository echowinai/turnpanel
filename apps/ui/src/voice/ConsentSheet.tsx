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
      <p>
        Gemini Live sends your voice, progress updates and replies to Google. TurnPanel keeps requests and
        replies in the chat. It does not store audio.
      </p>
      <p>A recording light shows whenever the microphone is on.</p>
    </ConfirmDialog>
  );
}
