import { createHash } from "node:crypto";
import {
  ApiError,
  exposedTo,
  newId,
  type Principal,
  type SpaceRole,
  toolAnnotations,
  integrationTools as tools,
} from "@turnpanel/api";
import { ownToolApp } from "../apps/own-tools.js";
import type { CallContext, DynamicTool, ToolRegistry } from "../registry/registry.js";
import type { SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";

interface GrantRow {
  id: string;
  source_space: string;
  destination_space: string;
  policy: string | null;
}

type Policy = tools.SpaceToolPolicy;

function linkedName(grant: string, tool: string): string {
  const digest = createHash("sha256").update(grant).update(":").update(tool).digest("hex").slice(0, 16);
  const operation = tool.slice(tool.lastIndexOf(".") + 1).slice(0, 32);
  return `spaceLink.${operation}.${digest}`;
}

export function registerSpaceGrants(
  registry: ToolRegistry,
  db: Database,
  spaces: SpaceStore,
  spaceRole: (person: string, space: string) => SpaceRole | undefined,
) {
  function space(id: string) {
    const record = spaces.get(id);
    if (!record || record.archivedAt) throw new ApiError("not_found", "This space is unavailable.");
    return record;
  }

  function principalFor(destination: string, id: string, tool?: string): Principal {
    return {
      caller: "run",
      origin: "internal",
      spaces: [destination],
      runId: id,
      spaceGrant: { id, tool },
    };
  }

  function available(destination: string) {
    return registry
      .visibleTo(principalFor(destination, "catalogue"), destination)
      .filter((tool) => ownToolApp(tool.name) && tool.scope === "space");
  }

  function validate(destination: string, policy: Policy): Policy {
    if (policy.mode === "all") return policy;
    const names = new Set(available(destination).map((t) => t.name));
    if (policy.tools.some((name) => !names.has(name))) {
      throw new ApiError("invalid_input", "Select tools that the destination space currently exposes.");
    }
    return { mode: "selected", tools: [...new Set(policy.tools)] };
  }

  function policyOf(row: GrantRow): Policy | null {
    return row.policy === null ? null : tools.spaceToolPolicy.parse(JSON.parse(row.policy));
  }

  function info(row: GrantRow) {
    const source = spaces.get(row.source_space);
    const destination = spaces.get(row.destination_space);
    return {
      id: row.id,
      source: { id: row.source_space, name: source?.name ?? row.source_space },
      destination: { id: row.destination_space, name: destination?.name ?? row.destination_space },
      policy: policyOf(row),
    };
  }

  registry.implement(tools.integrationsLinkSpace, (input, ctx) => {
    const person = ctx.principal.personId;
    const role = person ? spaceRole(person, input.spaceId) : undefined;
    if (!role) throw new ApiError("not_found", "Choose a destination space you belong to.");
    if (input.policy && role !== "admin") {
      throw new ApiError("forbidden", "Only a destination admin can approve the tools.");
    }
    const source = space(ctx.spaceId as string);
    const destination = space(input.spaceId);
    if (source.id === destination.id) throw new ApiError("invalid_input", "Choose a different space.");
    if (source.homeNodeId !== destination.homeNodeId) {
      throw new ApiError("unavailable", "Linked spaces must be on the same machine.");
    }
    const policy = input.policy ? validate(destination.id, input.policy) : null;
    const row = {
      id: newId("integration"),
      source_space: source.id,
      destination_space: destination.id,
      policy: policy === null ? null : JSON.stringify(policy),
    };
    const result = db.run(
      "insert into space_tool_grants values (?, ?, ?, ?) on conflict(source_space, destination_space) do nothing",
      [row.id, row.source_space, row.destination_space, row.policy],
    );
    if (!result.changes) throw new ApiError("conflict", "These spaces already have a tool grant or request.");
    return info(row);
  });

  registry.implement(tools.integrationsSpaceGrants, (_input, ctx) => {
    const here = ctx.spaceId as string;
    return {
      items: db
        .all<GrantRow>("select * from space_tool_grants where source_space = ? or destination_space = ?", [
          here,
          here,
        ])
        .map(info),
      tools: available(here).map(({ name, description }) => ({ name, description })),
    };
  });

  registry.implement(tools.integrationsSetSpaceGrant, (input, ctx) => {
    const row = db.get<GrantRow>("select * from space_tool_grants where id = ?", [input.id]);
    const here = ctx.spaceId;
    if (!row || (row.source_space !== here && row.destination_space !== here)) {
      throw new ApiError("not_found", "There is no such tool grant in this space.");
    }
    if (!input.policy) {
      db.run("delete from space_tool_grants where id = ?", [row.id]);
    } else {
      if (row.destination_space !== here) {
        throw new ApiError("forbidden", "Only the destination space can approve tools.");
      }
      const policy = validate(row.destination_space, input.policy);
      db.run("update space_tool_grants set policy = ? where id = ?", [JSON.stringify(policy), row.id]);
    }
    return { ok: true as const };
  });

  function grantedTools(row: GrantRow, source: string) {
    const policy = policyOf(row);
    if (!policy) return [];
    const from = spaces.get(source);
    const destination = spaces.get(row.destination_space);
    if (
      !from ||
      from.archivedAt ||
      !destination ||
      destination.archivedAt ||
      destination.homeNodeId !== from.homeNodeId
    )
      return [];
    return available(destination.id).filter((t) => policy.mode === "all" || policy.tools.includes(t.name));
  }

  registry.implementDynamic({
    list(principal, source) {
      if (principal.spaceGrant || (principal.caller !== "job" && principal.caller !== "run")) return [];
      const rows = db.all<GrantRow>(
        "select * from space_tool_grants where source_space = ? and policy is not null",
        [source],
      );
      return rows.flatMap((row) =>
        grantedTools(row, source).map(
          (tool): DynamicTool => ({
            ...tool,
            name: linkedName(row.id, tool.name),
            exposure: exposedTo("job", "run"),
            annotations: toolAnnotations(tool),
            auditContext: { grant: row.id, remoteTool: tool.name, destination: row.destination_space },
          }),
        ),
      );
    },
    async call(tool, input, ctx: CallContext) {
      const { grant, remoteTool } = tool.auditContext as { grant: string; remoteTool: string };
      const source = ctx.spaceId as string;
      const row = db.get<GrantRow>("select * from space_tool_grants where id = ? and source_space = ?", [
        grant,
        source,
      ]);
      if (!row || !grantedTools(row, source).some((t) => t.name === remoteTool)) {
        throw new ApiError("forbidden", "The destination has not granted access to this tool.");
      }
      return registry.call({
        principal: { ...principalFor(row.destination_space, row.id, remoteTool), jobId: ctx.principal.jobId },
        space: row.destination_space,
        tool: remoteTool,
        input,
        requestId: ctx.requestId,
      });
    },
  });
}
