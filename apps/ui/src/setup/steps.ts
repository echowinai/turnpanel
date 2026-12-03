/**
 * The setup journeys (screens.md section 3): one per variant (editions.md section 0), each with only the pages
 * its people need. Every page is a route under /setup/<id>. `headline` and `blurb` are the brand panel's words
 * beside the page; `skipCost` says what skipping a skippable page costs.
 */
export type Variant = "personal" | "server";

interface Words {
  label: string;
  headline: string;
  blurb: string;
  /** Skippable pages only: what leaving it for later costs, in one line. */
  skipCost?: string;
}

interface StepDefinition {
  skippable: boolean;
  personal: Words;
  server: Words;
}

const DEFINITIONS = {
  welcome: {
    skippable: false,
    personal: {
      label: "Welcome",
      headline: "All your agents, in one place.",
      blurb: "Each project in its own sandbox, and room to build your own tools.",
    },
    server: {
      label: "Welcome",
      headline: "An organization for your whole team.",
      blurb: "Sign-in and SSO, every space isolated in a sandbox, and everyone's agents together.",
    },
  },
  owner: {
    skippable: false,
    // Personal has no accounts (decided 2026-10-30): this page is only in the Server journey.
    personal: {
      label: "Admin account",
      headline: "Start with the admin.",
      blurb: "The first account owns this organization.",
    },
    server: {
      label: "Admin account",
      headline: "Start with the admin.",
      blurb: "The first account owns this organization and can invite everyone else.",
    },
  },
  import: {
    skippable: true,
    personal: {
      label: "Bring over v1",
      headline: "Carry over what you built.",
      blurb: "Move your earlier spaces and history across safely.",
      skipCost: "Skipping leaves v1 untouched. You can bring it over later from Settings.",
    },
    server: {
      label: "Bring over v1",
      headline: "Carry over what you built.",
      blurb: "Move your earlier spaces and history across safely.",
      skipCost: "Skipping leaves v1 untouched. You can bring it over later from Settings.",
    },
  },
  machine: {
    skippable: false,
    personal: {
      label: "This computer",
      headline: "Know what this computer can do.",
      blurb: "We check memory and sandbox support so your spaces run well.",
    },
    server: {
      label: "This machine",
      headline: "Know what this machine can do.",
      blurb: "We check memory, disk and virtual machine support so spaces run well.",
    },
  },
  reaching: {
    skippable: true,
    personal: {
      label: "Reaching it",
      headline: "Decide who can reach it.",
      blurb: "Keep it on this computer, or open it up to your phone.",
      skipCost: "Skipping keeps it on this computer only.",
    },
    server: {
      label: "Address and HTTPS",
      headline: "Decide how your team reaches it.",
      blurb: "Your own domain with a certificate, the tunnel, or this network only.",
      skipCost: "Skipping keeps it on this network over plain HTTP, so passkeys will not work yet.",
    },
  },
  email: {
    skippable: true,
    personal: {
      label: "Email",
      headline: "Let TurnPanel send mail.",
      blurb: "Used for sign-in codes and password links.",
      skipCost: "Skipping means invitations become links you share yourself.",
    },
    server: {
      label: "Email",
      headline: "Let TurnPanel send mail.",
      blurb: "Invitations and sign-in codes need an outgoing mail server (SMTP).",
      skipCost: "Skipping means invitations become links you share yourself.",
    },
  },
  agents: {
    skippable: false,
    personal: {
      label: "Your agents",
      headline: "Bring the agents you already use.",
      blurb: "Pick the ones you work with. You can add or remove them any time.",
    },
    server: {
      label: "Agents",
      headline: "Choose the team's agents.",
      blurb: "They are installed in the first space. Each person signs in with their own account.",
    },
  },
  "first-space": {
    skippable: true,
    personal: {
      label: "Your first space",
      headline: "A safe place to work.",
      blurb: "A space holds the files, tools and jobs for one body of work, in its own sandbox.",
      skipCost: "Jobs run in a space. You can make one later with the + in the rail.",
    },
    server: {
      label: "First space",
      headline: "Make the team's first space.",
      blurb: "A space holds the files, tools and jobs for one body of work, isolated in a sandbox.",
      skipCost: "Jobs run in a space. You can make one later with the + in the rail.",
    },
  },
  harnesses: {
    skippable: true,
    personal: {
      label: "Agents",
      headline: "Connect your agents.",
      blurb: "Sign in with the subscriptions you already pay for, or use an API key.",
      skipCost:
        "Jobs need at least one connected agent. You can connect one later from the space's Harnesses page.",
    },
    server: {
      label: "Agents",
      headline: "Connect your agents.",
      blurb:
        "Sign in with the subscriptions you already pay for, or use an API key. Everyone signs in with their own.",
      skipCost:
        "Jobs need at least one connected agent. You can connect one later from the space's Harnesses page.",
    },
  },
  "sign-in": {
    skippable: true,
    personal: {
      label: "Sign in",
      headline: "Sign in to your agents.",
      blurb: "Each agent uses your own account with its maker. TurnPanel never reads your password.",
      skipCost: "Skipping leaves them signed out. The checklist in the app will remind you.",
    },
    server: {
      label: "Sign in",
      headline: "Sign in to your agents.",
      blurb: "Each agent uses your own account with its maker.",
      skipCost: "Skipping leaves them signed out.",
    },
  },
  models: {
    skippable: true,
    personal: {
      label: "Models",
      headline: "Give your agents a model.",
      blurb: "Connect a provider or an inference endpoint you manage.",
      skipCost: "Skipping means pi has no model until you add one in Settings.",
    },
    server: {
      label: "Models",
      headline: "Give your agents a model.",
      blurb: "Connect a provider or an inference endpoint you manage.",
      skipCost: "Skipping means pi has no model until an admin adds one in Settings.",
    },
  },
  invite: {
    skippable: true,
    personal: {
      label: "Invite people",
      headline: "Bring in your people.",
      blurb: "Send invites now, or come back once you are settled in.",
      skipCost: "Skipping is fine: you can still invite people by sharing a link.",
    },
    server: {
      label: "Invite your team",
      headline: "Bring in your team.",
      blurb: "Send invites now, or come back once you are settled in.",
      skipCost: "You can still invite people later by sharing a link.",
    },
  },
  done: {
    skippable: false,
    personal: {
      label: "Ready",
      headline: "You are all set.",
      blurb: "Your organization is ready. The rest is on a short checklist in the app.",
    },
    server: {
      label: "Ready",
      headline: "Your organization is ready.",
      blurb: "A short checklist in the app covers what is left for you as the admin.",
    },
  },
} as const satisfies Record<string, StepDefinition>;

export type StepId = keyof typeof DEFINITIONS;
export type StepStatus = "done" | "skipped" | "todo";

/**
 * The pages a variant walks, in order (Personal has no account page: the app is simply in on this computer); pages that depend on v1 or on the
 * machine are there only when they apply.
 */
export function journeyOf(variant: Variant, facts: { v1Found: boolean }): readonly StepId[] {
  const v1: StepId[] = facts.v1Found ? ["import"] : [];
  return variant === "personal"
    ? ["welcome", ...v1, "agents", "first-space", "sign-in", "models", "done"]
    : [
        "welcome",
        "owner",
        ...v1,
        "machine",
        "reaching",
        "email",
        "first-space",
        "harnesses",
        "invite",
        "done",
      ];
}

/** What the server says the deployment has already decided, for `answeredElsewhere`. */
export interface AnsweredFacts {
  /** Setting keys the server's configuration manages (`settings.get`'s `managed`, config-and-air-gap.md section 1). */
  managed: ReadonlySet<string>;
  /** The owner was made without a password, so not on the owner page: `turnpanel setup --owner-turnpanel` made them. */
  ownerMadeElsewhere: boolean;
  /** Whoever runs the computer looks after the machine (`machine.get`'s `managed`). */
  machineManaged: boolean;
}

/**
 * The pages whose every answer is already given elsewhere, so the journey leaves them out (screens.md section 3.2,
 * decided 2026-11-11 for TurnPanel Cloud, but general: any deployment that manages these gets the same). A page asks
 * here by what it decides, not by who runs the server, so a setting that becomes managed takes its page with it.
 */
const ANSWERED: Partial<Record<StepId, (f: AnsweredFacts) => boolean>> = {
  owner: (f) => f.ownerMadeElsewhere,
  machine: (f) => f.machineManaged,
  // How the team reaches it: your own domain, or the tunnel turned on or off by the deployment.
  reaching: (f) => f.managed.has("public_url") || f.managed.has("tunnel"),
  // How mail goes out: an SMTP server, or a mail transport the deployment chose.
  email: (f) => f.managed.has("smtp_host") || f.managed.has("mail_transport"),
};

export const answeredElsewhere = (id: StepId, facts: AnsweredFacts): boolean =>
  ANSWERED[id]?.(facts) === true;

export const wordsOf = (id: StepId, variant: Variant): Words & { skippable: boolean } => ({
  skippable: DEFINITIONS[id].skippable,
  ...(DEFINITIONS[id][variant] as Words),
});

export const isVariant = (value: unknown): value is Variant => value === "personal" || value === "server";

export const isStepId = (value: string | undefined): value is StepId =>
  value !== undefined && value in DEFINITIONS;

export const setupPath = (id: StepId, search = ""): string => `/setup/${id}${search}`;

/**
 * Before there is an account to save it with (the server keeps a signed-in admin's progress, `onboarding.get`),
 * what was done or skipped is kept in this browser.
 */
const KEY = "turnpanel.setup.steps";
type Marks = Partial<Record<StepId, "done" | "skipped">>;

export function readMarks(): Marks {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Marks) : {};
  } catch {
    return {};
  }
}

export function writeMark(id: StepId, status: "done" | "skipped" | null): Marks {
  const marks = readMarks();
  if (status) marks[id] = status;
  else delete marks[id];
  try {
    window.localStorage.setItem(KEY, JSON.stringify(marks));
  } catch {
    // Private windows can refuse storage; the server's own state still decides where to resume.
  }
  return marks;
}

/**
 * Replaying onboarding, for trying the wizard on a workspace that is already set up: `/setup?replay=1` turns it on
 * for this tab (sessionStorage), every page counts as not done yet, and finishing turns it off. It changes nothing on
 * the server; each page still shows the workspace's real settings. `&variant=personal|server` previews the other
 * journey; it is remembered for the tab too, since the pages' own addresses carry no query.
 */
const REPLAY_KEY = "turnpanel.setup.replay";
const REPLAY_VARIANT_KEY = "turnpanel.setup.replay.variant";

export function readReplay(search: string): Marks | null {
  try {
    const params = new URLSearchParams(search);
    if (params.get("replay") === "1") {
      window.sessionStorage.setItem(REPLAY_KEY, "{}");
      const variant = params.get("variant");
      if (isVariant(variant)) window.sessionStorage.setItem(REPLAY_VARIANT_KEY, variant);
      else window.sessionStorage.removeItem(REPLAY_VARIANT_KEY);
    }
    const raw = window.sessionStorage.getItem(REPLAY_KEY);
    return raw === null ? null : (JSON.parse(raw) as Marks);
  } catch {
    return null;
  }
}

/** The journey a replay was asked to preview, or null for the workspace's own. */
export function readReplayVariant(): Variant | null {
  try {
    const value = window.sessionStorage.getItem(REPLAY_VARIANT_KEY);
    return isVariant(value) ? value : null;
  } catch {
    return null;
  }
}

export function writeReplay(marks: Marks | null): void {
  try {
    if (marks) window.sessionStorage.setItem(REPLAY_KEY, JSON.stringify(marks));
    else {
      window.sessionStorage.removeItem(REPLAY_KEY);
      window.sessionStorage.removeItem(REPLAY_VARIANT_KEY);
    }
  } catch {
    // A tab that refuses storage replays one page at a time; nothing on the server depends on it.
  }
}

/** The agents picked on the agents page, kept for the tab so a reload before the space exists keeps them. */
const PICKED_KEY = "turnpanel.setup.agents";

export function readPicked(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.sessionStorage.getItem(PICKED_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function writePicked(ids: string[]): void {
  try {
    window.sessionStorage.setItem(PICKED_KEY, JSON.stringify(ids));
  } catch {
    // The picks then last until the next page only.
  }
}
