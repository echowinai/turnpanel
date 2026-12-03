import { notificationTools } from "@turnpanel/api";
import { type ReactNode, useId, useState } from "react";
import { useTool } from "../api/hooks";
import type { ToolInput, ToolOutput } from "../api/tools";
import { Button } from "../design/button";
import {
  Check,
  ErrorBlock,
  Group,
  Outcome,
  Select,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
  Switch,
} from "../design/kit";
import { PRIORITY_WORDS } from "../inbox/notify";
import { AnimatePresence, fold, m, useDisclosureTransition } from "../motion";

const { ANY, NOTIFICATION_PRIORITIES, NOTIFICATION_TYPES, PRIORITY_DEFAULTS } = notificationTools;
type Priority = notificationTools.NotificationPriority;
type Rule = notificationTools.NotificationRule;
type Kind = notificationTools.NotificationKindView;
type Prefs = ToolOutput<"notifications.preferences.get">;

/** The preferences write, as the page's one mutation hands it down. */
export interface PrefsSetter {
  mutate: (input: ToolInput<"notifications.preferences.set">) => void;
  isPending: boolean;
  error: Error | null;
}

/** Each group's heading in Settings (notifications.md §2). */
const GROUP_WORDS: Record<notificationTools.NotificationType, string> = {
  needs_you: "Needs you",
  job_finished: "Jobs",
  automation_failed: "Automations",
  mention: "Mentions",
  agent: "From harnesses",
  access: "Access",
  integration: "Connections",
  system: "TurnPanel",
  security: "Security",
};

const PRIORITY_HINTS: Record<Priority, string> = {
  info: "Finished work and updates",
  important: "Failures and things to look at soon",
  urgent: "Jobs waiting for you and critical health",
};

const ruleAt = (rules: readonly Rule[], kind: string, priority: Priority | typeof ANY) =>
  rules.find((r) => r.kind === kind && r.priority === priority);

type Delivery = Pick<Rule, "enabled" | "push" | "email">;

/** What a priority does for every kind without a choice of its own. */
function priorityDelivery(rules: readonly Rule[], priority: Priority): Delivery {
  return (
    ruleAt(rules, ANY, priority) ??
    ruleAt(rules, ANY, ANY) ?? { enabled: true, ...PRIORITY_DEFAULTS[priority] }
  );
}

/** What a kind does at its usual priority: its own choice, else the priority's. */
const kindDelivery = (rules: readonly Rule[], kind: Kind): Delivery =>
  ruleAt(rules, kind.id, ANY) ?? priorityDelivery(rules, kind.priority);

/** A switch with its channel's word beside it, as each column of a row. */
function Channel({ word, children }: { word: string; children: ReactNode }) {
  return (
    <span className="flex items-center gap-2 text-micro text-ink-subtle">
      {word}
      {children}
    </span>
  );
}

/** Push and email for one rule. Email is off and fixed while it can't be sent; security email is always on. */
function Channels({
  name,
  value,
  prefs,
  security = false,
  disabled,
  onChange,
}: {
  name: string;
  value: Delivery;
  prefs: Prefs;
  security?: boolean;
  disabled: boolean;
  onChange: (change: { push?: boolean; email?: boolean }) => void;
}) {
  const noEmail = prefs.emailUnavailable !== null;
  return (
    <>
      <Channel word="Push">
        <Switch
          label={`${name}: push`}
          checked={value.enabled && value.push}
          disabled={disabled || !value.enabled}
          onCheckedChange={(v) => onChange({ push: v })}
        />
      </Channel>
      <Channel word="Email">
        <Switch
          label={`${name}: email`}
          checked={!noEmail && (security || (value.enabled && value.email))}
          disabled={disabled || noEmail || security || !value.enabled}
          onCheckedChange={(v) => onChange({ email: v })}
        />
      </Channel>
    </>
  );
}

/** "Defaults by priority": what info, important and urgent do for every kind without its own choice. */
export function PriorityDefaults({ prefs, set }: { prefs: Prefs; set: PrefsSetter }) {
  return (
    <Group
      title="Defaults by priority"
      note={prefs.emailUnavailable ?? "Everything that is on shows in your inbox. These add push and email."}
    >
      <SettingsList label="Defaults by priority">
        {NOTIFICATION_PRIORITIES.map((p) => (
          <SettingRow key={p} label={PRIORITY_WORDS[p]} hint={PRIORITY_HINTS[p]}>
            <div className="flex items-center gap-4">
              <Channels
                name={PRIORITY_WORDS[p]}
                value={ruleAt(prefs.rules, ANY, p) ?? { enabled: true, ...PRIORITY_DEFAULTS[p] }}
                prefs={prefs}
                disabled={set.isPending}
                onChange={(change) => set.mutate({ rule: { kind: ANY, priority: p, ...change } })}
              />
            </div>
          </SettingRow>
        ))}
      </SettingsList>
    </Group>
  );
}

/** The kind's choices for one priority, and adding one: "when an automation failure comes as urgent, email me". */
function KindMore({ kind, prefs, set, id }: { kind: Kind; prefs: Prefs; set: PrefsSetter; id: string }) {
  const overrides = NOTIFICATION_PRIORITIES.flatMap((p) => {
    const r = ruleAt(prefs.rules, kind.id, p);
    return r ? [r] : [];
  });
  const free = (["urgent", "important", "info"] as const).filter((p) => !ruleAt(prefs.rules, kind.id, p));
  const [priority, setPriority] = useState<Priority>(free[0] ?? "urgent");
  const chosen = free.includes(priority as (typeof free)[number]) ? priority : free[0];
  const [push, setPush] = useState<boolean>(PRIORITY_DEFAULTS[chosen ?? "urgent"].push);
  const [email, setEmail] = useState<boolean>(PRIORITY_DEFAULTS[chosen ?? "urgent"].email);
  const security = kind.group === "security";
  const own = ruleAt(prefs.rules, kind.id, ANY);
  return (
    <div id={id} className="flex flex-col gap-3 px-4 pb-4">
      {overrides.length > 0 ? (
        <ul aria-label={`${kind.label}: rules by priority`} className="flex flex-col gap-1">
          {overrides.map((r) => {
            const p = r.priority as Priority;
            const name = `${kind.label} when ${PRIORITY_WORDS[p].toLowerCase()}`;
            return (
              <li
                key={p}
                className="flex min-h-10 flex-wrap items-center gap-4 rounded-sm bg-sheet px-3 py-1"
              >
                <span className="min-w-0 flex-1 text-ui text-ink">
                  When {PRIORITY_WORDS[p].toLowerCase()}
                </span>
                <Channels
                  name={name}
                  value={r}
                  prefs={prefs}
                  security={security}
                  disabled={set.isPending}
                  onChange={(change) => set.mutate({ rule: { kind: kind.id, priority: p, ...change } })}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove: ${name}`}
                  disabled={set.isPending}
                  onClick={() => set.mutate({ clear: { kind: kind.id, priority: p } })}
                >
                  Remove
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {chosen ? (
        <div className="flex flex-wrap items-center gap-4">
          <span className="text-ui text-ink-muted">When it comes as</span>
          <Select<Priority>
            size="sm"
            width="w-36"
            label={`${kind.label}: priority for a new rule`}
            value={chosen}
            onValueChange={(v) => {
              setPriority(v);
              setPush(PRIORITY_DEFAULTS[v].push);
              setEmail(PRIORITY_DEFAULTS[v].email);
            }}
            options={free.map((p) => ({ value: p, label: PRIORITY_WORDS[p] }))}
          />
          <Check label="Push" checked={push} onCheckedChange={setPush} />
          <Check
            label="Email"
            checked={prefs.emailUnavailable === null && (security || email)}
            disabled={prefs.emailUnavailable !== null || security}
            onCheckedChange={setEmail}
          />
          <Button
            size="sm"
            variant="neutral"
            disabled={set.isPending}
            onClick={() =>
              set.mutate({
                rule: {
                  kind: kind.id,
                  priority: chosen,
                  enabled: true,
                  push,
                  ...(security || prefs.emailUnavailable !== null ? {} : { email }),
                },
              })
            }
          >
            Add rule
          </Button>
        </div>
      ) : null}
      {own ? (
        <Button
          size="sm"
          variant="ghost"
          className="self-start"
          disabled={set.isPending}
          onClick={() => set.mutate({ clear: { kind: kind.id, priority: ANY } })}
        >
          Reset to defaults
        </Button>
      ) : null}
    </div>
  );
}

function KindRow({ kind, prefs, set }: { kind: Kind; prefs: Prefs; set: PrefsSetter }) {
  const [open, setOpen] = useState(false);
  const transition = useDisclosureTransition();
  const moreId = useId();
  const value = kindDelivery(prefs.rules, kind);
  const slug = kind.custom ? kind.id.split(":").slice(2).join(":") : null;
  return (
    <div data-kind={kind.id} className="flex flex-col">
      <SettingRow
        label={kind.label}
        hint={
          <>
            Usually {PRIORITY_WORDS[kind.priority].toLowerCase()}
            {slug ? <span className="font-mono">, {slug}</span> : null}
          </>
        }
      >
        <div className="flex flex-wrap items-center gap-4">
          <Channel word="On">
            <Switch
              label={`${kind.label}: on`}
              checked={value.enabled}
              disabled={set.isPending}
              onCheckedChange={(v) => set.mutate({ rule: { kind: kind.id, priority: ANY, enabled: v } })}
            />
          </Channel>
          <Channels
            name={kind.label}
            value={value}
            prefs={prefs}
            security={kind.group === "security"}
            disabled={set.isPending}
            onChange={(change) => set.mutate({ rule: { kind: kind.id, priority: ANY, ...change } })}
          />
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={open}
            aria-controls={open ? moreId : undefined}
            aria-label={`More for ${kind.label}`}
            onClick={() => setOpen((o) => !o)}
          >
            More
          </Button>
        </div>
      </SettingRow>
      <AnimatePresence initial={false}>
        {open ? (
          <m.div
            key="more"
            initial="closed"
            animate="open"
            exit="closed"
            variants={fold}
            transition={transition}
            className="overflow-hidden"
          >
            <KindMore kind={kind} prefs={prefs} set={set} id={moreId} />
          </m.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

/** "Kinds": every kind the person can choose about, TurnPanel's own by group, then each space's custom ones. */
export function KindRules({ prefs, set }: { prefs: Prefs; set: PrefsSetter }) {
  const kinds = useTool("notifications.kinds", {}, { staleTime: 60_000 });
  const spaces = useTool("spaces.list", {}, { retry: false });
  const names = new Map((spaces.data?.items ?? []).map((s) => [s.id, s.name]));
  const items = kinds.data?.items ?? [];
  const sections: { key: string; title: string; kinds: Kind[] }[] = [];
  for (const group of NOTIFICATION_TYPES) {
    const inGroup = items.filter((k) => !k.custom && k.group === group);
    if (inGroup.length > 0) sections.push({ key: group, title: GROUP_WORDS[group], kinds: inGroup });
  }
  const customSpaces = [...new Set(items.filter((k) => k.custom).map((k) => k.spaceId ?? ""))];
  for (const spaceId of customSpaces) {
    const name = names.get(spaceId);
    sections.push({
      key: `custom:${spaceId}`,
      title: name ? `From agents in ${name}` : "From agents in another space",
      kinds: items.filter((k) => k.custom && (k.spaceId ?? "") === spaceId),
    });
  }
  return (
    <Group
      title="Kinds"
      note="Turn a kind off to stop it entirely, or choose push and email for it. More sets a rule for one priority."
    >
      {kinds.isPending ? (
        <SettingsSkeleton label="Loading kinds" rows={6} />
      ) : kinds.isError ? (
        <ErrorBlock error={kinds.error} onRetry={() => void kinds.refetch()} />
      ) : (
        sections.map((section) => (
          <section key={section.key} aria-label={section.title} className="flex flex-col gap-2">
            <h3 className="text-ui font-semibold text-ink-subtle">{section.title}</h3>
            <SettingsList label={section.title}>
              {section.kinds.map((k) => (
                <KindRow key={k.id} kind={k} prefs={prefs} set={set} />
              ))}
            </SettingsList>
          </section>
        ))
      )}
      <Outcome error={set.error} />
    </Group>
  );
}
