import { MinusIcon, PlusIcon, XMarkIcon } from "@heroicons/react/20/solid";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button, field } from "../design/button";
import { useSurface } from "./context";

type Props = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const TILE_SIZE = 256;

interface MapPlace {
  id: string;
  name: string;
  lat: number;
  lng: number;
  category?: string;
  address?: string;
  note?: string;
  walkMin?: number;
}

function project(lat: number, lng: number, zoom: number) {
  const sinLat = Math.sin((lat * Math.PI) / 180);
  const scale = TILE_SIZE * 2 ** zoom;
  const x = ((lng + 180) / 360) * scale;
  const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function unproject(x: number, y: number, zoom: number) {
  const scale = TILE_SIZE * 2 ** zoom;
  const lng = (x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat, lng };
}

function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const sa =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(sa), Math.sqrt(1 - sa));
}

const PIN_COLORS = [
  "var(--color-sky)",
  "var(--color-accent)",
  "var(--color-warning)",
  "var(--color-indigo)",
  "var(--color-nova)",
] as const;

/**
 * Interactive OpenStreetMap Explorer (surfaces.md section 2).
 * Renders Slippy Map tiles matched to Obsidian and Luminous Pearl themes with pan, zoom, category filters,
 * route polyline, companion search list, and popups. In air-gapped mode it skips all external tile requests
 * and renders its offline coordinate grid with pins and routes intact.
 */
export function MapUnit({ props }: { props: Props }) {
  const surface = useSurface();
  const places = (props.places as MapPlace[]) ?? [];
  const routeIds = (props.route as string[] | undefined) ?? [];
  const action = typeof props.action === "string" ? props.action : undefined;
  const selectLabel = str(props.selectLabel) || "Select";
  const airGap = surface.host.airGap === true;

  const defaultCenter = useMemo(() => {
    const given = props.center as { lat: number; lng: number } | undefined;
    if (given) return given;
    if (places.length === 0) return { lat: 0, lng: 0 };
    return {
      lat: places.reduce((acc, p) => acc + p.lat, 0) / places.length,
      lng: places.reduce((acc, p) => acc + p.lng, 0) / places.length,
    };
  }, [props.center, places]);

  const initialZoom = typeof props.zoom === "number" ? props.zoom : 14;
  const [center, setCenter] = useState(defaultCenter);
  const [zoom, setZoom] = useState(initialZoom);
  const [category, setCategory] = useState("All");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(places[0]?.id ?? null);
  const [showRoute, setShowRoute] = useState(routeIds.length >= 2);
  const [tileStyle, setTileStyle] = useState<"theme" | "standard">("theme");
  const [hoverCoord, setHoverCoord] = useState<{ lat: number; lng: number } | null>(null);
  const [size, setSize] = useState({ w: 560, h: 360 });
  const viewportRef = useRef<HTMLElement>(null);
  const dragRef = useRef<{ active: boolean; x: number; y: number }>({ active: false, x: 0, y: 0 });

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        setSize({ w: el.clientWidth, h: el.clientHeight });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const categories = useMemo(() => {
    const cats = [...new Set(places.map((p) => p.category).filter((c): c is string => Boolean(c)))];
    return cats.length > 0 ? ["All", ...cats] : [];
  }, [places]);

  const colorForCategory = (cat?: string) => {
    if (!cat) return PIN_COLORS[0];
    const idx = Math.max(0, categories.indexOf(cat) - 1);
    return PIN_COLORS[idx % PIN_COLORS.length] ?? PIN_COLORS[0];
  };

  const visiblePlaces = useMemo(() => {
    const q = query.trim().toLowerCase();
    return places.filter((p) => {
      if (category !== "All" && p.category !== category) return false;
      if (
        q &&
        !`${p.name} ${p.address ?? ""} ${p.category ?? ""} ${p.note ?? ""}`.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [places, category, query]);

  const zInt = Math.max(2, Math.min(18, Math.round(zoom)));
  const centerPx = project(center.lat, center.lng, zInt);
  const toScreen = (lat: number, lng: number) => {
    const p = project(lat, lng, zInt);
    return { x: p.x - centerPx.x + size.w / 2, y: p.y - centerPx.y + size.h / 2 };
  };

  // Compute visible OSM tiles (skipped in air-gapped mode so zero external requests happen).
  const tiles = useMemo(() => {
    if (airGap) return [];
    const out: { key: string; url: string; left: number; top: number }[] = [];
    const minX = Math.floor((centerPx.x - size.w / 2) / TILE_SIZE) - 1;
    const maxX = Math.floor((centerPx.x + size.w / 2) / TILE_SIZE) + 1;
    const minY = Math.floor((centerPx.y - size.h / 2) / TILE_SIZE) - 1;
    const maxY = Math.floor((centerPx.y + size.h / 2) / TILE_SIZE) + 1;
    const maxIndex = 2 ** zInt;
    for (let tx = minX; tx <= maxX; tx++) {
      for (let ty = minY; ty <= maxY; ty++) {
        if (ty < 0 || ty >= maxIndex) continue;
        const wrappedX = ((tx % maxIndex) + maxIndex) % maxIndex;
        out.push({
          key: `${zInt}/${wrappedX}/${ty}/${tx}`,
          url: `https://tile.openstreetmap.org/${zInt}/${wrappedX}/${ty}.png`,
          left: Math.round(tx * TILE_SIZE - centerPx.x + size.w / 2),
          top: Math.round(ty * TILE_SIZE - centerPx.y + size.h / 2),
        });
      }
    }
    return out;
  }, [airGap, centerPx.x, centerPx.y, size.w, size.h, zInt]);

  const routeStops = useMemo(
    () => routeIds.map((id) => places.find((p) => p.id === id)).filter((p): p is MapPlace => Boolean(p)),
    [routeIds, places],
  );
  const routeSummary = useMemo(() => {
    if (!showRoute || routeStops.length < 2) return null;
    let totalKm = 0;
    for (let i = 1; i < routeStops.length; i++) {
      const a = routeStops[i - 1];
      const b = routeStops[i];
      if (a && b) totalKm += haversineKm(a, b);
    }
    const estMin = Math.round((totalKm / 4.8) * 60);
    return { stops: routeStops.length, km: totalKm.toFixed(1), estMin };
  }, [showRoute, routeStops]);

  const routePointsAttr = routeStops
    .map((s) => {
      const pt = toScreen(s.lat, s.lng);
      return `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`;
    })
    .join(" ");

  const selectedPlace = visiblePlaces.find((p) => p.id === selectedId) ?? null;
  const selectedPos = selectedPlace ? toScreen(selectedPlace.lat, selectedPlace.lng) : null;
  const readoutCoord = hoverCoord ?? center;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {props.title ? (
        <h4 className="font-display text-ui font-semibold text-ink">{str(props.title)}</h4>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {categories.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setCategory(cat)}
              className={`inline-flex h-8 items-center gap-1.5 rounded-sm border px-2.5 text-micro font-medium transition-colors ${
                category === cat
                  ? "border-[color-mix(in_oklab,var(--color-splash)_28%,transparent)] bg-[color-mix(in_oklab,var(--color-splash)_13%,var(--color-sheet))] text-splash-ink"
                  : "border-line bg-well text-ink-muted hover:bg-wash hover:text-ink"
              }`}
            >
              {cat !== "All" ? (
                <span className="size-2 rounded-full" style={{ background: colorForCategory(cat) }} />
              ) : null}
              {cat}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {routeStops.length >= 2 ? (
            <button
              type="button"
              onClick={() => setShowRoute((v) => !v)}
              className={`h-8 rounded-sm border px-2.5 text-micro font-medium ${
                showRoute
                  ? "border-[color-mix(in_oklab,var(--color-splash)_28%,transparent)] bg-[color-mix(in_oklab,var(--color-splash)_13%,var(--color-sheet))] text-splash-ink"
                  : "border-line bg-well text-ink-muted hover:bg-wash"
              }`}
            >
              Route: {showRoute ? "On" : "Off"}
            </button>
          ) : null}
          {!airGap ? (
            <div className="inline-flex gap-0.5 rounded-sm border border-line bg-well p-0.5">
              <button
                type="button"
                onClick={() => setTileStyle("theme")}
                className={`h-7 rounded-xs px-2.5 text-micro font-medium ${tileStyle === "theme" ? "bg-sheet font-semibold text-ink" : "text-ink-muted hover:text-ink"}`}
              >
                Theme
              </button>
              <button
                type="button"
                onClick={() => setTileStyle("standard")}
                className={`h-7 rounded-xs px-2.5 text-micro font-medium ${tileStyle === "standard" ? "bg-sheet font-semibold text-ink" : "text-ink-muted hover:text-ink"}`}
              >
                Standard OSM
              </button>
            </div>
          ) : (
            <span className="rounded-full bg-well px-2.5 py-1 font-mono text-micro text-ink-subtle">
              Offline grid (air-gapped)
            </span>
          )}
          <Button
            size="sm"
            variant="neutral"
            onClick={() => {
              setCenter(defaultCenter);
              setZoom(initialZoom);
            }}
          >
            Fit all
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_260px]">
        <section
          ref={viewportRef}
          data-style={tileStyle}
          aria-label={str(props.title) || "Interactive OpenStreetMap"}
          className="tp-osm-viewport relative min-h-[360px] cursor-grab touch-none overflow-hidden rounded-md border border-line bg-frame select-none active:cursor-grabbing"
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest("button, a, [data-osm-popup]")) return;
            dragRef.current = { active: true, x: e.clientX, y: e.clientY };
            e.currentTarget.setPointerCapture?.(e.pointerId);
          }}
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const curX = centerPx.x + (e.clientX - rect.left - size.w / 2);
            const curY = centerPx.y + (e.clientY - rect.top - size.h / 2);
            setHoverCoord(unproject(curX, curY, zInt));
            if (!dragRef.current.active) return;
            const dx = e.clientX - dragRef.current.x;
            const dy = e.clientY - dragRef.current.y;
            dragRef.current.x = e.clientX;
            dragRef.current.y = e.clientY;
            const next = unproject(centerPx.x - dx, centerPx.y - dy, zInt);
            setCenter({ lat: Math.max(-82, Math.min(82, next.lat)), lng: next.lng });
          }}
          onPointerUp={() => {
            dragRef.current.active = false;
          }}
          onPointerCancel={() => {
            dragRef.current.active = false;
          }}
          onWheel={(e) => {
            e.preventDefault();
            setZoom((z) => Math.max(2, Math.min(18, Math.round(z) + (e.deltaY < 0 ? 1 : -1))));
          }}
        >
          {/* Crisp coordinate grid visible while tiles load or in air-gapped mode */}
          <svg
            aria-hidden="true"
            viewBox="0 0 800 400"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-0 size-full opacity-40"
          >
            <defs>
              <pattern id="tp-osm-grid" width="40" height="40" patternUnits="userSpaceOnUse">
                <path d="M 40 0 L 0 0 0 40" fill="none" stroke="var(--color-line)" strokeWidth="1" />
              </pattern>
            </defs>
            <rect width="800" height="400" fill="url(#tp-osm-grid)" />
          </svg>

          {/* Slippy OpenStreetMap tiles */}
          <div className="pointer-events-none absolute inset-0">
            {tiles.map((t) => (
              <img
                key={t.key}
                src={t.url}
                alt=""
                decoding="async"
                className="tp-osm-tile absolute size-64 max-w-none"
                style={{ transform: `translate3d(${t.left}px, ${t.top}px, 0)` }}
                onError={(e) => {
                  e.currentTarget.style.opacity = "0";
                }}
              />
            ))}
          </div>

          {/* Route polyline */}
          {showRoute && routeStops.length >= 2 ? (
            <svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full">
              <polyline
                points={routePointsAttr}
                fill="none"
                stroke="var(--color-sheet)"
                strokeWidth="6"
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity="0.75"
              />
              <polyline
                points={routePointsAttr}
                fill="none"
                stroke="var(--color-accent)"
                strokeWidth="3"
                strokeDasharray="8 6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          ) : null}

          {/* Markers */}
          <div className="pointer-events-none absolute inset-0">
            {visiblePlaces.map((p, idx) => {
              const pos = toScreen(p.lat, p.lng);
              if (pos.x < -36 || pos.x > size.w + 36 || pos.y < -36 || pos.y > size.h + 36) return null;
              const isSelected = selectedId === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  aria-label={p.name}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedId((prev) => (prev === p.id ? null : p.id));
                  }}
                  style={{ left: pos.x, top: pos.y }}
                  className={`pointer-events-auto absolute -translate-x-1/2 -translate-y-full transition-transform ${isSelected ? "z-10 scale-115" : "z-[4] hover:scale-110"}`}
                >
                  <span
                    className="flex size-7 -rotate-45 items-center justify-center rounded-t-full rounded-br-full rounded-bl-xs border-2 border-sheet shadow-md"
                    style={{ background: colorForCategory(p.category) }}
                  >
                    <span className="rotate-45 font-mono text-[11px] font-semibold text-primary-content">
                      {idx + 1}
                    </span>
                  </span>
                </button>
              );
            })}

            {selectedPlace && selectedPos ? (
              <div
                data-osm-popup
                style={{
                  left: Math.max(128, Math.min(size.w - 128, selectedPos.x)),
                  top:
                    selectedPos.y < 190
                      ? Math.min(size.h - 140, selectedPos.y + 10)
                      : Math.max(180, selectedPos.y - 38),
                }}
                className={`pointer-events-auto absolute z-20 w-60 -translate-x-1/2 rounded-md border border-line bg-sheet p-3 shadow-float ${
                  selectedPos.y < 190 ? "" : "-translate-y-full"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <strong className="font-display text-ui font-semibold text-ink">
                    {selectedPlace.name}
                  </strong>
                  <button
                    type="button"
                    aria-label="Close place details"
                    onClick={() => setSelectedId(null)}
                    className="inline-flex size-6 items-center justify-center rounded-xs text-ink-subtle hover:bg-wash hover:text-ink"
                  >
                    <XMarkIcon className="size-4" />
                  </button>
                </div>
                {selectedPlace.address ? (
                  <p className="mt-0.5 text-micro text-ink-subtle">{selectedPlace.address}</p>
                ) : null}
                {selectedPlace.note ? (
                  <p className="mt-1.5 text-micro text-ink-muted">{selectedPlace.note}</p>
                ) : null}
                <div className="mt-2.5 flex items-center justify-between gap-2">
                  <span className="font-mono text-micro text-ink-subtle">
                    {selectedPlace.lat.toFixed(4)}, {selectedPlace.lng.toFixed(4)}
                  </span>
                  {action ? (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={surface.disabled || surface.pending}
                      onClick={() => surface.send({ kind: "action", action, value: selectedPlace.id })}
                    >
                      {selectLabel}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          {/* Route summary pill */}
          {routeSummary ? (
            <div className="pointer-events-none absolute top-3 left-3 z-10 rounded-full border border-line bg-sheet/90 px-3 py-1 font-mono text-micro text-ink-muted">
              Route: {routeSummary.stops} stops, {routeSummary.km} km (~{routeSummary.estMin} min walk)
            </div>
          ) : null}

          {/* Zoom controls */}
          <div className="absolute right-3 bottom-10 z-10 flex flex-col gap-0.5 rounded-sm border border-line bg-sheet/92 p-0.5 shadow-float">
            <button
              type="button"
              aria-label="Zoom in"
              onClick={() => setZoom((z) => Math.min(18, Math.round(z) + 1))}
              className="flex size-8 items-center justify-center rounded-xs text-ink-muted hover:bg-wash hover:text-ink"
            >
              <PlusIcon className="size-4" />
            </button>
            <button
              type="button"
              aria-label="Zoom out"
              onClick={() => setZoom((z) => Math.max(2, Math.round(z) - 1))}
              className="flex size-8 items-center justify-center rounded-xs text-ink-muted hover:bg-wash hover:text-ink"
            >
              <MinusIcon className="size-4" />
            </button>
          </div>

          {/* Status bar & OSM attribution */}
          <div className="pointer-events-none absolute right-3 bottom-2.5 left-3 z-10 flex items-center justify-between gap-2">
            <span className="rounded-full border border-line bg-sheet/90 px-2.5 py-0.5 font-mono text-micro text-ink-muted">
              {readoutCoord.lat.toFixed(4)}, {readoutCoord.lng.toFixed(4)} z{zInt}
            </span>
            <a
              href="https://www.openstreetmap.org/copyright"
              target="_blank"
              rel="noopener noreferrer"
              className="pointer-events-auto rounded-full border border-line bg-sheet/90 px-2.5 py-0.5 font-mono text-micro text-ink-muted hover:text-ink"
            >
              © OpenStreetMap
            </a>
          </div>
        </section>

        {/* Companion searchable places list */}
        <div className="flex max-h-[360px] min-w-0 flex-col gap-2">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter places..."
            aria-label="Filter map places"
            className={`${field} !h-9 text-micro`}
          />
          <div className="flex flex-1 flex-col gap-1.5 overflow-y-auto pr-0.5">
            {visiblePlaces.length === 0 ? (
              <p className="rounded-sm bg-well p-3 text-center text-micro text-ink-subtle">
                No matching places.
              </p>
            ) : (
              visiblePlaces.map((p, idx) => {
                const selected = selectedId === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setSelectedId(p.id);
                      setCenter({ lat: p.lat, lng: p.lng });
                      setZoom((z) => Math.max(z, 15));
                    }}
                    className={`flex flex-col gap-1 rounded-sm border p-2.5 text-left transition-colors ${
                      selected
                        ? "border-[color-mix(in_oklab,var(--color-splash)_42%,transparent)] bg-[color-mix(in_oklab,var(--color-splash)_13%,var(--color-sheet))]"
                        : "border-line bg-well hover:bg-wash"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex min-w-0 items-center gap-1.5 text-ui font-semibold text-ink">
                        <span
                          className="size-2 shrink-0 rounded-full"
                          style={{ background: colorForCategory(p.category) }}
                        />
                        <span className="truncate">{p.name}</span>
                      </span>
                      <span className="font-mono text-micro text-ink-subtle">#{idx + 1}</span>
                    </div>
                    {p.address ? (
                      <span className="truncate text-micro text-ink-subtle">{p.address}</span>
                    ) : null}
                    <div className="flex items-center justify-between gap-2">
                      {p.category ? (
                        <span className="rounded-full bg-sheet px-2 py-0.5 text-micro text-ink-muted">
                          {p.category}
                        </span>
                      ) : (
                        <span />
                      )}
                      {p.walkMin !== undefined ? (
                        <span className="font-mono text-micro text-ink-subtle">{p.walkMin} min walk</span>
                      ) : null}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
