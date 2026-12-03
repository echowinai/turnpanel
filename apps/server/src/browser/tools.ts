import { ApiError } from "@turnpanel/api";
import * as browserTools from "@turnpanel/api/tools/browser";
import type { CallContext, ToolRegistry } from "../registry/registry.js";
import type { BrowserActor, BrowserService } from "./service.js";

export interface BrowserToolsDeps {
  /** The space's browser session, created on first use. */
  service(spaceId: string): BrowserService;
}

function spaceOf(ctx: CallContext): string {
  if (!ctx.spaceId) throw new ApiError("invalid_input", "The browser belongs to a space. Say which one.");
  return ctx.spaceId;
}

/** Tabs belong to the job or run that opened them (browser.md section 1). */
function actorOf(ctx: CallContext): BrowserActor {
  const p = ctx.principal;
  const owner = p.jobId ?? p.runId;
  if (!owner) {
    throw new ApiError(
      "forbidden",
      "Browser tools run inside a job or a program run, which own the tabs they open.",
    );
  }
  return { owner, ...(p.jobId ? { jobId: p.jobId } : {}), ...(p.personId ? { personId: p.personId } : {}) };
}

export function registerBrowserTools(registry: ToolRegistry, deps: BrowserToolsDeps): void {
  const svc = (ctx: CallContext) => deps.service(spaceOf(ctx));
  const T = browserTools;

  registry.implement(T.browserOpen, (input, ctx) => svc(ctx).open(actorOf(ctx), input));
  registry.implement(T.browserSnapshot, (_i, ctx) => svc(ctx).snapshot(actorOf(ctx)));
  registry.implement(T.browserClick, (input, ctx) =>
    svc(ctx).act(actorOf(ctx), (tab) => tab.click(input.ref, input.doubleClick)),
  );
  registry.implement(T.browserType, (input, ctx) =>
    svc(ctx).act(actorOf(ctx), (tab) =>
      tab.type(input.ref, input.text, { append: input.append, submit: input.submit }),
    ),
  );
  registry.implement(T.browserPressKey, (input, ctx) =>
    svc(ctx).act(actorOf(ctx), (tab) => tab.press(input.key, input.ref)),
  );
  registry.implement(T.browserScroll, (input, ctx) =>
    svc(ctx).act(actorOf(ctx), (tab) => tab.scroll(input.direction, input.pixels, input.ref)),
  );
  registry.implement(T.browserSelectOption, (input, ctx) =>
    svc(ctx).act(actorOf(ctx), (tab) => tab.selectOption(input.ref, input.values)),
  );
  registry.implement(T.browserSetDate, (input, ctx) =>
    svc(ctx).act(actorOf(ctx), (tab) => tab.setDate(input.ref, input.value)),
  );
  registry.implement(T.browserScreenshot, (input, ctx) =>
    svc(ctx).screenshot(actorOf(ctx), input.ref, input.fullPage),
  );
  registry.implement(T.browserTabs, (_i, ctx) => ({
    tabs: svc(ctx).tabsOf(actorOf(ctx)),
    ...svc(ctx).health,
  }));
  registry.implement(T.browserSelectTab, (input, ctx) => svc(ctx).selectTab(actorOf(ctx), input.tabId));
  registry.implement(T.browserCloseTab, (input, ctx) => svc(ctx).closeTab(actorOf(ctx), input.tabId));
  registry.implement(T.browserBack, (_i, ctx) => svc(ctx).back(actorOf(ctx)));
  registry.implement(T.browserOpenFrame, (input, ctx) => svc(ctx).openFrame(actorOf(ctx), input.ref));
  registry.implement(T.browserRequests, (_i, ctx) => svc(ctx).requests(actorOf(ctx)));
  registry.implement(T.browserHandleDialog, (input, ctx) =>
    svc(ctx).handleDialog(actorOf(ctx), input.action === "accept", input.promptText),
  );
  registry.implement(T.browserChooseFiles, (input, ctx) => svc(ctx).chooseFiles(actorOf(ctx), input.paths));
  registry.implement(T.browserDownload, (input, ctx) => svc(ctx).download(actorOf(ctx), input));
  registry.implement(T.browserHandToPerson, (input, ctx) =>
    svc(ctx).handToPerson(actorOf(ctx), input.reason),
  );
  registry.implement(T.browserPageTools, (_i, ctx) => svc(ctx).pageTools(actorOf(ctx)));
  registry.implement(T.browserCallPageTool, (input, ctx) => svc(ctx).callPageTool(actorOf(ctx), input));
  registry.implement(T.browserClearData, async (input, ctx) => {
    const p = ctx.principal;
    await svc(ctx).clearData(
      { ...(p.personId ? { personId: p.personId } : {}), ...(p.jobId ? { jobId: p.jobId } : {}) },
      input.scope,
      input.origin,
    );
    return { cleared: input.scope, ...(input.origin ? { origin: input.origin } : {}) };
  });
  registry.implement(T.browserSites, async (_i, ctx) => ({
    sites: (await svc(ctx).sites()).map((s) => ({ domain: s.domain, cookies: s.cookies })),
  }));
  registry.implement(T.browserCdp, async (input, ctx) => ({
    result: await svc(ctx).cdp(actorOf(ctx), input.method, input.params),
  }));
  registry.implement(T.browserCdpEvents, (input, ctx) => svc(ctx).cdpEvents(actorOf(ctx), input.domains));
}
