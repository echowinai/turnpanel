import { ArrowRightIcon, ArrowTopRightOnSquareIcon, DocumentArrowDownIcon } from "@heroicons/react/20/solid";
import type { Unit } from "@turnpanel/ui-schema";
import { Dialog } from "radix-ui";
import { type ReactNode, useId, useState } from "react";
import { ACTION_ICON } from "../actions/icons";
import { Button, field, floatLayer } from "../design/button";
import { Select, Switch } from "../design/controls";
import { openExternal } from "../shell/desktop";
import { type FormValue, useForm, useSurface } from "./context";
import { defaultsOf } from "./form";

type Props = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === "string" ? v : "");

function useOff(): boolean {
  const s = useSurface();
  return s.disabled || s.pending;
}

/** A label above a control, linked for assistive technology. */
function Labelled({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="text-ui font-medium text-ink">
        {label}
      </label>
      {children(id)}
    </div>
  );
}

function useValue<T extends FormValue>(name: string, initial: T): [T, (v: T) => void] {
  const form = useForm();
  const [local, setLocal] = useState<T>(initial);
  if (!form) return [local, setLocal];
  const current = form.values[name];
  return [current === undefined ? initial : (current as T), (v) => form.set(name, v)];
}

/** v1's compact tinted chip for a file, a web page, a TurnPanel page or an action: an icon and a label. */
const CHIP =
  "inline-flex h-9 max-w-full items-center gap-2 self-start rounded-sm bg-splash/10 px-3 text-ui font-medium text-splash-ink transition-[background-color,transform] duration-100 hover:bg-splash/15 active:scale-[.97] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 coarse:h-11";

type Run = { id: string; params?: Record<string, string>; problem?: string };

/**
 * A registered action (actions.md section 3): the same chip, which does the action in this window. One this window
 * can't do (an unknown id, params that don't fit, something the person can't use) is dimmed and inert, with the
 * reason as its tooltip.
 */
function ActionChip({ props }: { props: Props }) {
  const { host } = useSurface();
  const run = props.run as Run;
  const params = run.params ?? {};
  const look = host.describeAction?.(run.id, params);
  const reason = run.problem ?? (look ? (look.ok ? undefined : look.reason) : "Actions can't be done here.");
  const label = str(props.label) || look?.label || run.id;
  const Icon = look?.icon ? ACTION_ICON[look.icon] : ArrowRightIcon;
  const inert = reason !== undefined || props.disabled === true;
  return (
    <button
      type="button"
      aria-disabled={inert || undefined}
      title={reason}
      data-action={run.id}
      onClick={() => {
        if (!inert) host.runAction?.(run.id, params);
      }}
      className={`${CHIP} ${inert ? "cursor-not-allowed opacity-50 hover:bg-splash/10 active:scale-100" : ""}`}
    >
      <Icon aria-hidden="true" className="size-4 shrink-0" />
      <span className="truncate">{label}</span>
    </button>
  );
}

export function ButtonUnit({ unit, props }: { unit: Unit; props: Props }) {
  const s = useSurface();
  const form = useForm();
  const waiting = props.submit === true && (form?.missing.length ?? 0) > 0;
  const off = useOff() || props.disabled === true || waiting;
  const label = str(props.label);
  const variant = props.variant === "primary" ? "primary" : "neutral";
  const onClick = () => {
    if (typeof props.action === "string") {
      if (props.submit) {
        const values = { ...defaultsOf(unit, s.surface), ...(form?.values ?? {}) };
        s.send({ kind: "form", action: props.action, values });
      } else {
        const value = props.value;
        s.send({
          kind: "action",
          action: props.action,
          ...(value !== undefined ? { value: value as FormValue } : {}),
        });
      }
    } else if (typeof props.href === "string") openExternal(props.href);
    else if (typeof props.route === "string") s.host.navigate?.(props.route);
    else if (typeof props.path === "string") s.host.openPath?.(props.path);
  };
  if (typeof props.run === "object" && props.run !== null) return <ActionChip props={props} />;
  // A tag whose target couldn't be read: still a chip, never the raw markup, dimmed with the reason as its tooltip.
  if (typeof props.problem === "string")
    return (
      <button
        type="button"
        aria-disabled="true"
        title={props.problem}
        className={`${CHIP} cursor-not-allowed opacity-50 hover:bg-splash/10 active:scale-100`}
      >
        <ArrowRightIcon aria-hidden="true" className="size-4 shrink-0" />
        <span className="truncate">{label}</span>
      </button>
    );
  const isLink = typeof props.action !== "string";
  // A file, a web page or a TurnPanel page: v1's compact tinted chip with an icon, never a full-width bar.
  if (
    isLink &&
    (typeof props.path === "string" || typeof props.href === "string" || typeof props.route === "string")
  ) {
    const Icon =
      typeof props.path === "string"
        ? DocumentArrowDownIcon
        : typeof props.href === "string"
          ? ArrowTopRightOnSquareIcon
          : ArrowRightIcon;
    return (
      <button
        type="button"
        onClick={onClick}
        disabled={props.disabled === true}
        title={
          typeof props.path === "string"
            ? props.path
            : typeof props.href === "string"
              ? props.href
              : undefined
        }
        className={CHIP}
      >
        <Icon aria-hidden="true" className="size-4 shrink-0" />
        <span className="truncate">{label}</span>
      </button>
    );
  }
  // A link-like button is never disabled by the surface's answered state: it changes nothing.
  return (
    <Button
      variant={variant}
      disabled={isLink ? props.disabled === true : off}
      title={waiting ? `Fill in: ${form?.missing.join(", ")}` : undefined}
      onClick={onClick}
    >
      {label}
    </Button>
  );
}

export function ConfirmUnit({ props }: { unit: Unit; props: Props }) {
  const s = useSurface();
  const off = useOff();
  const [open, setOpen] = useState(false);
  const danger = props.tone === "danger";
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <Button disabled={off} variant={danger ? "danger" : "neutral"}>
          {str(props.label)}
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fade-in fixed inset-0 z-40 bg-scrim" />
        <Dialog.Content
          className={`${floatLayer} pop-in fixed top-1/2 left-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-lg p-6`}
        >
          <Dialog.Title className="font-display text-h3 font-semibold">{str(props.title)}</Dialog.Title>
          <Dialog.Description className="mt-2 text-body text-ink-muted">
            {str(props.message)}
          </Dialog.Description>
          <div className="mt-6 flex justify-end gap-2">
            <Dialog.Close asChild>
              <Button variant="ghost">Cancel</Button>
            </Dialog.Close>
            <Button
              variant={danger ? "danger" : "primary"}
              onClick={() => {
                setOpen(false);
                s.send({ kind: "action", action: str(props.action) });
              }}
            >
              {str(props.confirmLabel) || "Confirm"}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function InputUnit({ props }: { props: Props }) {
  const off = useOff();
  const name = str(props.name);
  const [value, setValue] = useValue<string>(name, str(props.value));
  return (
    <Labelled label={str(props.label)}>
      {(id) => (
        <input
          id={id}
          name={name}
          type={str(props.type) || "text"}
          className={field}
          value={value}
          placeholder={str(props.placeholder)}
          required={props.required === true}
          disabled={off}
          onChange={(e) => setValue(e.target.value)}
        />
      )}
    </Labelled>
  );
}

export function TextareaUnit({ props }: { props: Props }) {
  const off = useOff();
  const name = str(props.name);
  const [value, setValue] = useValue<string>(name, str(props.value));
  return (
    <Labelled label={str(props.label)}>
      {(id) => (
        <textarea
          id={id}
          name={name}
          className={`${field} h-auto min-h-24 py-3`}
          value={value}
          placeholder={str(props.placeholder)}
          required={props.required === true}
          disabled={off}
          onChange={(e) => setValue(e.target.value)}
        />
      )}
    </Labelled>
  );
}

interface Option {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

export function SelectUnit({ props }: { props: Props }) {
  const off = useOff();
  const name = str(props.name);
  const options = (props.options as Option[]) ?? [];
  const [value, setValue] = useValue<string>(name, str(props.value) || options[0]?.value || "");
  return (
    <Labelled label={str(props.label)}>
      {(id) => (
        <Select
          id={id}
          value={value}
          disabled={off}
          onValueChange={setValue}
          options={options.map((o) => ({
            value: o.value,
            label: o.label,
            ...(o.description ? { hint: o.description } : {}),
            ...(o.disabled ? { disabled: true } : {}),
          }))}
        />
      )}
    </Labelled>
  );
}

export function ChoiceUnit({ props }: { props: Props }) {
  const s = useSurface();
  const off = useOff();
  const name = str(props.name);
  const options = (props.options as Option[]) ?? [];
  const label = str(props.label);
  const instant = typeof props.action === "string" || props.reply === true;
  const [picked, setPicked] = useValue<string>(name, "");
  const choose = (o: Option) => {
    if (typeof props.action === "string") s.send({ kind: "action", action: props.action, value: o.value });
    else if (props.reply === true) void s.host.onReply?.(o.value);
    else setPicked(o.value);
  };
  return (
    <fieldset aria-label={label ? undefined : name} className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
      {label ? <legend className="mb-2 p-0 text-ui font-medium">{label}</legend> : null}
      <div className="flex flex-wrap gap-2">
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            disabled={off || o.disabled === true || (props.reply === true && !s.host.onReply)}
            aria-pressed={instant ? undefined : picked === o.value}
            title={o.description}
            onClick={() => choose(o)}
            className={`min-h-10 max-w-full rounded-sm px-4 py-2 text-left text-ui leading-snug font-medium transition-[background-color,transform] duration-[140ms] ease-out active:scale-[.97] disabled:pointer-events-none disabled:opacity-50 ${
              !instant && picked === o.value
                ? "bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-splash-ink"
                : "bg-well text-ink hover:bg-wash"
            }`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

export function ToggleUnit({ props }: { props: Props }) {
  const off = useOff();
  const name = str(props.name);
  const [on, setOn] = useValue<boolean>(name, props.value === true);
  return (
    <div className="flex items-center gap-3">
      <Switch checked={on} onCheckedChange={setOn} label={str(props.label)} disabled={off} />
      <span className="text-ui">{str(props.label)}</span>
    </div>
  );
}

export function SliderUnit({ props }: { props: Props }) {
  const off = useOff();
  const name = str(props.name);
  const min = Number(props.min);
  const [value, setValue] = useValue<number>(name, typeof props.value === "number" ? props.value : min);
  return (
    <Labelled label={str(props.label)}>
      {(id) => (
        <div className="flex items-center gap-3">
          <input
            id={id}
            name={name}
            type="range"
            min={min}
            max={Number(props.max)}
            step={typeof props.step === "number" ? props.step : 1}
            value={value}
            disabled={off}
            onChange={(e) => setValue(Number(e.target.value))}
            className="w-full accent-[var(--color-splash)]"
          />
          <output htmlFor={id} className="w-12 text-right font-mono text-micro text-ink-muted">
            {value}
          </output>
        </div>
      )}
    </Labelled>
  );
}

/** Trusted units draw through the host's faces; a surface can't define one. */
export function TrustedUnit({ unit, props }: { unit: Unit; props: Props }) {
  const s = useSurface();
  const face = s.host.trusted?.[unit.type as "secret" | "connect" | "approve" | "setting"];
  if (face) return <>{face(unit, props)}</>;
  return (
    <p className="rounded-sm bg-well px-3 py-2 text-ui text-ink-muted">
      This step can't be done here. Open the job in TurnPanel to continue.
    </p>
  );
}
