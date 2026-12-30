import {
  ArrowLeftIcon,
  ArrowRightIcon,
  MinusCircleIcon,
  PlusIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { Button } from "../design/button";
import { FormDialog } from "../design/kit";
import { defaultGrid, type GridLayout, moveShortcut, resolveGrid, type Shortcut } from "./app-grid";
import { ShortcutIcon } from "./ShortcutIcon";

export function EditAppGrid({
  catalog,
  layout,
  save,
  close,
}: {
  catalog: Shortcut[];
  layout: GridLayout;
  save: (value: GridLayout) => void;
  close: () => void;
}) {
  const [draft, setDraft] = useState(layout);
  const { visible, available } = resolveGrid(catalog, draft);
  const keys = visible.map((item) => item.key);
  const [selected, select] = useState<string>();
  const index = keys.indexOf(selected ?? "");
  const current = visible[index];
  const [target, setTarget] = useState<string>();
  const grid = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    button: HTMLButtonElement;
    id: number;
    x: number;
    y: number;
    top: number;
    key: string;
    frame: number;
  } | null>(null);
  const update = (order: string[], hidden = draft.hidden) => {
    const present = new Set(catalog.map((item) => item.key));
    setDraft({ order: [...order, ...draft.order.filter((key) => !present.has(key))], hidden });
  };
  const hide = (key: string) => {
    update(
      keys.filter((k) => k !== key),
      [...draft.hidden, key],
    );
    if (selected === key) select(undefined);
  };
  const move = (from: number, to: number) => update(moveShortcut(keys, from, to));
  const clear = () => {
    const state = drag.current;
    if (!state) return;
    cancelAnimationFrame(state.frame);
    state.button.style.transform = "";
    state.button.style.zIndex = "";
    state.button.style.pointerEvents = "";
    drag.current = null;
    setTarget(undefined);
  };
  useEffect(
    () => () => {
      if (drag.current) cancelAnimationFrame(drag.current.frame);
    },
    [],
  );
  const start = (event: PointerEvent<HTMLButtonElement>, key: string) => {
    if (!event.isPrimary || event.button !== 0 || !grid.current) return;
    const button = event.currentTarget;
    button.setPointerCapture?.(event.pointerId);
    drag.current = {
      button,
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      top: grid.current.scrollTop,
      key,
      frame: 0,
    };
    select(key);
  };
  const track = (event: PointerEvent<HTMLButtonElement>) => {
    const state = drag.current;
    const list = grid.current;
    if (!state || state.id !== event.pointerId || !list) return;
    const { clientX: x, clientY: y } = event;
    if (!state.frame && Math.hypot(x - state.x, y - state.y) < 5) return;
    cancelAnimationFrame(state.frame);
    const draw = () => {
      const rect = list.getBoundingClientRect();
      const step = y < rect.top + 24 ? -7 : y > rect.bottom - 24 ? 7 : 0;
      const before = list.scrollTop;
      if (step) list.scrollTop += step;
      const hit = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-drop-key]");
      setTarget(hit && list.contains(hit) ? hit.dataset.dropKey : undefined);
      state.button.style.transform = `translate(${x - state.x}px,${y - state.y + list.scrollTop - state.top}px) scale(1.05)`;
      if (before !== list.scrollTop) state.frame = requestAnimationFrame(draw);
    };
    state.button.style.pointerEvents = "none";
    state.button.style.zIndex = "10";
    state.frame = requestAnimationFrame(draw);
  };
  const drop = (event: PointerEvent<HTMLButtonElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.id) return;
    if (!state.frame) return clear();
    const hit = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>("[data-drop-key]");
    if (hit && grid.current?.contains(hit))
      move(keys.indexOf(state.key), keys.indexOf(hit.dataset.dropKey ?? ""));
    clear();
  };
  return (
    <FormDialog
      aboveDrawer
      open
      title="Edit apps"
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <p className="text-ui text-ink-muted">
        Drag an icon to reorder, or select a shortcut to move or hide it. Only your layout on this device
        changes.
      </p>
      <div
        ref={grid}
        className="grid max-h-[38dvh] shrink-0 grid-cols-[repeat(auto-fill,minmax(3.7rem,1fr))] coarse:grid-cols-[repeat(auto-fill,minmax(5.25rem,1fr))] gap-1 overflow-y-auto overscroll-contain rounded-md bg-frame p-2"
      >
        {visible.map((item) => (
          <div
            key={item.key}
            data-drop-key={item.key}
            className={`relative min-w-0 rounded-sm ${target === item.key ? "bg-splash/20 ring-2 ring-inset ring-splash" : ""}`}
          >
            <button
              type="button"
              aria-label={item.label}
              aria-pressed={selected === item.key}
              title={item.label}
              onClick={() => select(item.key)}
              onContextMenu={(e) => e.preventDefault()}
              onPointerDown={(e) => start(e, item.key)}
              onPointerMove={track}
              onPointerUp={drop}
              onPointerCancel={clear}
              onLostPointerCapture={clear}
              className="relative flex aspect-square w-full touch-pan-y select-none flex-col items-center justify-center gap-1 rounded-sm text-ink-muted hover:bg-wash aria-pressed:bg-well aria-pressed:text-ink aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-splash cursor-grab active:cursor-grabbing [-webkit-touch-callout:none]"
            >
              <span className="touch-none">
                <ShortcutIcon item={item} />
              </span>
              <span className="w-full truncate px-0.5 text-micro">{item.label}</span>
            </button>
            <button
              type="button"
              aria-label={`Hide ${item.label}`}
              title={`Hide ${item.label}`}
              onClick={() => hide(item.key)}
              className="group absolute -right-1 -top-1 grid size-6 place-items-center rounded-full coarse:-right-2 coarse:-top-2 coarse:size-11"
            >
              <span className="grid size-4 place-items-center rounded-full border border-line bg-well text-ink-muted shadow-sm group-hover:bg-wash group-hover:text-ink coarse:size-5">
                <XMarkIcon aria-hidden="true" className="size-3 stroke-[2.5] coarse:size-3.5" />
              </span>
            </button>
          </div>
        ))}
        {!visible.length && (
          <p className="col-span-full p-2 text-center text-ui text-ink-muted">Add a shortcut below.</p>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <span role="status" className="truncate text-ui font-medium">
          {current ? `${current.label} · ${index + 1} of ${keys.length}` : "No shortcut selected"}
        </span>
        <div className="flex items-center gap-1">
          <Button
            variant="neutral"
            className="!size-11 !px-0"
            aria-label="Move earlier"
            disabled={index <= 0}
            onClick={() => move(index, index - 1)}
          >
            <ArrowLeftIcon className="size-4" />
          </Button>
          <Button
            variant="neutral"
            className="!size-11 !px-0"
            aria-label="Move later"
            disabled={!current || index === keys.length - 1}
            onClick={() => move(index, index + 1)}
          >
            <ArrowRightIcon className="size-4" />
          </Button>
          <Button
            variant="ghost"
            className="ml-auto !h-11"
            disabled={!current}
            onClick={() => current && hide(current.key)}
          >
            <MinusCircleIcon className="size-4" />
            Hide
          </Button>
        </div>
      </div>
      {available.length > 0 && (
        <div>
          <h3 className="mb-2 text-ui font-medium">Add shortcuts</h3>
          <div className="flex flex-wrap gap-2">
            {available.map((item) => (
              <button
                key={item.key}
                type="button"
                aria-label={`Add ${item.label}`}
                className="flex min-h-11 max-w-full items-center gap-2 rounded-sm bg-well px-2 text-ui hover:bg-wash"
                onClick={() => {
                  update(
                    [...keys, item.key],
                    draft.hidden.filter((k) => k !== item.key),
                  );
                  select(item.key);
                }}
              >
                <ShortcutIcon item={item} />
                <span className="truncate">{item.label}</span>
                <PlusIcon className="size-4 shrink-0" />
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          variant="ghost"
          size="sm"
          className="mr-auto"
          onClick={() => {
            setDraft(defaultGrid);
            select(undefined);
          }}
        >
          Reset
        </Button>
        <Button variant="ghost" size="sm" onClick={close}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" onClick={() => save(draft)}>
          Done
        </Button>
      </div>
    </FormDialog>
  );
}
