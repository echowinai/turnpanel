import type { Space } from "@turnpanel/api";
import { useState } from "react";
import { RestoredNotice, useRestoredNotice } from "../backups/RestoredNotice";
import { MovedFromNotice, SwitchSoonNotice, useMovedFrom, useSwitchSoon } from "../move/MoveNotices";
import { UpdateAvailableCard, useAppUpdate } from "../settings/app-update";
import { ImageRunCard, SpaceImageCard, useImageRun } from "../spaces/ImageUpdateCard";

/**
 * The frame's one notice (distribution.md "Update badges", base-image.md section 5 "Reminding"): never two cards
 * at once. A switch to another machine within 30 minutes comes first (migration.md section 6), since everyone is
 * about to lose TurnPanel for a few minutes; then a space update that is running or waiting, since it is what the
 * person just started; then the note that the organization was restored from a backup (backups.md section 7.4)
 * or moved here (migration.md section 11.3); then the app's own update; then the prompt to update the open space's
 * base image.
 */
export function UpdateNotices({ space }: { space: Space | undefined }) {
  const image = useImageRun();
  const { found } = useAppUpdate();
  const restored = useRestoredNotice();
  const switchSoon = useSwitchSoon();
  const moved = useMovedFrom();
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (switchSoon) return <SwitchSoonNotice at={switchSoon} />;
  if (image.run) return <ImageRunCard control={image} />;
  if (restored.at) return <RestoredNotice at={restored.at} onDismiss={restored.dismiss} />;
  if (moved.from) return <MovedFromNotice from={moved.from} onDismiss={moved.dismiss} />;
  if (found && dismissed !== found.version)
    return <UpdateAvailableCard dismissed={dismissed} onDismiss={setDismissed} />;
  return space ? <SpaceImageCard key={space.id} space={space} control={image} /> : null;
}
