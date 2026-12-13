import { ApiError, type DirectorWorkItem, directorTools, type Principal } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import { overview } from "./overview.js";
import type { DirectorService } from "./service.js";

function personOf(p: Principal): string {
  if (!p.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return p.personId;
}

/** The person's own Director tools (director.md section 10). The broker has already allowed the person. */
export function registerDirectorTools(
  registry: ToolRegistry,
  director: DirectorService,
  work: (personId: string, limit: number) => DirectorWorkItem[] = () => [],
): void {
  registry.implement(directorTools.directorOverview, (input, ctx) =>
    overview(ctx, input.limit, input.spaceId),
  );
  registry.implement(directorTools.directorWork, (input, ctx) => ({
    items: work(personOf(ctx.principal), input.limit),
  }));
  registry.implement(directorTools.directorGet, async (_input, ctx) => {
    const person = personOf(ctx.principal);
    // The month's spend is checked whenever it is shown too (director.md section 8).
    await director.checkBudget(person).catch(() => {});
    return director.status(person);
  });
  registry.implement(directorTools.directorEnable, (_input, ctx) => director.enable(personOf(ctx.principal)));
  registry.implement(directorTools.directorPrepare, (_input, ctx) =>
    director.prepare(personOf(ctx.principal)),
  );
  registry.implement(directorTools.directorSetupRestart, (_input, ctx) =>
    director.restartSetup(personOf(ctx.principal)),
  );
  registry.implement(directorTools.directorDisable, (_input, ctx) =>
    director.disable(personOf(ctx.principal)),
  );
  registry.implement(directorTools.directorPause, (_input, ctx) => director.pause(personOf(ctx.principal)));
  registry.implement(directorTools.directorResume, (_input, ctx) => director.resume(personOf(ctx.principal)));
  registry.implement(directorTools.directorReset, (_input, ctx) => director.reset(personOf(ctx.principal)));
  registry.implement(directorTools.directorSettingsSet, (input, ctx) =>
    director.setSettings(personOf(ctx.principal), input),
  );
  registry.implement(directorTools.directorConfirm, (input, ctx) => {
    // Only the person decides, never their Director (director.md section 4.1); the tool's rule says so too.
    if (ctx.principal.caller !== "session")
      throw new ApiError("forbidden", "Only you can allow or deny what your Director asks, in TurnPanel.");
    return director.confirm(personOf(ctx.principal), input);
  });
}
