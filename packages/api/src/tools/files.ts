import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

export const FILE_READ_MAX_BYTES = 2 * 1024 * 1024;
export {
  FILE_UPLOAD_CHUNK_BYTES,
  FILE_UPLOAD_LIMIT_MESSAGE,
  FILE_UPLOAD_MAX_BYTES,
} from "../upload-policy.js";

import { FILE_UPLOAD_LIMIT_MESSAGE, FILE_UPLOAD_MAX_BYTES } from "../upload-policy.js";
export const FILE_WRITE_MAX_BYTES = 8 * 1024 * 1024;

export const fileUpload = z.object({
  id: z.string().min(1).max(128),
  size: z.number().int().min(0).max(FILE_UPLOAD_MAX_BYTES, FILE_UPLOAD_LIMIT_MESSAGE),
  offset: z.number().int().min(0).default(0),
  action: z.enum(["chunk", "status", "finish", "cancel"]),
});

export const fileEntry = z.object({
  name: z.string(),
  path: z.string(),
  kind: z.enum(["file", "dir", "symlink"]),
  size: z.number().int(),
  modifiedAt: z.string(),
});

const path = z
  .string()
  .min(1)
  .describe("An absolute path inside /space, /work or a granted /mnt/<name> folder.");

export const filesList = defineTool({
  name: "files.list",
  description:
    "List a folder in /space, /work or a granted /mnt share. Paths are absolute and must stay inside those folders.",
  input: z.object({ path }),
  output: z.object({ path: z.string(), entries: z.array(fileEntry) }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "space",
  auditInput: ["path"],
});

export const filesRead = defineTool({
  name: "files.read",
  description: `Read a file (up to ${FILE_READ_MAX_BYTES / 1024 / 1024} MiB per call; use offset and length for more). Text comes back as text, binary as base64.`,
  input: z.object({
    path,
    offset: z.number().int().min(0).default(0),
    attachmentSnapshot: z.boolean().optional(),
    length: z.number().int().min(1).max(FILE_READ_MAX_BYTES).optional(),
  }),
  output: z.object({
    path: z.string(),
    encoding: z.enum(["utf8", "base64"]),
    content: z.string(),
    size: z.number().int(),
    /** More bytes remain after this range. */
    more: z.boolean(),
    /** Present when the whole file was read, for safe text edits. */
    etag: z.string().optional(),
  }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "space",
  auditInput: ["path"],
});

export const filesWrite = defineTool({
  name: "files.write",
  annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
  description: `Write a file (replacing it), or delete it with delete: true. Up to ${FILE_WRITE_MAX_BYTES / 1024 / 1024} MiB. For files up to 1 GB, use upload {id, size, offset, action}: send base64 chunks, query status to resume, finish to publish or cancel to clean up. Memory, skill and instruction files that contain secrets are refused.`,
  input: z.object({
    path,
    upload: fileUpload.optional(),
    content: z.string().optional(),
    encoding: z.enum(["utf8", "base64"]).default("utf8"),
    makeDirs: z.boolean().default(true),
    delete: z.boolean().optional(),
    /** Refuse a save if the file has changed since it was read. */
    ifMatch: z.string().optional(),
    /** Refuse to replace an existing file. */
    ifAbsent: z.boolean().optional(),
  }),
  output: z.object({ path: z.string(), size: z.number().int(), offset: z.number().int().optional() }),
  access: "manage",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "space",
  auditInput: ["path", "delete"],
});

export const filesTransfer = defineTool({
  name: "files.transfer",
  description:
    "Copy or move a file or folder to a new path in this space, or into another space when toSpace is given. Refuses to overwrite a different existing file. Set makeDirs to create missing parent folders, and reuseIdentical to reuse an identical file already at the destination without making a duplicate.",
  input: z.object({
    from: path,
    to: path,
    operation: z.enum(["copy", "move"]),
    /** Destination space id when copying or moving into another space; omit to stay in this space. */
    toSpace: z.string().min(1).optional(),
    /** Create missing parent folders at the destination. */
    makeDirs: z.boolean().default(false),
    /** When copying a regular file and the destination already holds identical bytes, reuse it instead of failing with conflict. */
    reuseIdentical: z.boolean().default(false),
  }),
  output: z.object({
    from: z.string(),
    to: z.string(),
    size: z.number().int(),
    /** Destination space id when transferred into another space. */
    toSpace: z.string().optional(),
    /** True when reuseIdentical matched an existing identical file at the destination. */
    reused: z.boolean().optional(),
  }),
  access: "manage",
  accessFor: (input) => (input.toSpace && input.operation === "copy" ? "read" : "manage"),
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["from", "to", "operation", "toSpace"],
});

export const filesMkdir = defineTool({
  name: "files.mkdir",
  description: "Create a folder in this space. The parent folder must already exist.",
  input: z.object({ path }),
  output: z.object({ path: z.string() }),
  access: "manage",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["path"],
});

export const fileLocation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), path: z.string() }),
  z.object({ kind: z.literal("folder"), path: z.string() }),
  z.object({ kind: z.literal("missing"), path: z.string(), parent: z.string().optional() }),
]);

export type FileLocation = z.infer<typeof fileLocation>;

export const filesResolve = defineTool({
  name: "files.resolve",
  description: "Identify a path as a file, folder or missing, following accessible links.",
  input: z.object({ path }),
  output: fileLocation,
  access: "read",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["path"],
});

export const filesOpen = defineTool({
  name: "files.open",
  description:
    "Open a file on the computer running TurnPanel with that computer's own app for it, when the person asking is at that computer. Anywhere else the page can download the file. For a folder, return its Files link instead.",
  input: z.object({ path }),
  output: z.object({
    opened: z.boolean(),
    reason: z.enum(["remote", "folder"]).optional(),
    link: z.string().optional(),
  }),
  access: "read",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["path"],
});
