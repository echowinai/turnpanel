import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, readdir, rename, rm, stat, statfs, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { ApiError } from "@turnpanel/api";
import type { Hub } from "../stream/hub.js";
import { type Catalogue, type CatalogueModel, safeModelName } from "./catalogue.js";
import { capabilitiesFromTemplate, quantisationOf, readGguf } from "./gguf.js";
import { formatBytes } from "./planner.js";
import type { ModelStore } from "./store.js";
import type { ModelDetails, ModelRow, ModelsEvent } from "./types.js";

export interface DownloadServiceOptions {
  catalogue: Catalogue;
  store: ModelStore;
  hub: Hub;
  nodeId: string;
  /** `<data>/models`: one folder per model. */
  modelsDir: string;
  /** Called when a model becomes ready (or is removed) so the engine learns of it. */
  onChanged(): Promise<void>;
  /** Called when a download finishes, fails or an import completes, for the audit log. */
  onFinished?(event: {
    row: ModelRow;
    by: string | null;
    outcome: "success" | "failure";
    error?: string;
    how: "download" | "import";
  }): void;
  fetch?: typeof fetch;
  /** Attempts per file before the download is marked failed; the partial file is kept for the next try. */
  attempts?: number;
  retryDelayMs?: number;
  progressIntervalMs?: number;
}

interface Active {
  controller: AbortController;
  done: Promise<void>;
}

const partial = (path: string) => `${path}.part`;

/**
 * Downloads and imports (models.md §7): resumable, checksummed, cancellable, with progress on the `models`
 * stream. Each model is a folder under the models folder, which is what the engine's router expects.
 */
export class DownloadService {
  private readonly active = new Map<string, Active>();
  private readonly fetcher: typeof fetch;

  constructor(private readonly o: DownloadServiceOptions) {
    this.fetcher = o.fetch ?? fetch;
  }

  private dirOf(name: string): string {
    return join(this.o.modelsDir, name);
  }

  isActive(rowId: string): boolean {
    return this.active.has(rowId);
  }

  /** Resolves when the model's download has finished or failed; for tests and shutdown. */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.active.values()].map((a) => a.done));
  }

  async freeBytes(): Promise<number> {
    await mkdir(this.o.modelsDir, { recursive: true });
    const s = await statfs(this.o.modelsDir);
    return Number(s.bavail) * Number(s.bsize);
  }

  /** Starts (or resumes) a download of one catalogue model onto this node. Returns once it is under way. */
  async start(input: {
    repo: string;
    files: string[];
    mmproj?: string;
    embedding: boolean;
    keepLoaded: boolean;
    by: string | null;
  }): Promise<ModelRow> {
    const listing = await this.o.catalogue.models(input.repo);
    const wanted = new Set(input.files);
    const model = listing.find(
      (m) => m.files.length === wanted.size && m.files.every((f) => wanted.has(f.path)),
    );
    if (!model) {
      throw new ApiError(
        "not_found",
        `${input.repo} has no model made of exactly those files. List its models first and pass the files of one of them.`,
      );
    }
    const mmproj = input.mmproj ? this.projector(listing, input.mmproj) : model.mmproj;
    const name = safeModelName(model.name);

    const existing = this.o.store.findModel(this.o.nodeId, name);
    if (existing && existing.state !== "failed") {
      throw new ApiError(
        "conflict",
        `This node already has a model called ${name}. Remove it first to download it again.`,
      );
    }
    if (existing && this.active.has(existing.id)) {
      throw new ApiError("conflict", `${name} is already downloading.`);
    }

    const total = model.files.reduce((s, f) => s + f.bytes, 0) + (mmproj?.bytes ?? 0);
    const have = await this.bytesOnDisk(name);
    const free = await this.freeBytes();
    // Keep a margin so a download never fills the disk the node runs from.
    const needed = Math.max(0, total - have);
    if (needed + 2 * 1024 ** 3 > free) {
      throw new ApiError(
        "quota_exceeded",
        `${name} needs ${formatBytes(needed)} more disk space; ${formatBytes(free)} is free on this node. Free some space or choose a smaller quantisation.`,
      );
    }

    const details: ModelDetails = {
      files: model.files.map((f) => basename(f.path)),
      mmproj: mmproj ? basename(mmproj.path) : undefined,
      sha256: Object.fromEntries(
        [...model.files, ...(mmproj ? [mmproj] : [])].flatMap((f) =>
          f.sha256 ? [[basename(f.path), f.sha256]] : [],
        ),
      ),
      quantisation: model.quantisation,
      repo: input.repo,
    };
    const row =
      existing ??
      this.o.store.insertModel({
        nodeId: this.o.nodeId,
        name,
        source: `hf:${input.repo}`,
        bytes: total,
        contextLength: 0,
        capabilities: {
          vision: Boolean(mmproj),
          tools: false,
          reasoning: false,
          ...(input.embedding ? { embedding: true } : {}),
        },
        state: "downloading",
        keepLoaded: input.keepLoaded || input.embedding,
        addedBy: input.by,
        details,
      });
    if (existing) this.o.store.updateModel(existing.id, { state: "downloading", bytes: total, details });

    const controller = new AbortController();
    const done = this.run(row.id, model, mmproj, input.repo, controller.signal, input.by).finally(() =>
      this.active.delete(row.id),
    );
    this.active.set(row.id, { controller, done });
    return this.o.store.getModel(row.id) as ModelRow;
  }

  private projector(listing: CatalogueModel[], path: string) {
    const found = listing.flatMap((m) => (m.mmproj ? [m.mmproj] : [])).find((p) => p.path === path);
    if (!found) throw new ApiError("not_found", `The repository has no vision projector at ${path}.`);
    return found;
  }

  private async bytesOnDisk(name: string): Promise<number> {
    try {
      let sum = 0;
      for (const f of await readdir(this.dirOf(name))) sum += (await stat(join(this.dirOf(name), f))).size;
      return sum;
    } catch {
      return 0;
    }
  }

  /** Picks up downloads a restart interrupted; the partial files are continued, not started over. */
  async resumeInterrupted(): Promise<void> {
    for (const row of this.o.store.listModels()) {
      if (
        !row.capabilities.embedding ||
        row.nodeId !== this.o.nodeId ||
        row.state !== "downloading" ||
        this.active.has(row.id) ||
        !row.details.repo
      )
        continue;
      const repo = row.details.repo;
      try {
        const listing = await this.o.catalogue.models(repo);
        const model = listing.find(
          (m) => m.files.map((f) => basename(f.path)).join("|") === row.details.files.join("|"),
        );
        if (!model) throw new Error("The repository no longer lists that model.");
        const mmproj = model.mmproj;
        const controller = new AbortController();
        const done = this.run(row.id, model, mmproj, repo, controller.signal, row.addedBy).finally(() =>
          this.active.delete(row.id),
        );
        this.active.set(row.id, { controller, done });
      } catch (err) {
        this.o.store.updateModel(row.id, { state: "failed" });
        this.publish({
          type: "download.progress",
          nodeId: row.nodeId,
          modelId: row.id,
          name: row.name,
          receivedBytes: 0,
          totalBytes: row.bytes,
          state: "failed",
          error: (err as Error).message,
        });
      }
    }
  }

  private publish(event: ModelsEvent): void {
    this.o.hub.publish("models", event);
  }

  private async run(
    rowId: string,
    model: CatalogueModel,
    mmproj: CatalogueModel["mmproj"],
    repo: string,
    signal: AbortSignal,
    by: string | null,
  ): Promise<void> {
    const row = this.o.store.getModel(rowId) as ModelRow;
    const dir = this.dirOf(row.name);
    const files = [...model.files, ...(mmproj ? [mmproj] : [])];
    const total = files.reduce((s, f) => s + f.bytes, 0);
    let received = 0;
    let lastPublished = 0;
    const report = (
      state: "downloading" | "verifying" | "ready" | "failed" | "cancelled",
      error?: string,
      force = false,
    ) => {
      const now = Date.now();
      if (!force && now - lastPublished < (this.o.progressIntervalMs ?? 250)) return;
      lastPublished = now;
      this.publish({
        type: "download.progress",
        nodeId: row.nodeId,
        modelId: rowId,
        name: row.name,
        receivedBytes: received,
        totalBytes: total,
        state,
        error,
      });
    };
    try {
      await mkdir(dir, { recursive: true });
      for (const file of files) {
        const target = join(dir, basename(file.path));
        const done = await this.fetchFile(repo, file, target, signal, (n) => {
          received += n;
          report("downloading");
        });
        received += done.alreadyHad;
        report("verifying", undefined, true);
        const digest = await sha256File(target, signal);
        if (file.sha256 && digest !== file.sha256) {
          await rm(target, { force: true });
          throw new ApiError(
            "internal",
            `${basename(file.path)} didn't match the checksum the repository gives (it was ${digest.slice(0, 12)}..., expected ${file.sha256.slice(0, 12)}...). The file was deleted; start the download again.`,
          );
        }
      }
      await this.finish(rowId, dir);
      report("ready", undefined, true);
      const ready = this.o.store.getModel(rowId) as ModelRow;
      this.o.onFinished?.({ row: ready, by, outcome: "success", how: "download" });
    } catch (err) {
      if (signal.aborted) {
        report("cancelled", undefined, true);
        return;
      }
      const message = ApiError.from(err).message;
      this.o.store.updateModel(rowId, { state: "failed" });
      report("failed", message, true);
      this.o.onFinished?.({
        row: this.o.store.getModel(rowId) ?? row,
        by,
        outcome: "failure",
        error: message,
        how: "download",
      });
    }
  }

  /** Downloads one file with a Range request from whatever `.part` file exists. Returns bytes already on disk at the start. */
  private async fetchFile(
    repo: string,
    file: { path: string; bytes: number },
    target: string,
    signal: AbortSignal,
    onBytes: (n: number) => void,
  ): Promise<{ alreadyHad: number }> {
    const part = partial(target);
    const finalSize = await stat(target)
      .then((s) => s.size)
      .catch(() => -1);
    if (finalSize === file.bytes) return { alreadyHad: finalSize };
    const attempts = this.o.attempts ?? 4;
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let have = await stat(part)
        .then((s) => s.size)
        .catch(() => 0);
      if (have > file.bytes) {
        await rm(part, { force: true });
        have = 0;
      }
      try {
        if (have === file.bytes) {
          await rename(part, target);
          return { alreadyHad: have };
        }
        const res = await this.fetcher(this.o.catalogue.fileUrl(repo, file.path), {
          headers: {
            ...(await this.o.catalogue.headers()),
            accept: "*/*",
            ...(have > 0 ? { range: `bytes=${have}-` } : {}),
          },
          signal,
          redirect: "follow",
        });
        if (res.status === 416) {
          await rm(part, { force: true });
          continue;
        }
        if (!res.ok || !res.body) throw new Error(`the server answered ${res.status}`);
        // A server that ignores Range answers 200 with the whole file: start over rather than append.
        const resumed = res.status === 206 && have > 0;
        if (!resumed) have = 0;
        const out = createWriteStream(part, { flags: resumed ? "a" : "w" });
        const reader = res.body.getReader();
        const source = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const { done, value } = await reader.read();
            if (done) controller.close();
            else {
              onBytes(value.length);
              controller.enqueue(value);
            }
          },
          cancel: () => reader.cancel(),
        });
        await pipeline(source, out, { signal });
        const size = (await stat(part)).size;
        if (size !== file.bytes) throw new Error(`the file ended at ${size} of ${file.bytes} bytes`);
        await rename(part, target);
        return { alreadyHad: 0 };
      } catch (err) {
        if (signal.aborted) throw err;
        lastError = err;
        await new Promise((r) => setTimeout(r, (this.o.retryDelayMs ?? 1000) * attempt));
      }
    }
    throw new ApiError(
      "unavailable",
      `Downloading ${basename(file.path)} failed after ${attempts} tries: ${(lastError as Error)?.message ?? "unknown error"}. Start the download again to continue where it stopped.`,
    );
  }

  /** Reads the finished files' metadata and marks the model ready. */
  private async finish(rowId: string, dir: string): Promise<void> {
    const row = this.o.store.getModel(rowId) as ModelRow;
    const info = await readGguf(join(dir, row.details.files[0] as string)).catch((err) => {
      throw new ApiError(
        "invalid_input",
        `${row.name} downloaded but isn't a usable GGUF file: ${(err as Error).message}`,
      );
    });
    const caps = capabilitiesFromTemplate(info.chatTemplate);
    const bytes = await this.bytesOnDisk(row.name);
    this.o.store.updateModel(rowId, {
      state: "ready",
      bytes,
      contextLength: info.contextLength ?? 0,
      capabilities: {
        vision: row.capabilities.vision || Boolean(row.details.mmproj),
        tools: caps.tools,
        reasoning: caps.reasoning,
        ...(row.capabilities.embedding || info.embedding ? { embedding: true } : {}),
      },
      details: {
        ...row.details,
        architecture: info.architecture,
        kvBytesPerToken: info.kvBytesPerToken,
        quantisation: row.details.quantisation ?? quantisationOf(row.details.files[0] ?? ""),
      },
    });
    await this.o.onChanged();
    this.publish({ type: "model.changed", modelId: rowId });
  }

  /** Cancels a download (or removes a failed one) and deletes what was fetched. */
  async cancel(rowId: string): Promise<void> {
    const row = this.o.store.getModel(rowId);
    if (!row || row.nodeId !== this.o.nodeId)
      throw new ApiError("not_found", "That model isn't on this node.");
    if (row.state === "ready")
      throw new ApiError("conflict", `${row.name} has finished downloading. Remove it instead.`);
    const active = this.active.get(rowId);
    if (active) {
      active.controller.abort();
      await active.done;
    }
    await rm(this.dirOf(row.name), { recursive: true, force: true });
    this.o.store.deleteModel(rowId);
    this.publish({ type: "model.changed", modelId: rowId });
  }

  /** Adds a GGUF file (or a folder of shards) that is already on the node. */
  async importPath(input: {
    path: string;
    name?: string;
    move: boolean;
    embedding: boolean;
    keepLoaded: boolean;
    by: string | null;
  }): Promise<ModelRow> {
    const info = await stat(input.path).catch(() => undefined);
    if (!info)
      throw new ApiError("not_found", `There is nothing at ${input.path} on this node. Check the path.`);
    const sources = info.isDirectory()
      ? (await readdir(input.path))
          .filter((f) => f.toLowerCase().endsWith(".gguf"))
          .sort()
          .map((f) => join(input.path, f))
      : [input.path];
    const weights = sources.filter((f) => !basename(f).toLowerCase().includes("mmproj"));
    const projector = sources.find((f) => basename(f).toLowerCase().includes("mmproj"));
    if (weights.length === 0)
      throw new ApiError(
        "invalid_input",
        `${input.path} has no .gguf file. Choose a GGUF model file or a folder that holds one.`,
      );
    const first = weights[0] as string;
    const meta = await readGguf(first).catch((err) => {
      throw new ApiError("invalid_input", `${basename(first)} can't be used: ${(err as Error).message}`);
    });

    const name = safeModelName(input.name ?? basename(first).replace(/-\d{5}-of-\d{5}(?=\.gguf$)/i, ""));
    if (this.o.store.findModel(this.o.nodeId, name)) {
      throw new ApiError(
        "conflict",
        `This node already has a model called ${name}. Choose another name or remove that one first.`,
      );
    }
    const sizes = await Promise.all(
      [...weights, ...(projector ? [projector] : [])].map(async (f) => (await stat(f)).size),
    );
    const total = sizes.reduce((a, b) => a + b, 0);
    const free = await this.freeBytes();
    if (!input.move && total + 2 * 1024 ** 3 > free) {
      throw new ApiError(
        "quota_exceeded",
        `${name} needs ${formatBytes(total)}; ${formatBytes(free)} is free on this node. Free some space, or import with move set.`,
      );
    }
    const caps = capabilitiesFromTemplate(meta.chatTemplate);
    const details: ModelDetails = {
      files: weights.map((f) => basename(f)),
      mmproj: projector ? basename(projector) : undefined,
      quantisation: quantisationOf(basename(first)),
      architecture: meta.architecture,
      kvBytesPerToken: meta.kvBytesPerToken,
    };
    const row = this.o.store.insertModel({
      nodeId: this.o.nodeId,
      name,
      source: `file:${input.path}`,
      bytes: total,
      contextLength: meta.contextLength ?? 0,
      capabilities: {
        vision: Boolean(projector),
        tools: caps.tools,
        reasoning: caps.reasoning,
        ...(input.embedding || meta.embedding ? { embedding: true } : {}),
      },
      state: "downloading",
      keepLoaded: input.keepLoaded || input.embedding || meta.embedding,
      addedBy: input.by,
      details,
    });

    const dir = this.dirOf(name);
    const controller = new AbortController();
    const run = async () => {
      let copied = 0;
      try {
        await mkdir(dir, { recursive: true });
        for (const [i, source] of [...weights, ...(projector ? [projector] : [])].entries()) {
          const target = join(dir, basename(source));
          if (input.move) {
            await rename(source, target).catch(async (err: NodeJS.ErrnoException) => {
              if (err.code !== "EXDEV") throw err;
              await copyFile(source, target);
              await unlink(source);
            });
          } else {
            await copyFile(source, target);
          }
          copied += sizes[i] ?? 0;
          this.publish({
            type: "download.progress",
            nodeId: row.nodeId,
            modelId: row.id,
            name,
            receivedBytes: copied,
            totalBytes: total,
            state: "downloading",
          });
        }
        this.o.store.updateModel(row.id, { state: "ready" });
        await this.o.onChanged();
        this.publish({
          type: "download.progress",
          nodeId: row.nodeId,
          modelId: row.id,
          name,
          receivedBytes: total,
          totalBytes: total,
          state: "ready",
        });
        this.publish({ type: "model.changed", modelId: row.id });
        this.o.onFinished?.({
          row: this.o.store.getModel(row.id) as ModelRow,
          by: input.by,
          outcome: "success",
          how: "import",
        });
      } catch (err) {
        const message = ApiError.from(err).message;
        await rm(dir, { recursive: true, force: true });
        this.o.store.deleteModel(row.id);
        this.publish({
          type: "download.progress",
          nodeId: row.nodeId,
          modelId: row.id,
          name,
          receivedBytes: copied,
          totalBytes: total,
          state: "failed",
          error: message,
        });
        this.o.onFinished?.({ row, by: input.by, outcome: "failure", error: message, how: "import" });
      }
    };
    const done = run().finally(() => this.active.delete(row.id));
    this.active.set(row.id, { controller, done });
    return this.o.store.getModel(row.id) as ModelRow;
  }

  /** Deletes a model's files and row. The caller unloads it first. */
  async remove(rowId: string): Promise<ModelRow> {
    const row = this.o.store.getModel(rowId);
    if (!row) throw new ApiError("not_found", "There is no such model. List models to see what's available.");
    if (this.active.has(rowId)) await this.cancel(rowId);
    else {
      await rm(this.dirOf(row.name), { recursive: true, force: true });
      this.o.store.deleteModel(rowId);
    }
    await this.o.onChanged();
    this.publish({ type: "model.changed", modelId: rowId });
    return row;
  }
}

/** Hashes a file in chunks so a 40 GB model costs no memory. */
export async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    signal?.throwIfAborted();
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}
