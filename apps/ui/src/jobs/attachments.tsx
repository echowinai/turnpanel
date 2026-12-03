import { type UploadOptions, uploadFile } from "@turnpanel/api";
import type { ApiClient } from "../api/client";
import { formatBytes } from "../design/format";
import { randomId } from "../design/random-id";
import { type Attachment, FILE_WRITE_MAX_BYTES } from "./limits";

/** Reads a file as base64 in chunks, so a large file doesn't overflow the argument limit of `btoa`. */
export async function toBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Why a file can't be attached, or null when it can. */
export function attachmentProblem(file: Pick<File, "name" | "size">): string | null {
  if (file.size > FILE_WRITE_MAX_BYTES)
    return `${file.name} is ${formatBytes(file.size)}. Files can be up to 1 GB.`;
  return null;
}

/**
 * Puts attachments in the space through `files.write` (one tool owns writing files) and returns the
 * references a message carries. They land under `/space/.jobs/uploads/<batch>/` so the harness can read them.
 */
export async function uploadAttachment(
  client: Pick<ApiClient, "callTool">,
  spaceId: string,
  file: File,
  batch: string = randomId(),
  options: UploadOptions = {},
): Promise<Attachment> {
  const problem = attachmentProblem(file);
  if (problem) throw new Error(problem);
  const safe = file.name.replace(/[^A-Za-z0-9._-]+/g, "_") || "file";
  const path = `/space/.jobs/uploads/${batch}/${safe}`;
  await uploadFile(
    (input, signal) => client.callTool("files.write", input, { space: spaceId, signal }),
    path,
    file,
    options,
  );
  return { name: file.name, mime: file.type || "application/octet-stream", bytes: file.size, path };
}

/** The same, for a whole message's files in one batch folder. */
export async function uploadAttachments(
  client: Pick<ApiClient, "callTool">,
  spaceId: string,
  files: readonly File[],
): Promise<Attachment[]> {
  const batch = randomId();
  const out: Attachment[] = [];
  for (const file of files) out.push(await uploadAttachment(client, spaceId, file, batch));
  return out;
}
