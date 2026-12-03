import { Bars3Icon, ChevronDownIcon, ChevronUpIcon } from "@heroicons/react/24/outline";
import { useState } from "react";
import { Button } from "../design/button";
import { FormDialog } from "../design/kit";
import { defaultWidgets, moveWidget, sidebarWidgets } from "./widget-registry";

export function WidgetEditor({
  open,
  onOpenChange,
  order,
  onChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  order: string[];
  onChange: (order: string[]) => void;
}) {
  const [dragged, setDragged] = useState<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const clear = () => {
    setDragged(null);
    setTarget(null);
  };
  return (
    <FormDialog
      open={open}
      onOpenChange={(value) => {
        clear();
        onOpenChange(value);
      }}
      title="Edit widgets"
    >
      <p className="text-ui text-ink-muted">
        Drag a handle or use the arrows to reorder widgets. Changes save automatically.
      </p>
      <div className="flex flex-col gap-2">
        {order.map((id, index) => {
          const widget = sidebarWidgets.find((item) => item.id === id);
          if (!widget) return null;
          return (
            <fieldset
              key={id}
              aria-label={`Arrange ${widget.title}`}
              data-widget-editor-row={id}
              className={`rounded-md p-3 transition-colors ${target === id && dragged !== id ? "bg-splash/12 ring-2 ring-splash" : "bg-well"} ${dragged === id ? "opacity-40" : ""}`}
              onDragOver={(event) => {
                if (dragged) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  setTarget(id);
                }
              }}
              onDrop={(event) => {
                event.preventDefault();
                if (dragged) onChange(moveWidget(order, dragged, id));
                clear();
              }}
            >
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  draggable
                  aria-label={`Drag ${widget.title} to reorder`}
                  title="Drag to reorder"
                  className="flex size-10 shrink-0 cursor-grab items-center justify-center rounded-sm text-ink-muted hover:bg-wash focus-visible:outline-2 focus-visible:outline-splash active:cursor-grabbing"
                  onDragStart={(event) => {
                    setDragged(id);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", id);
                  }}
                  onDragEnd={clear}
                >
                  <Bars3Icon className="size-5" aria-hidden="true" />
                </button>
                <span className="min-w-0 grow max-sm:basis-[calc(100%-3.5rem)] text-ui font-medium text-ink">
                  {widget.title}
                </span>
                <div className="flex shrink-0 items-center gap-0.5">
                  {(
                    [
                      { direction: "up", icon: ChevronUpIcon, offset: -1 },
                      { direction: "down", icon: ChevronDownIcon, offset: 1 },
                    ] as const
                  ).map(({ direction, icon: Icon, offset }) => (
                    <button
                      key={direction}
                      type="button"
                      aria-label={`Move ${widget.title} ${direction}`}
                      title={`Move ${direction}`}
                      disabled={index + offset < 0 || index + offset >= order.length}
                      onClick={() => onChange(moveWidget(order, id, order[index + offset] ?? id))}
                      className="flex size-7 cursor-pointer items-center justify-center rounded-sm text-ink-subtle transition-colors hover:bg-wash hover:text-ink focus-visible:outline-2 focus-visible:outline-splash disabled:cursor-default disabled:opacity-25 coarse:size-11"
                    >
                      <Icon className="size-3.5" aria-hidden="true" />
                    </button>
                  ))}
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove ${widget.title}`}
                  onClick={() => onChange(order.filter((item) => item !== id))}
                >
                  Remove
                </Button>
              </div>
            </fieldset>
          );
        })}
      </div>
      {order.length === 0 ? (
        <p className="text-ui text-ink-muted">No widgets selected. Add one below.</p>
      ) : null}
      <label className="flex flex-col gap-2 text-ui text-ink-muted">
        Add widget
        <select
          aria-label="Add widget"
          disabled={order.length === sidebarWidgets.length}
          value=""
          className="rounded-sm bg-well p-3 text-ink"
          onChange={(event) => {
            if (event.target.value) onChange([...order, event.target.value]);
          }}
        >
          <option value="">
            {order.length === sidebarWidgets.length ? "All widgets added" : "Choose a widget"}
          </option>
          {sidebarWidgets
            .filter((widget) => !order.includes(widget.id))
            .map((widget) => (
              <option key={widget.id} value={widget.id}>
                {widget.title}
              </option>
            ))}
        </select>
      </label>
      <div className="flex items-center justify-between gap-3">
        <Button size="sm" variant="ghost" onClick={() => onChange([...defaultWidgets])}>
          Restore defaults
        </Button>
        <Button variant="primary" onClick={() => onOpenChange(false)}>
          Done editing
        </Button>
      </div>
    </FormDialog>
  );
}
