import { tmpdir } from "node:os";
import { ApiError, filesPageLink, fileTools } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { SpaceFiles } from "./space-files.js";

export interface FileToolsDeps {
  files: SpaceFiles;
  /** Opens a host file with the computer's own app. Without it, regular files receive the remote response. */
  openLocally?(hostPath: string): Promise<void>;
  /** Where a file copied out of a VM to be opened goes. */
  tmpDir?: string;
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
    const spaceId = ctx.spaceId as string;
    const result = await files.transfer(ctx.principal, spaceId, input.from, input.to, input.operation);
    ctx.audit({
      action: input.operation === "copy" ? "file.copied" : "file.moved",
      outcome: "success",
      target: { type: "file", name: result.to, space: spaceId },
      details: { from: result.from, size: result.size },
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
