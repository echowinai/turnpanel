import {
  ArrowTopRightOnSquareIcon,
  ChatBubbleLeftEllipsisIcon,
  CheckCircleIcon,
  ClipboardDocumentListIcon,
  NoSymbolIcon,
} from "@heroicons/react/24/outline";
import {
  type ElicitationAction,
  type ElicitationField,
  elicitationDefaults,
  elicitationFields,
  openableElicitationUrl,
  validateElicitation,
} from "@turnpanel/api";
import { useId, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { Button, field } from "../design/button";
import { Check, Outcome, Select } from "../design/kit";
import { CARD, type Responder, whoWords } from "./Approvals";
import { QuietLine } from "./QuietLine";
import type { Item } from "./transcript";

type Elicitation = Extract<Item, { type: "elicitation" }>;

function desktopScopes(item: Elicitation, fields: ElicitationField[]) {
  return (
    item.mode === "form" &&
    item.server === "desktop" &&
    !item.terminalSessionId &&
    fields.length === 2 &&
    fields.every((f) => f.type === "boolean") &&
    fields.some((f) => f.name === "allow") &&
    fields.some((f) => f.name === "rememberForJob")
  );
}

function singleChoice(item: Elicitation, fields = elicitationFields(item.requestedSchema)) {
  if (desktopScopes(item, fields)) return fields.find((f) => f.name === "allow");
  const field = fields[0];
  if (item.mode !== "form" || item.terminalSessionId || fields.length !== 1 || field?.type !== "boolean")
    return undefined;
  return field;
}

/** What the request panel's eyebrow calls an elicitation. */
export function elicitationLabel(item: Elicitation): string {
  const choice = singleChoice(item);
  if (choice) return choice.name === "allow" ? "Permission request" : "Question";
  return item.mode === "url" ? "Page to open" : "Details requested";
}

/** A sent form's values in a line: "People: 3, Notes: by the window". */
function summary(fields: readonly ElicitationField[], content: Record<string, unknown> | undefined): string {
  if (!content) return "";
  const label = (name: string) => fields.find((f) => f.name === name)?.label ?? name;
  const option = (name: string, value: unknown) => {
    const f = fields.find((x) => x.name === name);
    const options = f && (f.type === "enum" || f.type === "multi_enum") ? f.options : undefined;
    const one = (v: unknown) => options?.find((o) => o.value === v)?.label ?? String(v);
    if (Array.isArray(value)) return value.map(one).join(", ");
    if (typeof value === "boolean") return value ? "yes" : "no";
    if (value !== null && typeof value === "object") return JSON.stringify(value);
    return one(value);
  };
  return Object.entries(content)
    .map(([k, v]) => `${label(k)}: ${option(k, v)}`)
    .join("; ");
}

/** The quiet line an answered elicitation leaves in the chat. */
function Resolved({ item, responder }: { item: Elicitation; responder: Responder }) {
  const fields = useMemo(() => elicitationFields(item.requestedSchema), [item.requestedSchema]);
  const r = item.resolved;
  if (!r) return null;
  if (r.declined && r.by !== "cancelled") {
    const who = r.by.id === responder.personId ? "You" : "A teammate";
    return (
      <QuietLine icon={ChatBubbleLeftEllipsisIcon}>
        {item.server}: {item.message} {who} replied in the chat instead.
      </QuietLine>
    );
  }
  const words =
    r.action === "accept"
      ? item.terminalSessionId
        ? "Done"
        : item.mode === "url"
          ? "Opened"
          : "Sent"
      : r.action === "decline"
        ? "Declined"
        : "Dismissed";
  const sent = r.action === "accept" && item.mode === "form" ? summary(fields, r.content) : "";
  return (
    <QuietLine
      icon={r.action === "accept" ? CheckCircleIcon : NoSymbolIcon}
      tone={r.action === "accept" ? "done" : "neutral"}
    >
      {item.server}: {item.message} {words} {whoWords(r.by, responder.personId)}
      {sent ? `: ${sent}` : "."}
    </QuietLine>
  );
}

/** What the form holds and how an answer goes out, shared by the card in the chat and the panel in the composer's place. */
export function useElicitationAnswer(item: Elicitation, responder: Responder, onDone?: () => void) {
  const fields = useMemo(() => elicitationFields(item.requestedSchema), [item.requestedSchema]);
  const choice = singleChoice(item, fields);
  const [values, setValues] = useState<Record<string, unknown>>(() => elicitationDefaults(fields));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<ElicitationAction | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const formId = useId();
  const answer = async (action: ElicitationAction, content?: Record<string, unknown>) => {
    setPending(action);
    setError(null);
    try {
      await responder.respond({ requestId: item.elicitationId, action, ...(content ? { content } : {}) });
      onDone?.();
    } catch (e) {
      setError(e instanceof Error ? e : new Error("The answer didn't go through. Try again."));
    } finally {
      setPending(null);
    }
  };
  const submit = () => {
    // A terminal handoff has nothing to fill in: I'm done is the answer. A request from before carried one
    // "finished" checkbox, which pressing I'm done ticks.
    if (item.terminalSessionId) {
      void answer(
        "accept",
        Object.fromEntries(fields.filter((f) => f.type === "boolean").map((f) => [f.name, true])),
      );
      return;
    }
    const checked = validateElicitation(fields, values);
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    void answer("accept", checked.content);
  };
  return {
    fields,
    choice,
    desktopScopes: desktopScopes(item, fields),
    values,
    setValue: (name: string, v: unknown) => setValues((prev) => ({ ...prev, [name]: v })),
    errors,
    busy: pending !== null,
    error,
    formId,
    answer,
    submit,
    may: responder.mayAnswer(),
    heading:
      item.title ??
      choice?.label ??
      (item.mode === "url" ? `${item.server} asks you to open a page` : `${item.server} needs some details`),
    url: item.mode === "url" && item.url ? openableElicitationUrl(item.url) : undefined,
  };
}

type AnswerState = ReturnType<typeof useElicitationAnswer>;

/** The message, then the form's fields or the address to open with what opening it means. */
export function ElicitationBody({
  item,
  state,
  well,
}: {
  item: Elicitation;
  state: AnswerState;
  well: string;
}) {
  if (item.terminalSessionId)
    return item.message ? (
      <p className="whitespace-pre-wrap text-body [overflow-wrap:anywhere]">{item.message}</p>
    ) : null;
  return (
    <>
      {item.message ? (
        <p className="whitespace-pre-wrap text-body [overflow-wrap:anywhere]">{item.message}</p>
      ) : null}
      {item.mode === "url" ? (
        <>
          <p className={`rounded-sm p-3 font-mono text-ui break-all ${well}`}>{item.url}</p>
          {state.url ? (
            <p className="text-ui text-ink-muted">
              This opens <strong className="font-semibold text-ink">{state.url.hostname}</strong> in a new
              tab, outside TurnPanel. Continue only if you trust {item.server} and this address.
            </p>
          ) : (
            <p className="text-ui text-ink-muted">
              TurnPanel won't open this address: it isn't a plain web page.
            </p>
          )}
        </>
      ) : state.desktopScopes ? null : state.choice ? (
        <>
          {state.choice.label !== state.heading && state.choice.label !== item.message && (
            <p className="text-ui font-medium [overflow-wrap:anywhere]">{state.choice.label}</p>
          )}
          {state.choice.description && (
            <p className="text-ui text-ink-muted [overflow-wrap:anywhere]">{state.choice.description}</p>
          )}
        </>
      ) : (
        <form
          id={state.formId}
          noValidate
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (state.may && !state.busy) state.submit();
          }}
        >
          {state.fields.map((f) => (
            <FieldInput
              key={f.name}
              field={f}
              value={state.values[f.name]}
              error={state.errors[f.name]}
              disabled={!state.may || state.busy}
              well={well}
              onChange={(v) => state.setValue(f.name, v)}
            />
          ))}
          <p className="text-micro text-ink-subtle">What you enter goes to {item.server}.</p>
        </form>
      )}
    </>
  );
}

/** Decline, Not now (MCP's cancel), and Send or Open, the primary last. */
export function ElicitationActions({
  item,
  state,
  className,
  primaryClassName = "",
}: {
  item: Elicitation;
  state: AnswerState;
  className: string;
  primaryClassName?: string;
}) {
  const { busy, url, choice } = state;
  if (item.terminalSessionId)
    return (
      <TerminalHandoffActions
        terminalSessionId={item.terminalSessionId}
        state={state}
        className={className}
        primaryClassName={primaryClassName}
      />
    );
  return (
    <div className={className}>
      <Button variant="ghost" disabled={busy} onClick={() => void state.answer("cancel")}>
        Not now
      </Button>
      <Button variant="neutral" disabled={busy} onClick={() => void state.answer("decline")}>
        Decline
      </Button>
      {choice ? (
        <>
          {state.desktopScopes && (
            <Button
              variant="neutral"
              disabled={busy}
              onClick={() => void state.answer("accept", { allow: true, rememberForJob: true })}
            >
              Allow for this job
            </Button>
          )}
          {choice.name !== "allow" && (
            <Button
              variant="neutral"
              disabled={busy}
              onClick={() => void state.answer("accept", { [choice.name]: false })}
            >
              No
            </Button>
          )}
          <Button
            variant="primary"
            className={primaryClassName}
            disabled={busy}
            onClick={() => void state.answer("accept", { [choice.name]: true })}
          >
            {choice.name === "allow" ? (item.server === "desktop" ? "Allow for this turn" : "Allow") : "Yes"}
          </Button>
        </>
      ) : item.mode === "url" ? (
        url ? (
          <Button
            variant="primary"
            className={primaryClassName}
            disabled={busy}
            onClick={() => {
              // Opened by the person's own click, never by the server, and with no way back to this page.
              window.open(url.href, "_blank", "noopener,noreferrer");
              void state.answer("accept");
            }}
          >
            Open {url.hostname}
          </Button>
        ) : null
      ) : (
        <Button
          type="submit"
          form={state.formId}
          variant="primary"
          className={primaryClassName}
          disabled={busy}
        >
          Send
        </Button>
      )}
    </div>
  );
}

/**
 * A terminal handed to the person (terminal.handToPerson): open it, do the sensitive part there, then one I'm done.
 * No checkbox to tick first. Can't do it tells the agent they won't.
 */
function TerminalHandoffActions({
  terminalSessionId,
  state,
  className,
  primaryClassName,
}: {
  terminalSessionId: string;
  state: AnswerState;
  className: string;
  primaryClassName: string;
}) {
  const { spaceId } = useParams();
  const navigate = useNavigate();
  const { busy } = state;
  return (
    <div className={className}>
      <Button variant="ghost" disabled={busy} onClick={() => void state.answer("decline")}>
        Can't do it
      </Button>
      {spaceId ? (
        <Button
          variant="neutral"
          onClick={() =>
            navigate(`/spaces/${spaceId}/terminal?session=${encodeURIComponent(terminalSessionId)}`)
          }
        >
          <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-4 shrink-0" />
          Open terminal
        </Button>
      ) : null}
      <Button variant="primary" className={primaryClassName} disabled={busy} onClick={state.submit}>
        <CheckCircleIcon aria-hidden="true" className="size-4 shrink-0" />
        I'm done
      </Button>
    </div>
  );
}

/**
 * An MCP server asking the person for input through the job's harness, or through TurnPanel for an integration
 * (MCP elicitation), as a card in the chat: shown where the request panel isn't (someone else's to answer, or a
 * read-only view). A form is drawn from the server's schema (text, numbers, yes or no, one or several choices) with
 * its defaults, required fields and checks; a link shows the full address and its site before anything opens, since
 * the page is outside TurnPanel. Either way the person can send (or open), decline, or dismiss it.
 */
export function ElicitationCard({ item, responder }: { item: Elicitation; responder: Responder }) {
  const state = useElicitationAnswer(item, responder);
  if (item.resolved) return <Resolved item={item} responder={responder} />;
  return (
    <section aria-label={`${item.server} is asking: ${item.message}`} data-needs-answer className={CARD}>
      <h4 className="flex items-center gap-2 text-ui font-semibold text-warning-ink">
        {item.mode === "url" ? (
          <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-4 shrink-0" />
        ) : (
          <ClipboardDocumentListIcon aria-hidden="true" className="size-4 shrink-0" />
        )}
        <span className="min-w-0 [overflow-wrap:anywhere]">{state.heading}</span>
      </h4>
      <ElicitationBody item={item} state={state} well="bg-sheet" />
      {state.may ? (
        <ElicitationActions
          item={item}
          state={state}
          className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center"
        />
      ) : (
        <p className="text-ui text-ink-muted">
          Waiting for {responder.waitingFor ?? "the job's owner"} to answer.
        </p>
      )}
      {state.error ? <Outcome error={state.error} /> : null}
    </section>
  );
}

/** One field of the form, as the control that suits its type. */
function FieldInput({
  field: f,
  value,
  error,
  disabled,
  well,
  onChange,
}: {
  field: ElicitationField;
  value: unknown;
  error: string | undefined;
  disabled: boolean;
  well: string;
  onChange: (value: unknown) => void;
}) {
  const id = useId();
  const label = `${f.label}${f.required ? "" : " (optional)"}`;
  const hint = error ? (
    <span id={`${id}-hint`} role="alert" className="text-micro text-error-ink">
      {error}
    </span>
  ) : f.description ? (
    <span id={`${id}-hint`} className="text-micro text-ink-subtle">
      {f.description}
    </span>
  ) : null;
  const described = hint ? `${id}-hint` : undefined;

  if (f.type === "boolean") {
    return (
      <div className="flex flex-col gap-1">
        <Check
          label={label}
          checked={value === true}
          onCheckedChange={(v) => onChange(v)}
          disabled={disabled}
        />
        {hint}
      </div>
    );
  }
  if (f.type === "multi_enum") {
    const picked = Array.isArray(value) ? (value as string[]) : [];
    return (
      <fieldset className="flex flex-col gap-2" aria-describedby={described}>
        <legend className="mb-1 text-ui font-medium text-ink-muted">{label}</legend>
        {f.options.map((o) => (
          <Check
            key={o.value}
            label={o.label}
            checked={picked.includes(o.value)}
            onCheckedChange={(on) =>
              onChange(on ? [...picked, o.value] : picked.filter((p) => p !== o.value))
            }
            disabled={disabled}
          />
        ))}
        {hint}
      </fieldset>
    );
  }
  if (f.type === "enum") {
    return (
      <div className="flex flex-col gap-2">
        <span id={`${id}-label`} className="text-ui font-medium text-ink-muted">
          {label}
        </span>
        <Select
          value={typeof value === "string" ? value : ""}
          onValueChange={(v) => onChange(v)}
          options={[...(f.required ? [] : [{ value: "", label: "None" }]), ...f.options]}
          label={f.label}
          disabled={disabled}
        />
        {hint}
      </div>
    );
  }
  const input =
    f.type === "number" || f.type === "integer"
      ? {
          type: "number",
          inputMode: f.type === "integer" ? ("numeric" as const) : ("decimal" as const),
          step: f.type === "integer" ? 1 : "any",
          min: f.minimum,
          max: f.maximum,
        }
      : f.type === "string"
        ? {
            type:
              f.format === "email"
                ? "email"
                : f.format === "uri"
                  ? "url"
                  : f.format === "date"
                    ? "date"
                    : f.format === "date-time"
                      ? "datetime-local"
                      : "text",
            minLength: f.minLength,
            maxLength: f.maxLength,
          }
        : { type: "text" };
  const shown =
    value === undefined || value === null
      ? ""
      : f.type === "json" && typeof value !== "string"
        ? JSON.stringify(value)
        : String(value);
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="text-ui font-medium text-ink-muted">
        {label}
      </label>
      {f.type === "json" ? (
        <textarea
          id={id}
          className={`${field} ${well} h-24 py-2 font-mono`}
          value={shown}
          placeholder="JSON"
          aria-invalid={error ? true : undefined}
          aria-describedby={described}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <input
          id={id}
          className={`${field} ${well}`}
          value={shown}
          required={f.required}
          aria-invalid={error ? true : undefined}
          aria-describedby={described}
          disabled={disabled}
          autoComplete="off"
          {...input}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {hint}
    </div>
  );
}
