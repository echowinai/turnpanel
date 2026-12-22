import type { Attachment } from "@turnpanel/api";

// The intake-owned attachment object travels with the queued message. Serializing an event drops the snapshot.
export const piAttachmentSnapshots = new WeakMap<Attachment, Uint8Array>();
