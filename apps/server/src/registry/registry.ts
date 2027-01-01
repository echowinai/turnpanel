import {
  type AnyTool,
  ApiError,
  type AuditRecordInput,
  directorRuleFor,
  findTool,
  newId,
  type Principal,
  reachableByDirector,
  TOOLS,
} from "@turnpanel/api";
import type { z } from "zod";
import type { Broker } from "../broker/broker.js";
import {
  confirmSummary,
  type DirectorConfirmHook,
  directorHandoff,
  inputHash,
  type PermissionAsk,
} from "./director-rule.js";

/** The only writer of the audit log, as the broker sees it (audit.md §4). */
export interface AuditRecorder {
  record(input: AuditRecordInput): unknown;
}

export interface CallContext {
  /** Only on the exact confirmed root call. */
  confirmedDirectly?: boolean;
  /** That confirmation's request id. */
  confirmRequestId?: string;
  onSpaceCreated?: (id: string) => void;
  principal: Principal;
  /** The space a space tool acts on; undefined for workspace tools. */
  spaceId: string | undefined;
  requestId: string;
  /** Record an action-specific event (space.created, job.started…) alongside tool.called. */
  audit(input: Omit<AuditRecordInput, "actor"> & { actor?: AuditRecordInput["actor"] }): void;
  /** Call another tool as the same principal, through the broker. */
  call(name: string, input: unknown, spaceId?: string): Promise<unknown>;
}

export type Handler<T extends AnyTool = AnyTool> = (
  input: z.infer<T["input"]>,
  ctx: CallContext,
) => Promise<z.infer<T["output"]>> | z.infer<T["output"]>;

export interface CallRequest {
  nested?: boolean;
  /** Local migration only. Bind the staging id in the creation transaction before boot. */
  onSpaceCreated?: (id: string) => void;
  principal: Principal;
  tool: string;
  space?: string;
  input: unknown;
  requestId?: string;
  /**
   * Set only by `runConfirmed`: the person allowed this exact Director call (director.md §4.1), so the tool's
   * `confirm` rule is met. Never taken from a request.
   */
  confirmedBy?: string;
}

/** Whether a caller kind's listing includes a tool: its exposure, or for a Director, the Director rule (director.md §4). */
function listedFor(principal: Principal, tool: AnyTool): boolean {
  const caller = principal.caller;
  if (caller === "node" || caller === "system") return false;
  if (caller === "director") return reachableByDirector(tool) && tool.director !== "never";
  return tool.exposure[caller];
}

/** MCP metadata for the path through local space links, so a tool never returns to a space it came from. */
export const LINKED_TOOL_SPACES = "turnpanel/linkedToolSpaces";

/**
 * A tool whose definition exists only while something is connected, such as an integration's MCP
 * tools. `inputJsonSchema` is the schema the remote side gave (the MCP endpoint lists it as is, since
 * a zod round trip would lose it); `auditContext` is recorded with every call, so the audit log names
 * the connection. Never put call content in it. `aliases` are names it had before (a renamed connection's
 * `int.<old>.<tool>`): never listed, but a call by one still reaches the tool, after any tool that has it as its name.
 */
export interface DynamicTool extends AnyTool {
  /** Spaces already traversed by this linked tool, starting with its immediate source. */
  linkedSpaces?: string[];
  inputJsonSchema?: Record<string, unknown>;
  auditContext?: Record<string, unknown>;
  aliases?: string[];
  /** The interactive view the remote tool declares (MCP Apps, `_meta.ui.resourceUri`), a `ui://` address. */
  uiResourceUri?: string;
}

/**
 * Lists and runs dynamic tools (registry.implementDynamic). The registry still validates, asks the
 * broker, records `tool.called` and runs each call exactly as for static tools; the provider only
 * says what exists for this principal in this space and how to run it. `list` must be cheap and
 * synchronous: providers cache what the remote side reported.
 */
export interface DynamicToolProvider {
  list(principal: Principal, spaceId: string): readonly DynamicTool[];
  call(tool: DynamicTool, input: unknown, ctx: CallContext): Promise<unknown>;
  /**
   * A call by a name `list` doesn't offer right now, such as a tool of a connection that is down: the provider may
   * bring it back and return the tool, or throw to say why it can't run now (`unavailable` with a `retryAfter`)
   * rather than let the caller hear that no such tool exists. Undefined when the name isn't the provider's.
   */
  resolve?(principal: Principal, spaceId: string, name: string): Promise<DynamicTool | undefined>;
}

/** Hides an implemented tool from listings where it can't work (web.search with no provider, web.md §2). */
export type ListedWhen = (principal: Principal, spaceId: string | undefined) => boolean;

/**
 * Binds handlers to the tool definitions in packages/api and runs every call
 * the same way, whichever surface it came from: validate, ask the broker,
 * record, run. A tool without a handler answers `unavailable`.
 */
/** A Director's successful call (director.md section 7). */
export type DirectorCallObserver = (call: {
  principal: Principal;
  tool: string;
  spaceId: string | undefined;
  input: unknown;
  result: unknown;
}) => void;

export class ToolRegistry {
  private readonly handlers = new Map<string, Handler>();
  private readonly listedWhen = new Map<string, ListedWhen>();
  private readonly dynamic: DynamicToolProvider[] = [];
  /** Where a handler's unexpected error goes (the node log), whichever surface called the tool. */
  logUnexpected: ((where: string, error: unknown) => void) | undefined;
  private directorConfirm: DirectorConfirmHook | undefined;
  private readonly directorCalls = new Set<DirectorCallObserver>();

  constructor(
    private readonly broker: Broker,
    private readonly audit: AuditRecorder,
    private readonly tools: readonly AnyTool[] = TOOLS,
  ) {}

  implement<T extends AnyTool>(
    tool: T,
    handler: Handler<T>,
    options: { listedWhen?: ListedWhen } = {},
  ): void {
    if (this.handlers.has(tool.name)) throw new Error(`${tool.name} already has a handler`);
    this.handlers.set(tool.name, handler as Handler);
    if (options.listedWhen) this.listedWhen.set(tool.name, options.listedWhen);
  }

  /**
   * Sees each call a Director made that succeeded, so what it created can be marked as its own (director.md
   * section 7). An observer's failure never fails the call.
   */
  observeDirectorCalls(fn: DirectorCallObserver): () => void {
    this.directorCalls.add(fn);
    return () => this.directorCalls.delete(fn);
  }

  /** Lets the Director module record confirmations for `confirm` tools (director.md §4.1). */
  onDirectorConfirm(hook: DirectorConfirmHook): void {
    this.directorConfirm = hook;
  }

  /**
   * Runs a Director call its person allowed (director.md §4.1): the broker decides again, the `confirm` rule is met,
   * and the audit record carries the confirmation's request id.
   */
  runConfirmed(req: Omit<CallRequest, "confirmedBy"> & { confirmRequestId: string }): Promise<unknown> {
    const { confirmRequestId, ...rest } = req;
    return this.call({ ...rest, confirmedBy: confirmRequestId });
  }

  /** Adds a source of tools that come and go (integrations.md §4). Their names must not collide with static tools. */
  implementDynamic(provider: DynamicToolProvider): void {
    this.dynamic.push(provider);
  }

  /**
   * Tools this principal may see in listings (exposed to its caller kind and implemented). With a
   * space, dynamic tools connected in that space are included too, but only those the broker would let it
   * call: their names say what a space has connected.
   */
  visibleTo(principal: Principal, spaceId?: string): AnyTool[] {
    if (principal.caller === "node" || principal.caller === "system") return [];
    const fixed = this.tools.filter(
      (t) =>
        listedFor(principal, t) &&
        this.handlers.has(t.name) &&
        !t.internal &&
        (this.listedWhen.get(t.name)?.(principal, spaceId) ?? true),
    );
    if (!spaceId) return fixed;
    const dynamic = this.dynamicFor(principal, spaceId)
      .map((d) => d.tool)
      .filter((t) => this.broker.decide(principal, t, spaceId, {}).allowed);
    return [...fixed, ...dynamic];
  }

  /** The space a job, run or app credential works in, which its calls and listings imply. */
  impliedSpace(principal: Principal): string | undefined {
    return impliedSpace(principal);
  }

  private dynamicFor(
    principal: Principal,
    spaceId: string,
  ): { tool: DynamicTool; provider: DynamicToolProvider }[] {
    const caller = principal.caller;
    if (caller === "node" || caller === "system") return [];
    return this.dynamic.flatMap((provider) =>
      provider
        .list(principal, spaceId)
        .filter((t) => listedFor(principal, t) && !t.internal)
        .map((tool) => ({ tool, provider })),
    );
  }

  private async resolveDynamic(
    principal: Principal,
    spaceId: string,
    name: string,
  ): Promise<{ tool: DynamicTool; provider: DynamicToolProvider } | undefined> {
    const caller = principal.caller;
    if (caller === "node" || caller === "system") return undefined;
    for (const provider of this.dynamic) {
      const tool = await provider.resolve?.(principal, spaceId, name);
      if (tool && listedFor(principal, tool) && !tool.internal) return { tool, provider };
    }
    return undefined;
  }

  implemented(): string[] {
    return [...this.handlers.keys()].sort();
  }

  async call(req: CallRequest): Promise<unknown> {
    if (req.principal.spaceGrant && !req.principal.spaceGrant.tool) {
      throw new ApiError("forbidden", "A tool catalogue identity cannot dispatch calls.");
    }
    const requestId = req.requestId ?? newId("request");
    let dynamicProvider: DynamicToolProvider | undefined;
    let tool: AnyTool | undefined = findTool(req.tool) ?? this.tools.find((t) => t.name === req.tool);
    if (!tool) {
      const space = req.space ?? impliedSpace(req.principal);
      const offered = space ? this.dynamicFor(req.principal, space) : [];
      const found =
        offered.find((d) => d.tool.name === req.tool) ??
        offered.find((d) => d.tool.aliases?.includes(req.tool));
      tool = found?.tool;
      dynamicProvider = found?.provider;
      if (!found && space) {
        const resolved = await this.resolveDynamic(req.principal, space, req.tool);
        tool = resolved?.tool;
        dynamicProvider = resolved?.provider;
      }
    }
    if (!tool)
      throw new ApiError(
        "not_found",
        `There is no tool called ${req.tool}. List tools to see what's available.`,
      );
    const actor = actorFor(req.principal);
    const spaceId = tool.scope === "space" ? (req.space ?? impliedSpace(req.principal)) : undefined;
    const context = {
      space: spaceId,
      job: req.principal.jobId,
      run: req.principal.runId,
      request: requestId,
    };

    const parsed = tool.input.safeParse(req.input ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const err = new ApiError(
        "invalid_input",
        `The input for ${tool.name} isn't valid: ${issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "check it against the tool's schema"}.`,
        { issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) },
      );
      this.audit.record({
        actor,
        action: "tool.called",
        outcome: "failure",
        reason: "invalid_input",
        target: { type: "tool", name: tool.name },
        context,
      });
      throw err;
    }

    // A workspace tool that targets one space is audited under it, so that space's Activity shows it.
    if (!spaceId && tool.spaceFrom) context.space = tool.spaceFrom(parsed.data);
    const decision = this.broker.decide(req.principal, tool, spaceId, parsed.data);
    if (!decision.allowed) {
      this.audit.record({
        actor,
        action: "access.denied",
        outcome: "denied",
        reason: decision.reason,
        target: { type: "tool", name: tool.name },
        context,
      });
      throw new ApiError(decision.code, decision.message);
    }

    if (
      req.principal.caller === "director" &&
      (!req.confirmedBy || directorRuleFor(tool, parsed.data) === "never")
    ) {
      await this.applyDirectorRule(req.principal, tool, spaceId, parsed.data, actor, context);
    }

    const called = tool;
    const handler: Handler | undefined = dynamicProvider
      ? (input, ctx) => (dynamicProvider as DynamicToolProvider).call(called as DynamicTool, input, ctx)
      : this.handlers.get(tool.name);
    if (!handler) {
      this.audit.record({
        actor,
        action: "tool.called",
        outcome: "failure",
        reason: "unavailable",
        target: { type: "tool", name: tool.name },
        context,
      });
      throw new ApiError("unavailable", `${tool.name} isn't available on this server yet.`);
    }

    const merged = {
      ...auditDetails(tool, parsed.data),
      ...(req.confirmedBy ? { confirmRequestId: req.confirmedBy } : {}),
      ...(dynamicProvider ? (tool as DynamicTool).auditContext : undefined),
    };
    const details = Object.keys(merged).length ? merged : undefined;
    const ctx: CallContext = {
      confirmedDirectly: Boolean(req.confirmedBy && !req.nested && req.principal.caller === "director"),
      ...(req.confirmedBy && !req.nested && req.principal.caller === "director"
        ? { confirmRequestId: req.confirmedBy }
        : {}),
      ...(req.onSpaceCreated ? { onSpaceCreated: req.onSpaceCreated } : {}),
      principal: req.principal,
      spaceId,
      requestId,
      audit: (e) => this.audit.record({ actor, ...e, context: { ...context, ...e.context } }),
      // What a confirmed call does on its own is part of what the person allowed.
      call: (name, input, space) =>
        this.call({
          nested: true,
          principal: req.principal,
          tool: name,
          input,
          space: space ?? spaceId,
          requestId,
          ...(req.confirmedBy ? { confirmedBy: req.confirmedBy } : {}),
        }),
    };

    try {
      const result = await handler(parsed.data, ctx);
      if (req.principal.caller === "director") {
        for (const observe of this.directorCalls) {
          try {
            observe({ principal: req.principal, tool: tool.name, spaceId, input: parsed.data, result });
          } catch {
            // Marking what Director made never undoes the call.
          }
        }
      }
      if (tool.auditSuccess !== false) {
        this.audit.record({
          actor,
          action: "tool.called",
          outcome: "success",
          target: { type: "tool", name: tool.name },
          context,
          details,
        });
      }
      return result;
    } catch (err) {
      const apiErr = ApiError.from(err);
      this.audit.record({
        actor,
        action: "tool.called",
        outcome: "failure",
        reason: apiErr.code,
        target: { type: "tool", name: tool.name },
        context,
        details,
      });
      if (apiErr.code === "internal" && !(err instanceof ApiError)) {
        // Unexpected errors keep their cause for the server log; callers get the plain message.
        apiErr.cause = err;
        this.logUnexpected?.(`the tool ${tool.name}`, err);
      }
      throw apiErr;
    }
  }

  /**
   * A Director's call, once the broker allows it, meets its tool's Director rule (director.md §4): `never` is handed
   * to the person, `confirm` waits for them.
   */
  private async applyDirectorRule(
    principal: Principal,
    tool: AnyTool,
    spaceId: string | undefined,
    input: unknown,
    actor: AuditRecordInput["actor"],
    context: AuditRecordInput["context"],
  ): Promise<void> {
    const rule = directorRuleFor(tool, input);
    if (rule === "allow") return;
    if (rule === "never") {
      const action = directorHandoff(tool.name);
      this.audit.record({
        actor,
        action: "access.denied",
        outcome: "denied",
        reason: "director_never",
        target: { type: "tool", name: tool.name },
        context,
      });
      throw new ApiError(
        "forbidden",
        `${tool.name} is for your person to do themselves, never for a Director. Hand it to them: ${action ? `offer the ${action.id} action as an <action> button or with actions.run` : "tell them what to do in your reply"}.`,
        { reason: "director_never", ...(action ? { action } : {}) },
      );
    }
    // Some calls are checked where they would run, and pinned to what they found, before the person is asked.
    const ready = await this.directorConfirm?.prepare?.({ principal, tool, spaceId, input });
    return this.requestConfirmation(
      principal,
      tool,
      spaceId,
      ready?.input ?? input,
      ready?.summary ?? confirmSummary(tool, input),
      context,
      ready?.permission,
    );
  }

  /** A server-verified capability diff may require review after the initial brokered call. */
  async requestConfirmation(
    principal: Principal,
    tool: AnyTool,
    spaceId: string | undefined,
    input: unknown,
    summary: string,
    context: AuditRecordInput["context"],
    permission?: PermissionAsk,
  ): Promise<never> {
    const actor = actorFor(principal);
    if (!this.directorConfirm) {
      throw new ApiError(
        "unavailable",
        `${tool.name} needs your person to allow it, and that isn't possible here yet.`,
      );
    }
    const hash = inputHash(tool.name, spaceId, input);
    const requestId = await this.directorConfirm.confirm({
      principal,
      tool,
      spaceId,
      input,
      inputHash: hash,
      summary,
      ...(permission ? { permission } : {}),
    });
    this.audit.record({
      actor,
      action: "director.confirm_requested",
      outcome: "success",
      target: { type: "tool", name: tool.name },
      context,
      details: { requestId },
    });
    throw new ApiError(
      "confirmation_pending",
      `${tool.name} waits for your person to allow it. They see a card in your chat; you hear the result when they answer.`,
      { requestId },
    );
  }
}

function impliedSpace(p: Principal): string | undefined {
  if (p.caller === "director") return p.directorSpaceId;
  return Array.isArray(p.spaces) &&
    p.spaces.length === 1 &&
    (p.caller === "job" || p.caller === "run" || p.caller === "app")
    ? p.spaces[0]
    : undefined;
}

function auditDetails(tool: AnyTool, input: unknown): Record<string, unknown> | undefined {
  if (!tool.auditInput?.length || !input || typeof input !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const key of tool.auditInput) {
    const v = (input as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export function actorFor(p: Principal): AuditRecordInput["actor"] {
  const common = { ip: p.ip, userAgent: p.userAgent };
  switch (p.caller) {
    case "key":
      return { type: "key", id: p.keyId ?? "unknown", person: p.personId, via: p.via ?? "key", ...common };
    case "job":
      return { type: "job", id: p.jobId ?? "unknown", person: p.personId, via: "job", ...common };
    case "run":
      return { type: "run", id: p.runId ?? "unknown", person: p.personId, via: p.via ?? "run", ...common };
    case "app":
      return { type: "app", id: p.appId ?? "unknown", person: p.personId, via: "app", ...common };
    case "session":
      return { type: "person", id: p.personId ?? "unknown", via: "session", ...common };
    case "director":
      return {
        type: "person",
        id: p.personId ?? "unknown",
        via: "director",
        ...(p.jobId ? { job: p.jobId } : {}),
        ...common,
      };
    case "node":
      return { type: "node", id: "unknown", via: "node_link" };
    default:
      return { type: "system", id: "system" };
  }
}
