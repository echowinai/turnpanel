import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError } from "@turnpanel/api";
import { z } from "zod";
import type { NodeLinks } from "./links.js";
import { pairingCode } from "./pairing-code.js";

/**
 * Joining is a pairing (cluster.md section 2). An admin on a node in the cluster issues an invite; the
 * new node presents it and asks to join; both screens show the same six words; the admin approves.
 *
 * The invite carries the address and key of the node that issued it, so the new node knows who it is
 * talking to before it sends anything, and carries a one-time token, so only someone holding the invite
 * can ask. Discovery on the local network only proposes nodes; it never grants anything.
 */

export type JoinRole = "voter" | "witness";

export const joinInfo = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80),
  publicKey: z.string().min(1),
  platform: z.string(),
  arch: z.string(),
  capabilities: z.object({
    vm: z.boolean(),
    container: z.boolean().optional(),
    gpu: z.boolean(),
    public: z.boolean(),
  }),
  addresses: z.array(z.string()).max(16),
  /** The new node's own Super Space, kept so its folder keeps its name. */
  superSpaceId: z.string().optional(),
});
export type JoinInfo = z.infer<typeof joinInfo>;

export interface InviteContents {
  v: 1;
  /** The node that issued it. */
  node: string;
  key: string;
  addresses: string[];
  token: string;
}

const INVITE_PREFIX = "tpj1.";

export function encodeInvite(c: InviteContents): string {
  return INVITE_PREFIX + Buffer.from(JSON.stringify(c)).toString("base64url");
}

export function decodeInvite(text: string): InviteContents {
  const trimmed = text.trim();
  try {
    if (!trimmed.startsWith(INVITE_PREFIX)) throw new Error("prefix");
    const c = JSON.parse(
      Buffer.from(trimmed.slice(INVITE_PREFIX.length), "base64url").toString("utf8"),
    ) as InviteContents;
    if (c.v !== 1 || !c.node || !c.key || !c.token || !Array.isArray(c.addresses)) throw new Error("shape");
    return c;
  } catch {
    throw new ApiError(
      "invalid_input",
      "That isn't a TurnPanel join invite. Copy the whole invite from the organization's Nodes page, or run `turnpanel nodes join` on a node already in the cluster.",
    );
  }
}

export interface JoinApproval {
  /** The directory as of the node's admission (RaftNode.exportJoinSnapshot). */
  snapshot: { data: string; index: number; lastTerm: number; term: number; config: unknown };
  /** The workspace data key, base64. It travels only inside the pinned, mutually authenticated connection. */
  dataKey: string;
  role: JoinRole;
  approvedBy: string;
}

export interface PendingJoin {
  id: string;
  info: JoinInfo;
  role: JoinRole;
  code: string;
  nonceA: string;
  nonceB: string;
  requestedAt: string;
  expiresAt: string;
  state: "pending" | "approved" | "denied";
  approval?: JoinApproval;
}

export interface PendingJoinView {
  id: string;
  nodeId: string;
  name: string;
  platform: string;
  arch: string;
  role: JoinRole;
  code: string;
  requestedAt: string;
  expiresAt: string;
}

interface Invite {
  role: JoinRole;
  expiresAt: number;
  createdBy: string;
}

export interface PairingOptions {
  selfId: string;
  selfKey: string;
  links: NodeLinks;
  addresses: () => string[];
  /** Carries out an approval: writes the node into the directory and returns what the new node needs. */
  admit: (join: PendingJoin, approvedBy: string) => Promise<JoinApproval>;
  inviteTtlMs?: number;
  requestTtlMs?: number;
  now?: () => number;
}

export class Pairing {
  private readonly invites = new Map<string, Invite>();
  private readonly requests = new Map<string, PendingJoin>();
  private readonly now: () => number;
  private readonly inviteTtl: number;
  private readonly requestTtl: number;

  constructor(private readonly opts: PairingOptions) {
    this.now = opts.now ?? Date.now;
    this.inviteTtl = opts.inviteTtlMs ?? 15 * 60_000;
    this.requestTtl = opts.requestTtlMs ?? 15 * 60_000;
    opts.links.route("/pair/", (req, res, ctx) => this.onHttp(req, res, ctx.url, ctx.publicKey), {
      allowUnknown: true,
    });
  }

  // ---------------------------------------------------------------------------------------------
  // The admitting side

  /** Issues a single-use invite that expires in 15 minutes. */
  createInvite(role: JoinRole, createdBy: string): { invite: string; expiresAt: string } {
    this.sweep();
    const token = randomBytes(18).toString("base64url");
    const expiresAt = this.now() + this.inviteTtl;
    this.invites.set(token, { role, expiresAt, createdBy });
    return {
      invite: encodeInvite({
        v: 1,
        node: this.opts.selfId,
        key: this.opts.selfKey,
        addresses: this.opts.addresses(),
        token,
      }),
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  pending(): PendingJoinView[] {
    this.sweep();
    return [...this.requests.values()]
      .filter((r) => r.state === "pending")
      .map((r) => ({
        id: r.id,
        nodeId: r.info.id,
        name: r.info.name,
        platform: r.info.platform,
        arch: r.info.arch,
        role: r.role,
        code: r.code,
        requestedAt: r.requestedAt,
        expiresAt: r.expiresAt,
      }));
  }

  has(requestOrNodeId: string): boolean {
    return this.find(requestOrNodeId) !== undefined;
  }

  private find(idOrNode: string): PendingJoin | undefined {
    this.sweep();
    return (
      this.requests.get(idOrNode) ??
      [...this.requests.values()].find((r) => r.info.id === idOrNode && r.state === "pending")
    );
  }

  /**
   * Approves a waiting request. When the admin typed the code they read from the new node, it must
   * match; that is what proves no one sits between the two machines.
   */
  async approve(idOrNode: string, approvedBy: string, code?: string): Promise<PendingJoin> {
    const join = this.find(idOrNode);
    if (join?.state !== "pending") {
      throw new ApiError(
        "not_found",
        "There is no waiting request from that node. It may have expired; make a new invite and run the join again on the new node.",
      );
    }
    if (code !== undefined && normaliseCode(code) !== normaliseCode(join.code)) {
      throw new ApiError(
        "invalid_input",
        "That code doesn't match the one for this request. Check the six words on the new node's screen; if they differ, don't approve it, because someone may be in between.",
      );
    }
    join.approval = await this.opts.admit(join, approvedBy);
    join.state = "approved";
    return join;
  }

  deny(idOrNode: string): void {
    const join = this.find(idOrNode);
    if (join) join.state = "denied";
  }

  private sweep(): void {
    const t = this.now();
    for (const [token, inv] of this.invites) if (inv.expiresAt < t) this.invites.delete(token);
    for (const [id, r] of this.requests) {
      if (
        Date.parse(r.expiresAt) < t ||
        (r.state !== "pending" && Date.parse(r.requestedAt) + this.requestTtl * 4 < t)
      ) {
        this.requests.delete(id);
      }
    }
  }

  private async onHttp(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    key: string | undefined,
  ): Promise<void> {
    const reply = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (!key) return reply(403, { error: "A client certificate is required." });
    if (req.method === "POST" && url.pathname === "/pair/request") {
      const body = JSON.parse(await readBody(req)) as { token?: string; info?: unknown; nonce?: string };
      const info = joinInfo.parse(body.info);
      if (info.publicKey !== key) {
        return reply(403, { error: "The key in the request isn't the key in the certificate." });
      }
      this.sweep();
      const invite = body.token ? this.invites.get(body.token) : undefined;
      if (!invite || !body.nonce) {
        return reply(403, { error: "That invite has expired or was already used. Make a new one." });
      }
      // Single use: a request, even one that is later denied, spends the invite.
      this.invites.delete(body.token as string);
      const nonceA = randomBytes(16).toString("hex");
      const join: PendingJoin = {
        id: randomUUID(),
        info,
        role: invite.role,
        code: pairingCode(this.opts.selfKey, info.publicKey, nonceA, body.nonce),
        nonceA,
        nonceB: body.nonce,
        requestedAt: new Date(this.now()).toISOString(),
        expiresAt: new Date(this.now() + this.requestTtl).toISOString(),
        state: "pending",
      };
      this.requests.set(join.id, join);
      return reply(200, { requestId: join.id, nonce: nonceA, nodeId: this.opts.selfId });
    }
    const status = /^\/pair\/status\/([\w-]+)$/.exec(url.pathname);
    if (req.method === "GET" && status) {
      const join = this.requests.get(status[1] as string);
      if (!join || join.info.publicKey !== key) return reply(404, { error: "No such request." });
      if (Date.parse(join.expiresAt) < this.now() && join.state === "pending")
        return reply(200, { state: "expired" });
      if (join.state === "approved") return reply(200, { state: "approved", approval: join.approval });
      return reply(200, { state: join.state });
    }
    reply(404, { error: "Not found." });
  }
}

function normaliseCode(code: string): string {
  return code
    .toLowerCase()
    .split(/[\s,.-]+/)
    .filter(Boolean)
    .join(" ");
}

function readBody(req: IncomingMessage, limit = 64 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new ApiError("invalid_input", "That request is too large."));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// ---------------------------------------------------------------------------------------------
// The joining side

export interface JoinAttempt {
  /** The six words to compare with the approving admin's screen. */
  code: string;
  requestId: string;
  /** Resolves when the admin approves; rejects when they refuse or it expires. */
  approval(opts?: { pollMs?: number; timeoutMs?: number }): Promise<JoinApproval>;
}

/** Presents an invite to the node that issued it and starts waiting for approval. */
export async function requestToJoin(
  links: NodeLinks,
  invite: InviteContents,
  info: JoinInfo,
  selfKey: string,
): Promise<JoinAttempt> {
  const nonceB = randomBytes(16).toString("hex");
  let target: string | undefined;
  let answer: { status: number; body: Buffer } | undefined;
  let last: unknown;
  for (const address of invite.addresses) {
    try {
      answer = await links.fetch(
        { address, publicKey: invite.key },
        {
          method: "POST",
          path: "/pair/request",
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ token: invite.token, info, nonce: nonceB })),
        },
      );
      target = address;
      break;
    } catch (e) {
      last = e;
    }
  }
  if (!answer || !target) {
    throw new ApiError(
      "unavailable",
      `Couldn't reach the node that issued this invite at ${invite.addresses.join(", ") || "any address"}. Check both machines are on the same network or that the address is open, then try again.${last instanceof Error ? ` (${last.message})` : ""}`,
    );
  }
  const body = JSON.parse(answer.body.toString("utf8")) as {
    requestId?: string;
    nonce?: string;
    error?: string;
  };
  if (answer.status !== 200 || !body.requestId || !body.nonce) {
    throw new ApiError("forbidden", body.error ?? "The invite was refused.");
  }
  const code = pairingCode(invite.key, selfKey, body.nonce, nonceB);
  const requestId = body.requestId;
  const address = target;
  return {
    code,
    requestId,
    async approval(opts = {}) {
      const deadline = Date.now() + (opts.timeoutMs ?? 15 * 60_000);
      while (Date.now() < deadline) {
        const r = await links.fetch(
          { address, publicKey: invite.key },
          { method: "GET", path: `/pair/status/${requestId}` },
        );
        const status = JSON.parse(r.body.toString("utf8")) as { state?: string; approval?: JoinApproval };
        if (status.state === "approved" && status.approval) return status.approval;
        if (status.state === "denied")
          throw new ApiError("forbidden", "An admin refused this node's request to join.");
        if (status.state === "expired")
          throw new ApiError(
            "unavailable",
            "The request expired before an admin approved it. Ask for a new invite.",
          );
        await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 1000));
      }
      throw new ApiError("unavailable", "No admin approved the request in time. Ask for a new invite.");
    },
  };
}
