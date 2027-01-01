import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { ApiError, filesPageLink, fileTools, type Principal } from "@turnpanel/api";
import type { Decision } from "../broker/broker.js";
import type { CallRequest, ToolRegistry } from "../registry/registry.js";
import type { SpaceFiles } from "./space-files.js";

export interface FileToolsDeps {
  files: SpaceFiles;
  /** Whether the caller may write to another space (as the broker decides `files.write` there). */
  mayWriteSpace?(principal: Principal, spaceId: string, path: string): Decision;
  /** Why a destination space cannot accept files (archived, missing), or undefined when writable. */
  targetProblem?(spaceId: string): { code: "not_found" | "conflict"; message: string } | undefined;
  /** Whether a space lives on another node in the cluster rather than this node. */
  isRemoteSpace?(spaceId: string): boolean;
  /** Routed tool dispatch for transferring files into a space hosted on another node. */
  route?(req: CallRequest): Promise<unknown>;
  /** Opens a host file with the computer's own app. Without it, regular files receive the remote response. */
  openLocally?(hostPath: string): Promise<void>;
  /** Where a file copied out of a VM to be opened goes. */
  tmpDir?: string;
}

/** Compute SHA-256 of a file read through routed `files.read` chunks. */
async function hashRemoteFile(
  route: (req: CallRequest) => Promise<unknown>,
  principal: Principal,
  space: string,
  path: string,
): Promise<{ size: number; sha256: string }> {
  const hash = createHash("sha256");
  let offset = 0;
  let size = 0;
  while (true) {
    const part = (await route({
      principal,
      tool: "files.read",
      space,
      input: { path, offset, length: fileTools.FILE_READ_MAX_BYTES },
    })) as { encoding: "utf8" | "base64"; content: string; size: number; more: boolean };
    size = part.size;
    const bytes = Buffer.from(part.content, part.encoding === "base64" ? "base64" : "utf8");
    if (bytes.length > 0) hash.update(bytes);
    offset += bytes.length;
    if (!part.more || bytes.length === 0) break;
  }
  return { size, sha256: hash.digest("hex") };
}

/** Transfer a regular file from this node's space to a space homed on another node via routed file tools. */
async function transferToRemote(
  deps: FileToolsDeps,
  principal: Principal,
  sourceSpace: string,
  targetSpace: string,
  input: { from: string; to: string; operation: "copy" | "move"; makeDirs: boolean; reuseIdentical: boolean },
): Promise<{ from: string; to: string; size: number; toSpace: string; reused?: boolean }> {
  const route = deps.route;
  if (!route) throw new ApiError("unavailable", "Cross-node file transfer is not available on this node.");
  const loc = await deps.files.identify(principal, sourceSpace, input.from);
  if (loc.kind === "missing") throw new ApiError("not_found", `${input.from} doesn't exist.`);
  if (loc.kind === "folder") {
    throw new ApiError(
      "invalid_input",
      "Moving or copying a folder across nodes isn't available. Transfer its files individually.",
    );
  }
  const first = await deps.files.read(principal, sourceSpace, loc.path, {
    offset: 0,
    length: Math.min(fileTools.FILE_UPLOAD_CHUNK_BYTES, fileTools.FILE_READ_MAX_BYTES),
  });
  const totalSize = first.size;
  if (totalSize > fileTools.FILE_UPLOAD_MAX_BYTES) {
    throw new ApiError("quota_exceeded", fileTools.FILE_UPLOAD_LIMIT_MESSAGE);
  }

  const checkReuse = async (): Promise<boolean> => {
    if (input.operation !== "copy" || !input.reuseIdentical) return false;
    const remoteLoc = (await route({
      principal,
      tool: "files.resolve",
      space: targetSpace,
      input: { path: input.to },
    })) as { kind: "file" | "folder" | "missing"; path: string };
    if (remoteLoc.kind !== "file") return false;
    const localHash = createHash("sha256");
    let offset = 0;
    while (offset < totalSize) {
      const part =
        offset === 0
          ? first
          : await deps.files.read(principal, sourceSpace, loc.path, {
              offset,
              length: fileTools.FILE_READ_MAX_BYTES,
            });
      const bytes = Buffer.from(part.content, part.encoding === "base64" ? "base64" : "utf8");
      if (bytes.length > 0) localHash.update(bytes);
      offset += bytes.length;
      if (!part.more || bytes.length === 0) break;
    }
    const remote = await hashRemoteFile(route, principal, targetSpace, remoteLoc.path);
    return remote.size === totalSize && remote.sha256 === localHash.digest("hex");
  };

  let writtenPath = input.to;
  try {
    if (totalSize <= fileTools.FILE_WRITE_MAX_BYTES) {
      const chunks: Buffer[] = [];
      let offset = 0;
      while (offset < totalSize) {
        const part =
          offset === 0
            ? first
            : await deps.files.read(principal, sourceSpace, loc.path, {
                offset,
                length: fileTools.FILE_READ_MAX_BYTES,
              });
        const bytes = Buffer.from(part.content, part.encoding === "base64" ? "base64" : "utf8");
        if (bytes.length === 0) {
          throw new ApiError("conflict", `${loc.path} changed while it was being copied.`);
        }
        chunks.push(bytes);
        offset += bytes.length;
      }
      const res = (await route({
        principal,
        tool: "files.write",
        space: targetSpace,
        input: {
          path: input.to,
          content: Buffer.concat(chunks).toString("base64"),
          encoding: "base64",
          makeDirs: input.makeDirs,
          ifAbsent: true,
        },
      })) as { path: string };
      writtenPath = res.path;
    } else {
      const uploadId = `transfer-${randomUUID()}`;
      try {
        let offset = 0;
        while (offset < totalSize) {
          const length = Math.min(fileTools.FILE_UPLOAD_CHUNK_BYTES, totalSize - offset);
          const part =
            offset === 0 &&
            length === Buffer.from(first.content, first.encoding === "base64" ? "base64" : "utf8").length
              ? first
              : await deps.files.read(principal, sourceSpace, loc.path, { offset, length });
          const bytes = Buffer.from(part.content, part.encoding === "base64" ? "base64" : "utf8");
          if (bytes.length === 0) {
            throw new ApiError("conflict", `${loc.path} changed while it was being copied.`);
          }
          await route({
            principal,
            tool: "files.write",
            space: targetSpace,
            input: {
              path: input.to,
              content: bytes.toString("base64"),
              encoding: "base64",
              makeDirs: input.makeDirs,
              ifAbsent: true,
              upload: { id: uploadId, size: totalSize, offset, action: "chunk" },
            },
          });
          offset += bytes.length;
        }
        const res = (await route({
          principal,
          tool: "files.write",
          space: targetSpace,
          input: {
            path: input.to,
            encoding: "base64",
            makeDirs: input.makeDirs,
            ifAbsent: true,
            upload: { id: uploadId, size: totalSize, offset: totalSize, action: "finish" },
          },
        })) as { path: string };
        writtenPath = res.path;
      } catch (error) {
        await route({
          principal,
          tool: "files.write",
          space: targetSpace,
          input: {
            path: input.to,
            encoding: "base64",
            makeDirs: input.makeDirs,
            ifAbsent: true,
            upload: { id: uploadId, size: totalSize, offset: 0, action: "cancel" },
          },
        }).catch(() => undefined);
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof ApiError && error.code === "conflict" && (await checkReuse())) {
      return { from: loc.path, to: input.to, size: totalSize, toSpace: targetSpace, reused: true };
    }
    throw error;
  }

  if (input.operation === "move") {
    try {
      await deps.files.write(principal, sourceSpace, {
        path: loc.path,
        encoding: "utf8",
        makeDirs: false,
        delete: true,
      });
    } catch {
      throw new ApiError(
        "conflict",
        `The copy was made at ${writtenPath}, but ${loc.path} could not be removed.`,
      );
    }
  }
  return { from: loc.path, to: writtenPath, size: totalSize, toSpace: targetSpace };
}

export function registerFileTools(registry: ToolRegistry, deps: FileToolsDeps): void {
  const { files } = deps;

  registry.implement(fileTools.filesList, async (input, ctx) => ({
    path: files.location(ctx.principal, ctx.spaceId as string, input.path),
    entries: await files.list(
      ctx.principal,
      ctx.spaceId as string,
      input.path,
      ctx.principal.caller !== "session",
    ),
  }));

  registry.implement(fileTools.filesRead, (input, ctx) =>
    files.read(ctx.principal, ctx.spaceId as string, input.path, {
      offset: input.offset,
      length: input.length,
      attachmentSnapshot: input.attachmentSnapshot === true,
      agentHints: ctx.principal.caller !== "session",
    }),
  );

  registry.implement(fileTools.filesResolve, (input, ctx) =>
    files.identify(ctx.principal, ctx.spaceId as string, input.path),
  );

  registry.implement(fileTools.filesOpen, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const location = await files.identify(ctx.principal, spaceId, input.path);
    if (location.kind === "folder") {
      const link = filesPageLink(spaceId, { path: location.path });
      return { opened: false, reason: "folder" as const, link };
    }
    if (location.kind === "missing") throw new ApiError("not_found", "This file or folder no longer exists.");
    // Only a person whose browser is on this very computer sees an app open on it; anyone else downloads.
    if (ctx.principal.origin !== "local" || !deps.openLocally) {
      // Still checks the path and the person's access, so a refusal reads the same either way.
      await files.read(ctx.principal, ctx.spaceId as string, input.path, { offset: 0, length: 1 });
      return { opened: false, reason: "remote" as const };
    }
    const hostPath = await files.hostCopy(
      ctx.principal,
      ctx.spaceId as string,
      input.path,
      deps.tmpDir ?? tmpdir(),
    );
    await deps.openLocally(hostPath);
    return { opened: true };
  });

  registry.implement(fileTools.filesWrite, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    if (input.upload)
      return files.upload(ctx.principal, spaceId, { ...input, upload: input.upload }, (path, size) => {
        ctx.audit({
          action: "file.written",
          outcome: "success",
          target: { type: "file", name: path, space: spaceId },
          details: { size },
        });
      });
    const result = await files.write(ctx.principal, spaceId, input);
    ctx.audit({
      action: result.deleted ? "file.deleted" : "file.written",
      outcome: "success",
      target: { type: "file", name: result.path, space: spaceId },
      ...(result.deleted ? {} : { details: { size: result.size } }),
    });
    return { path: result.path, size: result.size };
  });

  registry.implement(fileTools.filesTransfer, async (input, ctx) => {
    const sourceSpace = ctx.spaceId as string;
    const targetSpace = input.toSpace ?? sourceSpace;
    const crossSpace = targetSpace !== sourceSpace;
    if (input.toSpace !== undefined) {
      if (!deps.mayWriteSpace) {
        throw new ApiError("forbidden", "Cross-space file transfer is not enabled here.");
      }
      const decision = deps.mayWriteSpace(ctx.principal, targetSpace, input.to);
      if (!decision.allowed) throw new ApiError(decision.code, decision.message);
      if (crossSpace) {
        const problem = deps.targetProblem?.(targetSpace);
        if (problem) throw new ApiError(problem.code, problem.message);
      }
    }
    const result =
      crossSpace && deps.isRemoteSpace?.(targetSpace)
        ? await transferToRemote(deps, ctx.principal, sourceSpace, targetSpace, input)
        : await files.transfer(ctx.principal, sourceSpace, input.from, input.to, input.operation, {
            toSpace: targetSpace,
            makeDirs: input.makeDirs,
            reuseIdentical: input.reuseIdentical,
          });
    ctx.audit({
      action: input.operation === "copy" ? "file.copied" : "file.moved",
      outcome: "success",
      target: { type: "file", name: result.to, space: targetSpace },
      details: {
        from: result.from,
        ...(crossSpace ? { fromSpace: sourceSpace } : {}),
        size: result.size,
        ...(result.reused ? { reused: true } : {}),
      },
    });
    return result;
  });

  registry.implement(fileTools.filesMkdir, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const path = await files.mkdir(ctx.principal, spaceId, input.path);
    ctx.audit({
      action: "folder.created",
      outcome: "success",
      target: { type: "file", name: path, space: spaceId },
    });
    return { path };
  });
}
