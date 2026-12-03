import { createHmac } from "node:crypto";
import type { AuditRecordInput } from "@turnpanel/api";
import { keyOf, type NodeKey } from "./cipher.js";
import type { PersonSecrets } from "./person-secrets.js";
import type { SecretRow, SpaceSecrets } from "./store.js";
import type { WorkspaceSecrets } from "./workspace-secrets.js";

export interface DeliveryRequest {
  spaceId: string;
  /** The person the job or run works for; their personal secrets apply. */
  ownerId: string;
  jobId?: string;
  runId?: string;
  /** A person's terminal in the space's VM, which gets what their jobs get (secrets.md §2). */
  terminalId?: string;
}

export interface DeliveredFile {
  path: string;
  content: string;
  /** Always 0600, owned by the job owner's Linux user (vm-networking.md §4). */
  mode: 0o600;
}

/** What the egress proxy needs to apply one proxied secret. Holds the real value: internal, never an API output. */
export interface ProxyBinding {
  secretId: string;
  name: string;
  hosts: string[];
  header?: { name: string; template: string };
  placeholder: string;
  /** The variable the process sees the placeholder in, when the secret uses placeholder delivery. */
  placeholderEnv?: string;
  value: string;
}

export interface Delivery {
  /** Plain variables and env-mode secrets, plus placeholders for proxied secrets. */
  env: Record<string, string>;
  files: DeliveredFile[];
  proxy: ProxyBinding[];
  /** For the job's redactor (redact.ts): every real value that was delivered in any way. */
  redact: { name: string; value: string }[];
}

export interface SecretDeliveryDeps {
  stores: SpaceSecrets;
  workspace?: WorkspaceSecrets;
  /** The person's own secrets for every space (secrets.md §1). */
  person?: PersonSecrets;
  /** Placeholders are derived from this, so they are stable and unguessable without storing them. */
  nodeKey: NodeKey;
  audit: { record(input: AuditRecordInput): unknown };
}

interface Candidate {
  rank: number; // 4 personal in the space, 3 personal everywhere, 2 space, 1 workspace
  scope: "personal" | "personal_workspace" | "space" | "workspace";
  id: string;
  name: string;
  binding: SecretRow["binding"];
  reveal(): string;
  touch(): void;
}

/**
 * Works out what a job or run gets (secrets.md §1, vm-networking.md §4): the person's secrets in the space first,
 * then theirs for every space, then the space's, then workspace secrets an admin made available to the space, the
 * most specific winning per name. Called by the job launcher; nothing here returns a value to an API caller.
 */
export class SecretDelivery {
  constructor(private readonly deps: SecretDeliveryDeps) {}

  /** The stable stand-in the process sees for a proxied secret in this space. */
  placeholderFor(spaceId: string, secretId: string): string {
    const mac = createHmac("sha256", keyOf(this.deps.nodeKey))
      .update(`placeholder:${spaceId}:${secretId}`)
      .digest("hex");
    return `tp_ph_${mac.slice(0, 40)}`;
  }

  /** The secrets that would reach a job of this person in this space, the most specific per name. */
  private candidates(spaceId: string, ownerId: string): Candidate[] {
    const { stores, workspace, person } = this.deps;
    const secrets = stores.secrets(spaceId);

    const best = new Map<string, Candidate>();
    const offer = (c: Candidate) => {
      const current = best.get(c.name);
      if (!current || c.rank > current.rank) best.set(c.name, c);
    };
    for (const row of secrets.list()) {
      if (row.scope === "person" && row.userId !== ownerId) continue;
      offer({
        rank: row.scope === "person" ? 4 : 2,
        scope: row.scope === "person" ? "personal" : "space",
        id: row.id,
        name: row.name,
        binding: row.binding,
        reveal: () => secrets.reveal(row.id),
        touch: () => secrets.touch(row.id),
      });
    }
    for (const row of person?.list(ownerId) ?? []) {
      offer({
        rank: 3,
        scope: "personal_workspace",
        id: row.id,
        name: row.name,
        binding: row.binding,
        reveal: () => person?.reveal(row.id) ?? "",
        touch: () => person?.touch(row.id),
      });
    }
    for (const row of workspace?.list() ?? []) {
      if (!row.spaceIds.includes(spaceId)) continue;
      offer({
        rank: 1,
        scope: "workspace",
        id: row.id,
        name: row.name,
        binding: row.binding,
        reveal: () => workspace?.reveal(row.name) ?? "",
        touch: () => workspace?.touch(row.id),
      });
    }
    return [...best.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The variables a job of this person would see for its environment and placeholder secrets, each set to a
   * placeholder and never a value, so an API-key harness's status check can see that a key is there.
   */
  keyEnv(spaceId: string, ownerId: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const c of this.candidates(spaceId, ownerId)) {
      const b = c.binding;
      const name = b.mode === "env" ? b.env : b.mode === "proxy" ? b.placeholderEnv : undefined;
      if (name) env[name] = this.placeholderFor(spaceId, c.id);
    }
    return env;
  }

  /** Current native GitHub secret, using the same precedence as all other delivery. Internal only. */
  githubToken(spaceId: string, ownerId: string): { secretId: string; value: string } | undefined {
    const candidate = this.candidates(spaceId, ownerId)
      .filter((c) => c.binding.mode === "env" && c.binding.env === "GH_TOKEN")
      .at(-1);
    if (!candidate) return undefined;
    candidate.touch();
    return { secretId: candidate.id, value: candidate.reveal() };
  }

  /**
   * The values a process of this person (or the space) would be given, for hiding them in output read again later
   * (a service a previous server started, services.md). Nothing is delivered, touched or audited.
   */
  redactions(spaceId: string, ownerId: string): { name: string; value: string }[] {
    return this.candidates(spaceId, ownerId)
      .filter((c) => c.binding.mode !== "broker")
      .map((c) => ({ name: c.name, value: c.reveal() }));
  }

  deliver(req: DeliveryRequest): Delivery {
    const { stores } = this.deps;
    const env: Record<string, string> = {};
    // Plain variables first: a secret that wants the same variable name replaces them.
    const vars = stores.vars(req.spaceId).list();
    for (const v of vars) if (v.scope === "space") env[v.name] = v.value;
    for (const v of vars) if (v.scope === "person" && v.userId === req.ownerId) env[v.name] = v.value;

    const files: DeliveredFile[] = [];
    const proxy: ProxyBinding[] = [];
    const redact: { name: string; value: string }[] = [];

    for (const c of this.candidates(req.spaceId, req.ownerId)) {
      const b = c.binding;
      // Broker-only secrets never enter the VM (vm-networking.md §4).
      if (b.mode === "broker") continue;
      const value = c.reveal();
      redact.push({ name: c.name, value });
      if (b.mode === "env") {
        env[b.env] = value;
      } else if (b.mode === "file") {
        files.push({ path: b.path, content: value, mode: 0o600 });
      } else {
        const placeholder = this.placeholderFor(req.spaceId, c.id);
        proxy.push({
          secretId: c.id,
          name: c.name,
          hosts: b.hosts,
          ...(b.header ? { header: b.header } : {}),
          placeholder,
          ...(b.placeholderEnv ? { placeholderEnv: b.placeholderEnv } : {}),
          value,
        });
        if (b.placeholderEnv) env[b.placeholderEnv] = placeholder;
      }
      c.touch();
      this.deps.audit.record({
        actor: req.jobId
          ? { type: "job", id: req.jobId, person: req.ownerId, via: "job" }
          : req.runId
            ? { type: "run", id: req.runId, person: req.ownerId, via: "run" }
            : req.terminalId
              ? { type: "person", id: req.ownerId, via: "session" }
              : { type: "system", id: "system" },
        action: "secret.delivered",
        outcome: "success",
        target: { type: "secret", id: c.id, name: c.name, space: req.spaceId },
        context: {
          space: req.spaceId,
          ...(req.jobId ? { job: req.jobId } : {}),
          ...(req.runId ? { run: req.runId } : {}),
        },
        details: { mode: b.mode, scope: c.scope, ...(req.terminalId ? { to: "terminal" } : {}) },
      });
    }
    return { env, files, proxy, redact };
  }
}
