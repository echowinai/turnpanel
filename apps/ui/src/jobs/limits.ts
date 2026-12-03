import { fileTools } from "@turnpanel/api";
import type { ToolInput } from "../api/tools";

/** The size `files.write` accepts, from the contract. */
export const FILE_WRITE_MAX_BYTES = fileTools.FILE_UPLOAD_MAX_BYTES;

export type Attachment = NonNullable<ToolInput<"jobs.start">["message"]["attachments"]>[number];
