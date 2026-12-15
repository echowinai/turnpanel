import { MinusIcon, PlusIcon, XMarkIcon } from "@heroicons/react/20/solid";
import type { Map as MapLibreMap, StyleSpecification } from "maplibre-gl";
import { type PointerEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, field } from "../design/button";
import { useSurface } from "./context";

type Props = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const TILE_SIZE = 256;
type Point = { x: number; y: number };
type Camera = { center: { lat: number; lng: number }; zoom: number };
type Pinch = { midpoint: Point; span: number; camera: Camera };
type MapStyleId = "theme" | "street" | "satellite";

const clampZoom = (zoom: number) => Math.max(2, Math.min(18, zoom));

function viewportOffset(el: HTMLElement, { x, y }: Point): Point {
  const rect = el.getBoundingClientRect();
  return {
    x: x - rect.left - el.clientLeft - el.clientWidth / 2,
    y: y - rect.top - el.clientTop - el.clientHeight / 2,
  };
}

function pinchPosition(el: HTMLElement, a: Point, b: Point) {
  return {
    midpoint: viewportOffset(el, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }),
    span: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
  };
}

const OPENFREEMAP_STYLES = {
  dark: "https://tiles.openfreemap.org/styles/dark",
  positron: "https://tiles.openfreemap.org/styles/positron",
  liberty: "https://tiles.openfreemap.org/styles/liberty",
} as const;

const ESRI_SATELLITE_TILE =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";

function vectorStyleSpec(style: MapStyleId, dark: boolean): string | StyleSpecification {
  if (style === "street") return OPENFREEMAP_STYLES.liberty;
  if (style === "satellite") {
    return {
      version: 8,
      sources: {
        esri: {
          type: "raster",
          tiles: [ESRI_SATELLITE_TILE],
          tileSize: 256,
          maxzoom: 18,
        },
      },
      layers: [{ id: "esri-imagery", type: "raster", source: "esri" }],
    };
  }
  return dark ? OPENFREEMAP_STYLES.dark : OPENFREEMAP_STYLES.positron;
}

function hasWebGLSupport(): boolean {
  if (typeof document === "undefined" || typeof WebGLRenderingContext === "undefined") return false;
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") || canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

function fallbackTileUrls(style: MapStyleId, dark: boolean, z: number, x: number, y: number): string[] {
  if (style === "satellite") {
    return [
      `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
    ];
  }
  if (style === "street" || !dark) {
    return [
      `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${y}/${x}`,
    ];
  }
  return [
    `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/${z}/${y}/${x}`,
    `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/${z}/${y}/${x}`,
  ];
}

interface MapPlace {
  id: string;
  name: string;
  lat: number;
  lng: number;
  icon?: string;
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

function cameraAround(camera: Camera, zoom: number, from: Point, to: Point): Camera {
  const px = project(camera.center.lat, camera.center.lng, camera.zoom);
  const scale = 2 ** (zoom - camera.zoom);
  const center = unproject((px.x + from.x) * scale - to.x, (px.y + from.y) * scale - to.y, zoom);
  return { center: { lat: Math.max(-82, Math.min(82, center.lat)), lng: center.lng }, zoom };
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

function readIsDark(): boolean {
  if (typeof document === "undefined") return true;
  const explicit = document.documentElement.dataset.theme;
  if (explicit === "light") return false;
  if (explicit === "dark") return true;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  return true;
}

function useIsDarkTheme(): boolean {
  const [dark, setDark] = useState(readIsDark);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setDark(readIsDark());
    const mo = new MutationObserver(sync);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    mq?.addEventListener?.("change", sync);
    return () => {
      mo.disconnect();
      mq?.removeEventListener?.("change", sync);
    };
  }, []);
  return dark;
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
 * Renders crisp keyless vector basemaps from OpenFreeMap via lazy-loaded MapLibre GL JS (Dark / Positron /
 * Liberty) plus free Esri Satellite imagery, with automatic keyless Esri raster fallback if WebGL is
 * unavailable. In air-gapped mode it skips all external requests and renders its offline coordinate grid
 * with pins and routes intact.
 */
export function MapUnit({ props }: { props: Props }) {
  const surface = useSurface();
  const isDark = useIsDarkTheme();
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
  const [camera, setCamera] = useState<Camera>({ center: defaultCenter, zoom: initialZoom });
  const { center, zoom } = camera;
  // Input can arrive faster than React renders. Accumulate against the latest
  // camera immediately and publish once per frame so no motion is dropped.
  const cameraRef = useRef(camera);
  const frameRef = useRef<number | null>(null);
  const [category, setCategory] = useState("All");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(places[0]?.id ?? null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [showRoute, setShowRoute] = useState(routeIds.length >= 2);
  const [tileStyle, setTileStyle] = useState<MapStyleId>("theme");
  const [hoverCoord, setHoverCoord] = useState<{ lat: number; lng: number } | null>(null);
  const [size, setSize] = useState({ w: 560, h: 380 });
  const [useRasterFallback, setUseRasterFallback] = useState(() => !hasWebGLSupport());
  const viewportRef = useRef<HTMLElement>(null);
  const mapCanvasRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<MapLibreMap | null>(null);
  const mapStyleKeyRef = useRef<string>("");
  const gestureRef = useRef({
    pointers: new Map<number, Point>(),
    dragging: false,
    pinch: null as Pinch | null,
  });
  const styleRef = useRef({ tileStyle, isDark });
  styleRef.current = { tileStyle, isDark };
  const wheelRef = useRef({ accum: 0, lastAt: 0, lastZoomAt: -Infinity });

  function moveCamera(next: Camera) {
    cameraRef.current = next;
    setCamera(next);
  }

  function startPointer(e: PointerEvent<HTMLElement>) {
    const gesture = gestureRef.current;
    const { pointers } = gesture;
    const target = e.target as Element;
    const touch = e.pointerType === "touch";
    const marker = target.closest("[data-osm-marker]");
    if (
      e.button !== 0 ||
      pointers.size >= 2 ||
      (!touch && pointers.size > 0) ||
      (target.closest("button, a, [data-osm-popup]") && !(touch && marker))
    )
      return;

    setHoverCoord(null);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    // Let marker taps use their normal click target. When movement becomes a
    // drag or pinch, capture on the viewport so releasing won't select a pin.
    if (!marker) e.currentTarget.setPointerCapture(e.pointerId);
    const [first, second] = pointers.values();
    if (!first || !second) return;
    gesture.dragging = true;
    gesture.pinch = { ...pinchPosition(e.currentTarget, first, second), camera: cameraRef.current };
    for (const id of pointers.keys()) e.currentTarget.setPointerCapture(id);
  }

  function movePointer(e: PointerEvent<HTMLElement>) {
    const gesture = gestureRef.current;
    const previous = gesture.pointers.get(e.pointerId);
    const point = { x: e.clientX, y: e.clientY };
    const { center: currentCenter, zoom: currentZoom } = cameraRef.current;
    if (!previous) {
      if (gesture.pointers.size === 0 && e.pointerType === "mouse") {
        const centerPx = project(currentCenter.lat, currentCenter.lng, currentZoom);
        const offset = viewportOffset(e.currentTarget, point);
        setHoverCoord(unproject(centerPx.x + offset.x, centerPx.y + offset.y, currentZoom));
      }
      return;
    }

    if (!gesture.dragging) {
      if (Math.hypot(point.x - previous.x, point.y - previous.y) < 4) return;
      gesture.dragging = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }

    gesture.pointers.set(e.pointerId, point);
    const [first, second] = gesture.pointers.values();
    if (gesture.pinch && first && second) {
      const { camera: start, midpoint, span } = gesture.pinch;
      const next = pinchPosition(e.currentTarget, first, second);
      const nextZoom = clampZoom(start.zoom + Math.log2(next.span / span));
      cameraRef.current = cameraAround(start, nextZoom, midpoint, next.midpoint);
    } else {
      // For a drag only the delta matters, so there's no need to measure the viewport.
      cameraRef.current = cameraAround(cameraRef.current, currentZoom, previous, point);
    }
    if (frameRef.current === null) {
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        setCamera(cameraRef.current);
      });
    }
  }

  function endPointer(e: PointerEvent<HTMLElement>) {
    const gesture = gestureRef.current;
    if (!gesture.pointers.delete(e.pointerId)) return;
    gesture.pinch = null;
    if (gesture.pointers.size === 0) gesture.dragging = false;
  }

  useEffect(
    () => () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    },
    [],
  );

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

  // Native non-passive wheel listener so two-finger trackpad scroll/pinch zooms the map without scrolling the transcript.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const now = performance.now();
      // Cooldown absorbs macOS trackpad inertia so a single swipe steps cleanly instead of racing across zoom levels.
      if (now - wheelRef.current.lastZoomAt < 180) {
        wheelRef.current.accum = 0;
        return;
      }
      if (now - wheelRef.current.lastAt > 200) wheelRef.current.accum = 0;
      wheelRef.current.lastAt = now;

      const unitScale = e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? 240 : 1;
      const dy = e.deltaY * unitScale;
      if (dy === 0) return;

      wheelRef.current.accum += dy;
      const threshold = e.ctrlKey ? 45 : 120;
      if (Math.abs(wheelRef.current.accum) < threshold) return;

      const step = wheelRef.current.accum < 0 ? 1 : -1;
      wheelRef.current.accum = 0;
      wheelRef.current.lastZoomAt = now;

      const current = cameraRef.current;
      const nextZ = clampZoom(current.zoom + step);
      if (nextZ === current.zoom) return;
      const anchor = viewportOffset(el, { x: e.clientX, y: e.clientY });
      const next = cameraAround(current, nextZ, anchor, anchor);
      cameraRef.current = next;
      setCamera(next);
    };
    const preventGesture = (e: Event) => e.preventDefault();
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", preventGesture, { passive: false });
    el.addEventListener("gesturechange", preventGesture, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", preventGesture);
      el.removeEventListener("gesturechange", preventGesture);
    };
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

  const styleKey = `${tileStyle}-${isDark ? "d" : "l"}`;

  // Lazily mount MapLibre GL JS with keyless OpenFreeMap vector styles when WebGL is available.
  useEffect(() => {
    if (airGap || useRasterFallback) return;
    const container = mapCanvasRef.current;
    if (!container) return;
    let cancelled = false;
    let map: MapLibreMap | null = null;
    void (async () => {
      try {
        const [mod, workerMod] = await Promise.all([
          import("maplibre-gl"),
          import("maplibre-gl/dist/maplibre-gl-worker.mjs?url"),
        ]);
        if (cancelled) return;
        if (typeof workerMod.default === "string") {
          mod.setWorkerUrl(workerMod.default);
        }
        const { center: c, zoom: z } = cameraRef.current;
        const { tileStyle: st, isDark: dk } = styleRef.current;
        const initialStyle = vectorStyleSpec(st, dk);
        mapStyleKeyRef.current = `${st}-${dk ? "d" : "l"}`;
        const instance = new mod.Map({
          container,
          style: initialStyle,
          center: [c.lng, c.lat],
          zoom: z - 1,
          interactive: false,
          attributionControl: false,
          fadeDuration: 150,
        });
        map = instance;
        mapInstanceRef.current = instance;
      } catch {
        if (!cancelled) setUseRasterFallback(true);
      }
    })();
    return () => {
      cancelled = true;
      mapInstanceRef.current = null;
      map?.remove();
    };
  }, [airGap, useRasterFallback]);

  // Keep the vector basemap style in sync with the Prism theme and style toggle.
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map || mapStyleKeyRef.current === styleKey) return;
    mapStyleKeyRef.current = styleKey;
    map.setStyle(vectorStyleSpec(tileStyle, isDark));
  }, [tileStyle, isDark, styleKey]);

  // Resize WebGL canvas when the container grows or switches between Tiled / Single / Expand.
  useLayoutEffect(() => {
    mapInstanceRef.current?.resize();
  }, [size.w, size.h]);

  // MapLibre uses 512px tiles, so its camera zoom is one level below our 256px projection.
  useLayoutEffect(() => {
    mapInstanceRef.current?.jumpTo({ center: [center.lng, center.lat], zoom: zoom - 1 });
  }, [center.lat, center.lng, zoom]);

  const centerPx = project(center.lat, center.lng, zoom);
  const toScreen = (lat: number, lng: number) => {
    const p = project(lat, lng, zoom);
    return { x: p.x - centerPx.x + size.w / 2, y: p.y - centerPx.y + size.h / 2 };
  };

  // Keyless Esri raster tile fallback when WebGL is unavailable (skipped in air-gapped mode and when vector map runs).
  const tileZoom = Math.floor(zoom);
  const tileScale = 2 ** (zoom - tileZoom);
  const tileX = centerPx.x / tileScale;
  const tileY = centerPx.y / tileScale;
  const originX = Math.floor(tileX / TILE_SIZE) * TILE_SIZE;
  const originY = Math.floor(tileY / TILE_SIZE) * TILE_SIZE;
  const minX = Math.floor((tileX - size.w / (2 * tileScale)) / TILE_SIZE) - 1;
  const maxX = Math.floor((tileX + size.w / (2 * tileScale)) / TILE_SIZE) + 1;
  const minY = Math.floor((tileY - size.h / (2 * tileScale)) / TILE_SIZE) - 1;
  const maxY = Math.floor((tileY + size.h / (2 * tileScale)) / TILE_SIZE) + 1;
  const tiles = useMemo(() => {
    if (airGap || !useRasterFallback) return [];
    const out: { key: string; url: string; left: number; top: number }[] = [];
    const maxIndex = 2 ** tileZoom;
    for (let tx = minX; tx <= maxX; tx++) {
      for (let ty = minY; ty <= maxY; ty++) {
        if (ty < 0 || ty >= maxIndex) continue;
        const wrappedX = ((tx % maxIndex) + maxIndex) % maxIndex;
        const urls = fallbackTileUrls(tileStyle, isDark, tileZoom, wrappedX, ty);
        urls.forEach((url, layerIdx) => {
          out.push({
            key: `${styleKey}-${layerIdx}-${tileZoom}/${wrappedX}/${ty}/${tx}`,
            url,
            left: tx * TILE_SIZE - originX,
            top: ty * TILE_SIZE - originY,
          });
        });
      }
    }
    return out;
  }, [
    airGap,
    useRasterFallback,
    tileStyle,
    isDark,
    styleKey,
    minX,
    maxX,
    minY,
    maxY,
    originX,
    originY,
    tileZoom,
  ]);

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
    <div className="@container/map flex w-full min-w-0 flex-col gap-3">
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
                Prism
              </button>
              <button
                type="button"
                onClick={() => setTileStyle("street")}
                className={`h-7 rounded-xs px-2.5 text-micro font-medium ${tileStyle === "street" ? "bg-sheet font-semibold text-ink" : "text-ink-muted hover:text-ink"}`}
              >
                Street
              </button>
              <button
                type="button"
                onClick={() => setTileStyle("satellite")}
                className={`h-7 rounded-xs px-2.5 text-micro font-medium ${tileStyle === "satellite" ? "bg-sheet font-semibold text-ink" : "text-ink-muted hover:text-ink"}`}
              >
                Satellite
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
            onClick={() => moveCamera({ center: defaultCenter, zoom: initialZoom })}
          >
            Fit all
          </Button>
        </div>
      </div>

      <div data-map-layout className="grid grid-cols-1 gap-3 @[48rem]/map:grid-cols-[minmax(0,1fr)_268px]">
        <section
          ref={viewportRef}
          data-style={tileStyle}
          aria-label={str(props.title) || "Interactive OpenStreetMap"}
          className="tp-osm-viewport relative min-h-[380px] cursor-grab touch-none overscroll-contain overflow-clip rounded-md border border-line bg-frame select-none active:cursor-grabbing"
          onPointerDown={startPointer}
          onPointerMove={movePointer}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onLostPointerCapture={(e) => {
            if (e.target === e.currentTarget) endPointer(e);
          }}
          onPointerLeave={() => setHoverCoord(null)}
        >
          {/* Crisp coordinate grid visible while tiles load or in air-gapped mode */}
          <svg
            aria-hidden="true"
            viewBox="0 0 800 400"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-0 size-full opacity-35"
          >
            <defs>
              <pattern id="tp-osm-grid" width="40" height="40" patternUnits="userSpaceOnUse">
                <path d="M 40 0 L 0 0 0 40" fill="none" stroke="var(--color-line)" strokeWidth="1" />
              </pattern>
            </defs>
            <rect width="800" height="400" fill="url(#tp-osm-grid)" />
          </svg>

          {/* Vector basemap canvas (OpenFreeMap via MapLibre GL JS, keyless) */}
          {!airGap && !useRasterFallback ? (
            <div ref={mapCanvasRef} className="tp-maplibre-host pointer-events-none absolute inset-0" />
          ) : null}

          {/* Keyless raster tile fallback when WebGL is unavailable */}
          {tiles.length > 0 ? (
            <div
              className="pointer-events-none absolute inset-0 origin-top-left"
              style={{
                transform: `translate3d(${size.w / 2 - (tileX - originX) * tileScale}px, ${size.h / 2 - (tileY - originY) * tileScale}px, 0) scale(${tileScale})`,
              }}
            >
              {tiles.map((t) => (
                <img
                  key={t.key}
                  src={t.url}
                  alt=""
                  decoding="async"
                  className="tp-osm-tile absolute size-64 max-w-none transition-opacity duration-200"
                  style={{ transform: `translate3d(${t.left}px, ${t.top}px, 0)` }}
                  onError={(e) => {
                    e.currentTarget.style.opacity = "0";
                  }}
                />
              ))}
            </div>
          ) : null}

          {/* Luminous route line */}
          {showRoute && routeStops.length >= 2 ? (
            <svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full">
              <polyline
                points={routePointsAttr}
                fill="none"
                stroke="var(--color-accent)"
                strokeWidth="9"
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity="0.22"
              />
              <polyline
                points={routePointsAttr}
                fill="none"
                stroke="var(--color-accent)"
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          ) : null}

          {/* Modern circular markers with subtle selection halo and floating labels */}
          <div className="pointer-events-none absolute inset-0">
            {visiblePlaces.map((p, idx) => {
              const pos = toScreen(p.lat, p.lng);
              if (pos.x < -36 || pos.x > size.w + 36 || pos.y < -36 || pos.y > size.h + 36) return null;
              const isSelected = selectedId === p.id;
              const isHovered = hoveredId === p.id;
              const color = colorForCategory(p.category);
              return (
                <button
                  key={p.id}
                  type="button"
                  data-osm-marker
                  aria-label={p.name}
                  onMouseEnter={() => setHoveredId(p.id)}
                  onMouseLeave={() => setHoveredId((prev) => (prev === p.id ? null : prev))}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedId((prev) => (prev === p.id ? null : p.id));
                  }}
                  style={{ left: pos.x, top: pos.y }}
                  className={`pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 transition-transform duration-150 ${
                    isSelected ? "z-10 scale-110" : isHovered ? "z-[8] scale-105" : "z-[4]"
                  }`}
                >
                  <span className="relative flex items-center justify-center">
                    {isSelected ? (
                      <span
                        aria-hidden="true"
                        className="absolute -inset-2 rounded-full opacity-35"
                        style={{ background: color }}
                      />
                    ) : null}
                    <span
                      className="relative flex size-8 items-center justify-center rounded-full border-2 border-sheet shadow-[0_6px_16px_rgba(0,0,0,0.45)]"
                      style={{ background: color }}
                    >
                      <span className="font-mono text-[12px] font-semibold leading-none text-primary-content">
                        {p.icon ?? idx + 1}
                      </span>
                    </span>
                    {isHovered && !isSelected ? (
                      <span className="pointer-events-none absolute top-full mt-1.5 rounded-full border border-line bg-sheet/95 px-2.5 py-0.5 text-micro font-medium whitespace-nowrap text-ink shadow-float">
                        {p.name}
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })}

            {selectedPlace && selectedPos ? (
              <div
                data-osm-popup
                style={{
                  left: Math.max(132, Math.min(size.w - 132, selectedPos.x)),
                  top:
                    selectedPos.y < 190
                      ? Math.min(size.h - 148, selectedPos.y + 24)
                      : Math.max(180, selectedPos.y - 26),
                }}
                className={`pointer-events-auto absolute z-20 w-64 -translate-x-1/2 pointer-coarse:w-56 rounded-md border border-line bg-sheet/95 p-3.5 shadow-float backdrop-blur-md ${
                  selectedPos.y < 190 ? "" : "-translate-y-full"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <strong className="inline-flex items-center gap-1.5 font-display text-ui font-semibold text-ink">
                    {selectedPlace.icon ? <span aria-hidden="true">{selectedPlace.icon}</span> : null}
                    <span>{selectedPlace.name}</span>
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
                  <p className="mt-1.5 text-micro leading-relaxed text-ink-muted">{selectedPlace.note}</p>
                ) : null}
                <div className="mt-3 flex items-center justify-between gap-2">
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
            <div className="pointer-events-none absolute top-3 left-3 z-10 inline-flex items-center gap-2 rounded-full border border-line bg-sheet/85 px-3 py-1 font-mono text-micro text-ink backdrop-blur-md">
              <span aria-hidden="true" className="size-2 rounded-full bg-accent" />
              <span>
                {routeSummary.stops} stops · {routeSummary.km} km (~{routeSummary.estMin} min walk)
              </span>
            </div>
          ) : null}

          <div className="pointer-events-none absolute right-3 bottom-2.5 left-3 z-10 flex flex-col gap-2">
            <div className="pointer-events-auto flex flex-col self-end gap-0.5 rounded-sm border border-line bg-sheet/85 p-0.5 shadow-float backdrop-blur-md">
              <button
                type="button"
                aria-label="Zoom in"
                onClick={() => {
                  const current = cameraRef.current;
                  moveCamera({ ...current, zoom: clampZoom(current.zoom + 1) });
                }}
                className="flex size-8 items-center justify-center rounded-xs text-ink-muted hover:bg-wash hover:text-ink pointer-coarse:size-11"
              >
                <PlusIcon className="size-4" />
              </button>
              <button
                type="button"
                aria-label="Zoom out"
                onClick={() => {
                  const current = cameraRef.current;
                  moveCamera({ ...current, zoom: clampZoom(current.zoom - 1) });
                }}
                className="flex size-8 items-center justify-center rounded-xs text-ink-muted hover:bg-wash hover:text-ink pointer-coarse:size-11"
              >
                <MinusIcon className="size-4" />
              </button>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="rounded-full border border-line bg-sheet/80 px-2.5 py-0.5 font-mono text-micro text-ink-muted backdrop-blur-md">
                {readoutCoord.lat.toFixed(4)}, {readoutCoord.lng.toFixed(4)} · z{Number(zoom.toFixed(1))}
              </span>
              <a
                href={tileStyle === "satellite" ? "https://www.esri.com" : "https://openfreemap.org"}
                target="_blank"
                rel="noopener noreferrer"
                className="pointer-events-auto rounded-full border border-line bg-sheet/80 px-2.5 py-0.5 font-mono text-micro text-ink-muted backdrop-blur-md hover:text-ink"
              >
                {tileStyle === "satellite"
                  ? "© Esri · Maxar"
                  : useRasterFallback
                    ? "© Esri · © OpenStreetMap"
                    : "© OpenFreeMap · © OpenStreetMap"}
              </a>
            </div>
          </div>
        </section>

        {/* Companion searchable places list */}
        <div className="flex max-h-[380px] min-w-0 flex-col gap-2">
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
                      moveCamera({
                        center: { lat: p.lat, lng: p.lng },
                        zoom: Math.max(cameraRef.current.zoom, 15),
                      });
                    }}
                    className={`flex flex-col gap-1 rounded-sm border p-2.5 text-left transition-colors ${
                      selected
                        ? "border-[color-mix(in_oklab,var(--color-splash)_42%,transparent)] bg-[color-mix(in_oklab,var(--color-splash)_13%,var(--color-sheet))]"
                        : "border-line bg-well hover:bg-wash"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex min-w-0 items-center gap-1.5 text-ui font-semibold text-ink">
                        {p.icon ? (
                          <span aria-hidden="true" className="shrink-0 leading-none">
                            {p.icon}
                          </span>
                        ) : (
                          <span
                            className="size-2 shrink-0 rounded-full"
                            style={{ background: colorForCategory(p.category) }}
                          />
                        )}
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
