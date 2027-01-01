import { migrationTools } from "@turnpanel/api";
import type { ToolRegistry } from "../../registry/registry.js";
import type { MigrationService } from "./service.js";

/** space.migrate.plan, space.migrate and space.migrations.* (space-migration.md §8). */
export function registerMigrationTools(registry: ToolRegistry, service: MigrationService): void {
  registry.implement(migrationTools.spaceMigratePlan, (input, ctx) =>
    service.plan(ctx.spaceId as string, input, ctx.principal.personId as string),
  );
  registry.implement(migrationTools.spaceMigrate, (input, ctx) =>
    service.start(ctx.spaceId as string, input, ctx.principal),
  );
  registry.implement(migrationTools.spaceMigrationsGet, (input, ctx) => {
    service.requireControl(input.migrationId, ctx.principal);
    return service.get(input.migrationId);
  });
  registry.implement(migrationTools.spaceMigrationsCancel, (input, ctx) => {
    service.requireControl(input.migrationId, ctx.principal);
    return service.cancel(input.migrationId);
  });
  registry.implement(migrationTools.spaceMigrationsRetry, (input, ctx) => {
    service.requireControl(input.migrationId, ctx.principal);
    return service.retry(input.migrationId);
  });
}
