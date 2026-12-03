import { ApiError, extensionTools as t } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { ExtensionService } from "./service.js";

export interface ExtensionToolsDeps {
  service: ExtensionService;
}

/** extensions.* tools (extensions.md §5). Who may call each is decided by the broker from the tool definitions. */
export function registerExtensionTools(registry: ToolRegistry, deps: ExtensionToolsDeps): void {
  const { service } = deps;
  const space = (id: string | undefined): string => {
    if (!id) throw new ApiError("invalid_input", "Say which space.");
    return id;
  };

  registry.implement(t.extensionsList, (input, ctx) =>
    service.list(space(ctx.spaceId), input.from, input.query),
  );

  registry.implement(t.extensionsPlan, (input, ctx) => service.plan(space(ctx.spaceId), input.source));

  registry.implement(t.extensionsExport, (input, ctx) =>
    service.export(
      space(ctx.spaceId),
      {
        extensionId: input.extensionId,
        version: input.version,
        name: input.name,
        description: input.description,
        license: input.license,
        resources: input.resources,
      },
      input.saveAs,
    ),
  );

  registry.implement(t.extensionsInstall, async (input, ctx) => {
    const spaceId = space(ctx.spaceId);
    const result = await service.install(
      spaceId,
      input.source,
      {
        include: input.include,
        replaceExisting: input.replaceExisting,
        expectedDigest: input.expectedDigest,
      },
      { personId: ctx.principal.personId },
    );
    ctx.audit({
      action: "extension.installed",
      outcome: "success",
      target: { type: "extension", id: result.extensionId, space: spaceId },
      details: { version: result.version, space: spaceId, resources: result.resourceIds },
    });
    const { resourceIds: _ids, ...output } = result;
    return output;
  });

  registry.implement(t.extensionsUpdate, async (input, ctx) => {
    const spaceId = space(ctx.spaceId);
    const result = await service.update(
      spaceId,
      input.extensionId,
      { source: input.source, replaceExisting: input.replaceExisting, expectedDigest: input.expectedDigest },
      { personId: ctx.principal.personId },
    );
    ctx.audit({
      action: "extension.updated",
      outcome: "success",
      target: { type: "extension", id: result.extensionId, space: spaceId },
      details: {
        version: result.version,
        fromVersion: result.fromVersion,
        space: spaceId,
        resources: [...result.replaced, ...result.added],
        kept: result.kept.map((k) => k.id),
      },
    });
    return result;
  });

  registry.implement(t.extensionsRemove, async (input, ctx) => {
    const spaceId = space(ctx.spaceId);
    const result = await service.remove(spaceId, input.extensionId, { removeModified: input.removeModified });
    ctx.audit({
      action: "extension.removed",
      outcome: "success",
      target: { type: "extension", id: input.extensionId, space: spaceId },
      details: {
        version: result.version,
        space: spaceId,
        resources: result.removed,
        kept: result.kept.map((k) => k.id),
      },
    });
    return { removed: result.removed, kept: result.kept };
  });

  registry.implement(t.extensionsPublish, async (input, ctx) => {
    const result = await service.publish(input.source, { personId: ctx.principal.personId });
    ctx.audit({
      action: "extension.published",
      outcome: "success",
      target: { type: "extension", id: result.extensionId },
      details: { version: result.version, destination: "workspace_catalogue", replaced: result.replaced },
    });
    return result;
  });
}
