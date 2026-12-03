import { createReadStream } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, newId } from "@turnpanel/api";
import type { Database } from "../storage/database.js";

/**
 * Large tool output kept as files under the space's data folder (`blobs/<id>`), listed in `job_blobs`
 * (data-schemas.md section 3). A job event carries an OutputRef; `blobs.get` reads the rest.
 */
export class JobBlobs {
  constructor(
    private readonly d: {
      /** The folder holding the space's database (`<data>/spaces/<id>`). */
      dir(spaceId: string): string;
      db(spaceId: string): Database;
    },
  ) {}

  /** Saves `bytes` for a job and returns the reference to put in the event. */
  async store(
    spaceId: string,
    jobId: string,
    bytes: Uint8Array,
  ): Promise<{ blobId: string; bytes: number; truncatedPreview: string }> {
    const id = newId("blob");
    const dir = join(this.d.dir(spaceId), "blobs");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, id), bytes, { mode: 0o600 });
    this.d
      .db(spaceId)
      .run("insert into job_blobs (id, job_id, bytes, path) values (?, ?, ?, ?)", [
        id,
        jobId,
        bytes.length,
        `blobs/${id}`,
      ]);
    return {
      blobId: id,
      bytes: bytes.length,
      truncatedPreview: Buffer.from(bytes.subarray(0, 2000)).toString("utf8"),
    };
  }

  /** A range of a job's blob as text. The blob must belong to that job. */
  async read(
    spaceId: string,
    jobId: string,
    blobId: string,
    offset: number,
    limit: number,
  ): Promise<{ text: string; offset: number; totalBytes: number; more: boolean }> {
    const row = this.d
      .db(spaceId)
      .get<{ bytes: number; path: string }>("select bytes, path from job_blobs where id = ? and job_id = ?", [
        blobId,
        jobId,
      ]);
    if (!row)
      throw new ApiError(
        "not_found",
        "That output doesn't exist for this job. Use the blobId from the job's event.",
      );
    const file = join(this.d.dir(spaceId), row.path);
    const total = (await stat(file).catch(() => undefined))?.size;
    if (total === undefined) throw new ApiError("not_found", "That output was removed from disk.");
    if (offset >= total) return { text: "", offset, totalBytes: total, more: false };
    const end = Math.min(total, offset + limit);
    const chunks: Buffer[] = [];
    for await (const chunk of createReadStream(file, { start: offset, end: end - 1 }))
      chunks.push(chunk as Buffer);
    return { text: Buffer.concat(chunks).toString("utf8"), offset, totalBytes: total, more: end < total };
  }
}
