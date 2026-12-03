import { ChevronDownIcon } from "@heroicons/react/16/solid";
import {
  ArrowRightStartOnRectangleIcon,
  ArrowTopRightOnSquareIcon,
  ClipboardDocumentIcon,
  DocumentDuplicateIcon,
  HomeIcon,
  TrashIcon,
  WindowIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { Space } from "@turnpanel/api";
import { lazy, Suspense, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button } from "../design/button";
import { copyText } from "../design/clipboard";
import { Check } from "../design/controls";
import { Chip, ConfirmDialog, FormDialog, Outcome } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { useRowMenu } from "../design/row-menu";
import { toast } from "../design/toast";
import { inDesktopShell } from "../shell/desktop";
import { openInNewWindow } from "../shell/window-chrome";
import { AppIcon } from "./AppIcon";
import { describeCapability } from "./capability-words";
import { useHomeApp } from "./home";
import type { TransferMode } from "./TransferAppDialog";

const TransferAppDialog = lazy(() =>
  import("./TransferAppDialog").then((m) => ({ default: m.TransferAppDialog })),
);

export type AppSummary = ToolOutput<"apps.list">["items"][number];
type Installed = ToolOutput<"apps.install">;
type TestResult = ToolOutput<"apps.test">;

/** One app as v1's Apps page drew it: a tile and name, what it may do in plain words, and its actions. */
export function AppCard({ app, space }: { app: AppSummary; space: Space }) {
  const can = useCan(space);
  const client = useQueryClient();
  // Uninstalling clears the app as anyone's Home app, so that is read again with the list.
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: toolKey("apps.list", space.id) }),
      client.invalidateQueries({ queryKey: toolKey("apps.home", space.id) }),
    ]);
  const homeApp = useHomeApp(space.id);
  const isHome = homeApp.isHome(app.id);
  const [details, setDetails] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeFiles, setRemoveFiles] = useState(false);
  const [review, setReview] = useState<Installed | null>(null);
  const [tested, setTested] = useState<TestResult | null>(null);
  const [transfer, setTransfer] = useState<TransferMode | null>(null);

  const install = useToolMutation("apps.install", { space: space.id });
  const test = useToolMutation("apps.test", { space: space.id });
  const uninstall = useToolMutation("apps.uninstall", { space: space.id });

  const runInstall = (approvedHash?: string) =>
    install.mutate(
      { appId: app.id, approvedHash },
      {
        onSuccess: (res) => {
          if (res.status === "needs_approval") return setReview(res);
          setReview(null);
          toast({ title: res.updated ? `${app.name} updated` : `${app.name} installed`, tone: "success" });
          void refresh();
        },
      },
    );

  const installed = app.status === "installed";
  const openable = installed && app.enabled && !app.problem;
  const manage = can("apps.install");
  const path = `/spaces/${space.id}/apps/${app.id}`;
  const navigate = useNavigate();
  // The card's right-click and long-press menu: the same actions as its buttons, as on every list in the app.
  const row = useRowMenu(`${app.name} actions`, () => [
    openable && {
      kind: "action",
      id: "open",
      label: "Open",
      icon: ArrowTopRightOnSquareIcon,
      onSelect: () => navigate(path),
    },
    openable &&
      inDesktopShell() && {
        kind: "action",
        id: "window",
        label: "Open in new window",
        icon: WindowIcon,
        onSelect: () => void openInNewWindow(path),
      },
    isHome
      ? {
          kind: "action",
          id: "home-remove",
          label: "Remove as Home app",
          icon: HomeIcon,
          onSelect: () => homeApp.setHome(null),
        }
      : openable && {
          kind: "action",
          id: "home-set",
          label: "Set as Home app",
          icon: HomeIcon,
          onSelect: () => homeApp.setHome(app.id),
        },
    {
      kind: "action",
      id: "copy",
      label: "Copy name",
      icon: ClipboardDocumentIcon,
      onSelect: () => void copyText(app.name, "App name"),
    },
    !app.problem && {
      kind: "action",
      id: "copy-to-space",
      label: "Copy to space…",
      icon: DocumentDuplicateIcon,
      onSelect: () => setTransfer("copy"),
    },
    manage &&
      !app.problem && {
        kind: "action",
        id: "move-to-space",
        label: "Move to space…",
        icon: ArrowRightStartOnRectangleIcon,
        onSelect: () => setTransfer("move"),
      },
    manage &&
      installed && {
        kind: "action",
        id: "uninstall",
        label: "Uninstall",
        icon: TrashIcon,
        tone: "danger",
        onSelect: () => setRemoving(true),
      },
  ]);

  return (
    <section {...row.props} aria-label={app.name} className="flex flex-col gap-3 rounded-lg bg-well p-4">
      {row.menu}
      <div className="flex items-start gap-3">
        <AppIcon
          name={app.name}
          iconUrl={app.iconUrl}
          className="size-10 rounded-md bg-sheet"
          letterClassName="font-display text-body font-semibold text-splash-ink"
        />
        <div className="min-w-0 grow">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            {openable ? (
              <Link to={path} className="font-display text-h3 font-semibold hover:underline">
                {app.name}
              </Link>
            ) : (
              <h2 className="font-display text-h3 font-semibold">{app.name}</h2>
            )}
            <span className="font-mono text-micro tabular-nums text-ink-muted">v{app.version}</span>
            {isHome ? <Chip>Home app</Chip> : null}
            {app.status === "draft" ? <Chip>Draft</Chip> : null}
            {installed && !app.enabled ? <Chip>Off</Chip> : null}
            {app.problem ? <Chip tone="danger">Has a problem</Chip> : null}
          </div>
          {app.description ? (
            <p className="mt-1 max-w-[60ch] text-ui text-ink-muted">{app.description}</p>
          ) : null}
        </div>
      </div>

      {app.problem ? (
        <p role="alert" className="text-ui text-error-ink">
          {app.problem}
        </p>
      ) : null}

      {app.capabilities.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-micro font-semibold text-ink-subtle">Allowed to</p>
          <ul className="flex flex-col gap-1">
            {app.capabilities.map((c) => (
              <li key={c} className="rounded-sm bg-sheet px-3 py-2 text-ui">
                {describeCapability(c)}
                <span className="ml-2 font-mono text-micro text-ink-subtle">{c}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {openable ? (
          <Link to={path} className={buttonLinkClass("neutral", "sm")}>
            <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-4" />
            Open
          </Link>
        ) : null}
        {openable && inDesktopShell() ? (
          <Button size="sm" variant="ghost" onClick={() => void openInNewWindow(path)}>
            <WindowIcon aria-hidden="true" className="size-4" />
            New window
          </Button>
        ) : null}
        {openable || isHome ? (
          <Button size="sm" variant="ghost" onClick={() => homeApp.setHome(isHome ? null : app.id)}>
            <HomeIcon aria-hidden="true" className="size-4" />
            {isHome ? "Remove as Home app" : "Set as Home app"}
          </Button>
        ) : null}
        {manage && app.status === "draft" && !app.problem ? (
          <Button
            size="sm"
            variant="primary"
            disabled={install.isPending}
            onClick={() => {
              setTested(null);
              runInstall();
            }}
          >
            {install.isPending ? "Installing" : "Install"}
          </Button>
        ) : null}
        {manage && !app.problem ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={test.isPending}
            onClick={() => test.mutate({ appId: app.id, theme: "both" }, { onSuccess: setTested })}
          >
            {test.isPending ? "Testing" : "Test"}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" aria-expanded={details} onClick={() => setDetails((d) => !d)}>
          Details
          <ChevronDownIcon
            aria-hidden="true"
            className={`size-4 transition-transform ${details ? "rotate-180" : ""}`}
          />
        </Button>
        <span className="grow" />
        {manage && installed ? (
          <Button size="sm" variant="ghost" onClick={() => setRemoving(true)}>
            Uninstall
          </Button>
        ) : null}
      </div>

      <Outcome error={install.error ?? test.error} />

      {details ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-sm bg-sheet p-3 text-ui">
          <dt className="text-ink-muted">Folder</dt>
          <dd className="font-mono text-micro">/space/apps/{app.id}</dd>
          <dt className="text-ink-muted">Views</dt>
          <dd>{app.views.length ? app.views.map((v) => v.title).join(", ") : "One page"}</dd>
          <dt className="text-ink-muted">State</dt>
          <dd>{installed ? (app.enabled ? "Installed" : "Installed, off") : "Draft, not installed"}</dd>
        </dl>
      ) : null}

      {tested ? <TestReport result={tested} /> : null}

      <FormDialog
        open={review !== null}
        onOpenChange={(o) => !o && setReview(null)}
        title={`Install ${app.name}?`}
      >
        <p className="text-body text-ink-muted">
          {review?.updated ? "This update asks for more than the installed version." : "This app asks to:"}
        </p>
        <ul className="flex flex-col gap-1">
          {review?.capabilities.map((c) => (
            <li key={c.capability} className="flex items-center gap-2 rounded-sm bg-well px-3 py-2 text-ui">
              <span className="min-w-0 grow">{c.description}</span>
              {c.added ? <Chip tone="warning">New</Chip> : null}
            </li>
          ))}
        </ul>
        <Outcome error={install.error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setReview(null)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={install.isPending}
            onClick={() => review && runInstall(review.manifestHash)}
          >
            {install.isPending ? "Installing" : "Approve and install"}
          </Button>
        </div>
      </FormDialog>

      {transfer ? (
        <Suspense fallback={null}>
          <TransferAppDialog
            open
            onOpenChange={(o) => !o && setTransfer(null)}
            space={space}
            app={{ id: app.id, name: app.name, installed }}
            mode={transfer}
          />
        </Suspense>
      ) : null}

      <ConfirmDialog
        open={removing}
        onOpenChange={(o) => {
          setRemoving(o);
          if (!o) setRemoveFiles(false);
        }}
        title={`Uninstall ${app.name}?`}
        confirmLabel="Uninstall"
        danger
        pending={uninstall.isPending}
        error={uninstall.error}
        onConfirm={() =>
          uninstall.mutate(
            { appId: app.id, removeFiles },
            {
              onSuccess: () => {
                setRemoving(false);
                setRemoveFiles(false);
                toast({ title: `${app.name} uninstalled`, tone: "success" });
                void refresh();
              },
            },
          )
        }
      >
        <p>Its database and each person's saved values for it are deleted. Shared data stays.</p>
        <Check
          label="Also delete its files"
          hint="Otherwise the folder stays as a draft you can install again."
          checked={removeFiles}
          onCheckedChange={setRemoveFiles}
        />
      </ConfirmDialog>
    </section>
  );
}

/** What apps.test found, in the order a person decides: does it build, what blocks, what to watch. */
function TestReport({ result }: { result: TestResult }) {
  const blocking = result.lint.filter((l) => l.blocking);
  const warnings = result.lint.filter((l) => !l.blocking);
  return (
    <div
      role="status"
      aria-label="Test result"
      className="flex flex-col gap-2 rounded-sm bg-sheet p-3 text-ui"
    >
      <p className="font-medium">
        {result.ok ? "Ready to install" : "Needs work before it can be installed"}
      </p>
      <p className="text-ink-muted">
        {result.build.ok ? `Builds, ${Math.round(result.build.bytes / 1024)} KB.` : "The build failed."}
        {result.rendered ? "" : ` ${result.renderNote ?? "It wasn't rendered."}`}
      </p>
      {[...result.build.errors, ...result.problems, ...blocking.map((l) => l.message)].map((m) => (
        <p key={m} className="text-error-ink">
          {m}
        </p>
      ))}
      {[...result.build.warnings, ...warnings.map((l) => l.message)].map((m) => (
        <p key={m} className="text-ink-muted">
          {m}
        </p>
      ))}
      {result.dependencies.length ? (
        <p className="text-micro text-ink-subtle">
          Uses {result.dependencies.map((d) => `${d.name} (${d.license})`).join(", ")}.
        </p>
      ) : null}
    </div>
  );
}
