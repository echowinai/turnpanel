import { ApiError } from "@turnpanel/api";
import type { PackageRequest, PackageState, SpaceRuntime } from "../runtime/types.js";
import { readApkPackages, readEnvFile } from "../secrets/space-env-file.js";

/** Serialize reconciliation and always read the current file after earlier requests finish. */
export function packageRuntime(deps: {
  runtime: Pick<SpaceRuntime, "status" | "agent"> | undefined;
  path: (id: string) => string;
  offline: (id: string) => boolean;
  host: (id: string) => boolean;
  legacy: (id: string) => void;
}) {
  const pending = new Map<string, Promise<unknown>>();
  return (
    id: string,
    action: PackageRequest["action"],
    query?: string,
  ): Promise<PackageState | undefined> => {
    const run = async () => {
      if (deps.host(id)) {
        if (action === "inspect") return;
        throw new ApiError(
          "unavailable",
          "System packages require an isolated space. The host is unchanged.",
        );
      }
      const runtime = deps.runtime;
      if (runtime?.status(id) !== "running") return;
      const agent = runtime.agent(id);
      if (!agent.packages || !(await agent.hello()).capabilities.includes("env.packages")) {
        if (action === "sync" && !deps.offline(id)) deps.legacy(id);
        return;
      }
      return agent.packages({
        action,
        offline: deps.offline(id),
        ...(query ? { query } : {}),
        ...(action === "sync" ? { packages: readApkPackages(readEnvFile(deps.path(id))) } : {}),
      });
    };
    const next = (pending.get(id) ?? Promise.resolve()).then(run, run);
    pending.set(id, next);
    return next.finally(() => {
      if (pending.get(id) === next) pending.delete(id);
    });
  };
}
