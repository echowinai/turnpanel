import { ApiError } from "@turnpanel/api";
import { nodesApprove, nodesJoin, nodesList, nodesRemove, spacesMove } from "@turnpanel/api/tools/nodes";
import type { ToolRegistry } from "../registry/registry.js";
import type { ClusterService } from "./cluster.js";

/** Implements nodes.list, nodes.join, nodes.approve, nodes.remove and spaces.move over the cluster service. */
export function registerNodeTools(registry: ToolRegistry, cluster: ClusterService): void {
  registry.implement(nodesList, async (input) => ({
    items: cluster.nodes(),
    pending: await cluster.pendingJoins(),
    moves: cluster.moves.list(input.moveSpaceId ? { spaceId: input.moveSpaceId } : {}),
    discovered: cluster.discoveredNodes(),
  }));

  registry.implement(nodesJoin, (input, ctx) =>
    cluster.issueInvite(input.role, personOf(ctx.principal.personId)),
  );

  registry.implement(nodesApprove, (input, ctx) =>
    cluster.approve(input.node, personOf(ctx.principal.personId), input.code),
  );

  registry.implement(nodesRemove, (input, ctx) => cluster.removeNode(input.node, ctx.principal));

  registry.implement(spacesMove, (input, ctx) =>
    cluster.moveSpace(
      input.space,
      input.to,
      {
        convertToContainer: input.convertToContainer,
        acknowledgeFolders: input.acknowledgeFolders,
        force: input.force,
      },
      ctx.principal,
    ),
  );
}

function personOf(id: string | undefined): string {
  if (!id) throw new ApiError("unauthenticated", "Sign in first.");
  return id;
}
