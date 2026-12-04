"use client";

/**
 * The surveillance map.
 *
 * One drawing surface, three levels of view, and a camera that moves between
 * them rather than cutting. The cut is what the camera is for: a user who
 * clicks a region and is shown a different picture has to work out what they
 * are looking at, while a user who watches the country zoom in already knows.
 *
 * Everything the map draws comes from two places and neither is guessed here.
 * The outlines are the bundled geometry (ADR-0007); the colours, counts and
 * alerts are the `/map` endpoint, which applies the caller's scope and the
 * thresholds an administrator configured. This component decides nothing
 * about what a laboratory's colour means.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { MapArea, MapFacility, MapPayload } from "@/lib/api";
import {
  type Camera,
  type Geography,
  type Shape,
  WHOLE,
  frame,
  loadGeography,
  project,
  union,
} from "@/lib/geography";

type Level = "national" | "region" | "district";

/**
 * How far the pointer must travel before a press counts as a drag.
 *
 * Without a threshold every click is also a one-pixel pan, and — worse — the
 * pointer capture a drag needs would steal the click from the shape under it.
 */
const DRAG_THRESHOLD = 4;

/** How far a caller may zoom out, as the API reports it. */
const CEILING_LEVEL: Record<string, Level> = {
  national: "national",
  region: "region",
  district: "district",
  facility: "district",
};

interface View {
  level: Level;
  regionCode: string | null;
  districtCode: string | null;
}

interface Hover {
  /** Client coordinates, so the card can follow the pointer without re-layout. */
  x: number;
  y: number;
  title: string;
  subtitle: string;
  lines: string[];
  tone: string;
}

export function SurveillanceMap({
  data,
  onFacility,
}: {
  data: MapPayload;
  onFacility?: (facility: MapFacility) => void;
}) {
  const ceiling = CEILING_LEVEL[data.ceiling] ?? "national";

  const [regions, setRegions] = useState<Geography | null>(null);
  const [districts, setDistricts] = useState<Geography | null>(null);
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState<View>(() => openingView(data, ceiling));
  const [hover, setHover] = useState<Hover | null>(null);
  const [dragging, setDragging] = useState(false);
  const surface = useRef<SVGSVGElement>(null);
  const [panelAspect, setPanelAspect] = useState(0);
  const drag = useRef<{ x: number; y: number; camera: Camera } | null>(null);

  useEffect(() => {
    const element = surface.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (height > 0) setPanelAspect(width / height);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let live = true;
    loadGeography("regions")
      .then((loaded) => live && setRegions(loaded))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, []);

  // Districts arrive on the first drill-down, and on mount for a caller whose
  // view already starts below the national level — a regional administrator
  // opens inside their own region, so waiting for a click they will never
  // make would leave them looking at an empty outline.
  const unplaced = useMemo(
    () => data.facilities.some((facility) => facility.latitude === null),
    [data.facilities],
  );
  const needDistricts = view.level !== "national" || unplaced;
  useEffect(() => {
    if (!needDistricts || districts) return;
    let live = true;
    loadGeography("districts")
      .then((loaded) => live && setDistricts(loaded))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [needDistricts, districts]);

  const byRegionCode = useMemo(() => index(data.regions), [data.regions]);
  const byDistrictCode = useMemo(() => index(data.districts), [data.districts]);

  const districtShapes = useMemo(() => {
    if (!districts || !view.regionCode) return [];
    return districts.shapes.filter((shape) => shape.region === view.regionCode);
  }, [districts, view.regionCode]);

  // Pins are placed from their own coordinates where a laboratory has them,
  // and from their district's centroid where nobody has recorded any. Dropping
  // the unplaced ones would make a real laboratory invisible on a map of
  // laboratories, which reads as a laboratory that does not exist.
  const pins = useMemo(() => {
    if (!regions) return [];
    const centroids = new Map(
      (districts?.shapes ?? []).map((shape) => [shape.code, shape.centroid]),
    );
    return data.facilities
      .filter((facility) => inView(facility, view))
      .map((facility) => {
        const placed =
          facility.latitude !== null && facility.longitude !== null
            ? project(regions.projection, facility.latitude, facility.longitude)
            : (centroids.get(facility.district_boundary_code ?? "") ?? null);
        return placed ? { facility, at: placed, approximate: facility.latitude === null } : null;
      })
      .filter((pin): pin is { facility: MapFacility; at: [number, number]; approximate: boolean } =>
        Boolean(pin),
      );
  }, [regions, districts, data.facilities, view]);

  // The camera frames against the surface actually on screen, not against the
  // full square: framing to a box a quarter of which is never drawn would
  // offset every zoom to the left.
  const surfaceBounds = useMemo<[number, number, number, number]>(() => {
    if (!regions) return [0, 0, 1000, 1000];
    const box = union(regions.shapes) ?? regions.viewBox;
    return [
      box[0] - MARGIN,
      box[1] - MARGIN,
      box[2] - box[0] + MARGIN * 2,
      box[3] - box[1] + MARGIN * 2,
    ];
  }, [regions]);

  // SVG does not clip to the viewBox, so a panel wider than the surface shows
  // the surface at full height *plus* whatever lies beyond it left and right.
  // Framing against the viewBox alone therefore under-zooms by exactly that
  // ratio, and a region fills half the panel it was meant to fill.
  const visible = useMemo<[number, number, number, number]>(() => {
    const [x, y, width, height] = surfaceBounds;
    if (panelAspect <= 0) return surfaceBounds;
    const surfaceAspect = width / height;
    if (panelAspect > surfaceAspect) {
      const shown = height * panelAspect;
      return [x - (shown - width) / 2, y, shown, height];
    }
    const shown = width / panelAspect;
    return [x, y - (shown - height) / 2, width, shown];
  }, [surfaceBounds, panelAspect]);

  const camera = useMemo(() => {
    if (!regions) return WHOLE;
    if (view.level === "national") return WHOLE;
    if (view.level === "district" && view.districtCode) {
      const shape = districtShapes.find((d) => d.code === view.districtCode);
      if (shape) return frame(shape.bounds, visible, 0.12);
    }
    const region = regions.shapes.find((r) => r.code === view.regionCode);
    if (region) return frame(region.bounds, visible, 0.08);
    const box = union(districtShapes);
    return box ? frame(box, visible, 0.08) : WHOLE;
  }, [regions, districtShapes, visible, view]);

  // Panning sets the camera directly, so it tracks the pointer rather than
  // easing towards it. `manual` wins until the view changes, which is what
  // makes a drag feel attached and a drill-down feel like a camera move.
  const [manual, setManual] = useState<Camera | null>(null);
  useEffect(() => setManual(null), [view]);
  const active = manual ?? camera;

  const moveTo = useCallback(
    (next: View) => {
      const clamped = clamp(next, ceiling, data);
      setHover(null);
      setView(clamped);
    },
    [ceiling, data],
  );

  const onPointerDown = (event: React.PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return;
    // Deliberately no pointer capture here. Capturing on pointerdown
    // redirects the whole gesture — including the click — to the element that
    // took it, so every click on a region or a pin was delivered to the
    // surface instead and the map never drilled in. Capture is taken below,
    // once the pointer has moved far enough that this is a drag and not a
    // click that wobbled.
    drag.current = { x: event.clientX, y: event.clientY, camera: active };
  };

  const onPointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
    const from = drag.current;
    if (!from || !surface.current || !regions) return;

    const travelled = Math.hypot(event.clientX - from.x, event.clientY - from.y);
    if (!dragging) {
      if (travelled < DRAG_THRESHOLD) return;
      setDragging(true);
      event.currentTarget.setPointerCapture(event.pointerId);
    }

    const box = surface.current.getBoundingClientRect();
    // Client pixels to user units: the surface is a thousand units wide
    // however large the element is, so one screen pixel is more than one unit.
    const unit = surfaceBounds[2] / box.width;
    setManual({
      k: from.camera.k,
      x: from.camera.x + (event.clientX - from.x) * unit,
      y: from.camera.y + (event.clientY - from.y) * unit,
    });
  };

  const endDrag = (event: React.PointerEvent<SVGSVGElement>) => {
    drag.current = null;
    if (dragging) setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  if (failed) {
    return (
      <div className="flex h-full min-h-[22rem] items-center justify-center rounded-[--radius-card] border border-line bg-surface-muted">
        <p className="text-sm text-ink-muted">The map outlines could not be loaded.</p>
      </div>
    );
  }

  const ready = regions !== null && (view.level === "national" || districts !== null);
  const regionTone = (code: string) => tone(byRegionCode.get(code));
  const districtTone = (code: string) => tone(byDistrictCode.get(code));

  return (
    <div className="relative h-full">
      <svg
        ref={surface}
        viewBox={surfaceBox(regions)}
        className={`map-surface ${dragging ? "is-dragging" : ""}`}
        role="group"
        aria-label="Surveillance map"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={() => setHover(null)}
      >
        <g
          className="map-camera"
          style={
            {
              "--cam-x": active.x,
              "--cam-y": active.y,
              "--cam-k": active.k,
            } as React.CSSProperties
          }
        >
          {regions?.shapes.map((shape) => {
            const area = byRegionCode.get(shape.code);
            const dimmed = view.regionCode !== null && view.regionCode !== shape.code;
            return (
              <path
                key={shape.code}
                d={shape.d}
                className={`map-area tone-${regionTone(shape.code)} ${dimmed ? "is-dimmed" : ""}`}
                tabIndex={area && ceiling === "national" ? 0 : -1}
                role={area ? "button" : undefined}
                aria-label={area ? `${shape.name}, ${describe(area)}` : shape.name}
                onClick={() =>
                  area && moveTo({ level: "region", regionCode: shape.code, districtCode: null })
                }
                onKeyDown={(event) =>
                  event.key === "Enter" &&
                  area &&
                  moveTo({ level: "region", regionCode: shape.code, districtCode: null })
                }
                onPointerMove={(event) =>
                  area && setHover(areaHover(event, shape.name, area, "Region"))
                }
              />
            );
          })}

          {view.level !== "national" &&
            districtShapes.map((shape) => {
              const area = byDistrictCode.get(shape.code);
              const dimmed = view.districtCode !== null && view.districtCode !== shape.code;
              return (
                <path
                  key={shape.code}
                  d={shape.d}
                  className={`map-area is-district tone-${districtTone(shape.code)} ${
                    dimmed ? "is-dimmed" : ""
                  }`}
                  tabIndex={area ? 0 : -1}
                  role={area ? "button" : undefined}
                  aria-label={area ? `${shape.name}, ${describe(area)}` : shape.name}
                  onClick={() =>
                    area &&
                    moveTo({
                      level: "district",
                      regionCode: shape.region ?? view.regionCode,
                      districtCode: shape.code,
                    })
                  }
                  onKeyDown={(event) =>
                    event.key === "Enter" &&
                    area &&
                    moveTo({
                      level: "district",
                      regionCode: shape.region ?? view.regionCode,
                      districtCode: shape.code,
                    })
                  }
                  onPointerMove={(event) =>
                    area && setHover(areaHover(event, shape.name, area, "District"))
                  }
                />
              );
            })}

          <g className="map-pins">
            {pins.map(({ facility, at, approximate }) => (
              <g
                key={facility.id}
                className="map-pin-anchor"
                style={{ "--pin-x": at[0], "--pin-y": at[1] } as React.CSSProperties}
              >
                <circle
                  r={7}
                  className={`map-pin tone-${facility.tone} ${
                    facility.is_syncing ? "is-syncing" : ""
                  } ${approximate ? "is-approximate" : ""}`}
                  tabIndex={0}
                  role="button"
                  aria-label={`${facility.name}, ${describe(facility)}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onFacility?.(facility);
                  }}
                  onKeyDown={(event) => event.key === "Enter" && onFacility?.(facility)}
                  onPointerMove={(event) => {
                    event.stopPropagation();
                    setHover(facilityHover(event, facility, approximate));
                  }}
                />
                {facility.is_syncing ? <circle r={7} className="map-pin-pulse" /> : null}
              </g>
            ))}
          </g>
        </g>
      </svg>

      {!ready ? (
        <div className="absolute inset-0 flex items-center justify-center">
          <div className="skeleton h-40 w-40 rounded-full" />
        </div>
      ) : null}

      <MapControls
        view={view}
        ceiling={ceiling}
        regionName={byRegionCode.get(view.regionCode ?? "")?.name}
        districtName={byDistrictCode.get(view.districtCode ?? "")?.name}
        onUp={() => moveTo(up(view, ceiling))}
        canGoUp={canGoUp(view, ceiling)}
      />

      <Legend bands={data.bands} />

      {hover ? <HoverCard hover={hover} /> : null}
    </div>
  );
}

/* -------------------------------------------------------------------------
 * Chrome
 * ---------------------------------------------------------------------- */

function MapControls({
  view,
  ceiling,
  regionName,
  districtName,
  onUp,
  canGoUp,
}: {
  view: View;
  ceiling: Level;
  regionName?: string;
  districtName?: string;
  onUp: () => void;
  canGoUp: boolean;
}) {
  const here =
    view.level === "district"
      ? (districtName ?? "District")
      : view.level === "region"
        ? (regionName ?? "Region")
        : ceiling === "national"
          ? "National"
          : (regionName ?? "Region");

  return (
    <div className="pointer-events-none absolute left-3 top-3 flex items-center gap-2">
      {canGoUp ? (
        <button
          type="button"
          onClick={onUp}
          className="map-chip pointer-events-auto"
          aria-label="Zoom out one level"
        >
          ←
        </button>
      ) : null}
      <span className="map-chip">{here}</span>
    </div>
  );
}

function Legend({ bands }: { bands: MapPayload["bands"] }) {
  const entries: [string, string][] = [
    ["green", `under ${bands.amber_at}%`],
    ["amber", `${bands.amber_at}–${bands.red_at}%`],
    ["red", `${bands.red_at}%+ or alert`],
    ["quiet", `under n=${bands.minimum_isolates}`],
  ];
  return (
    <ul className="absolute bottom-3 left-3 flex flex-wrap gap-x-3 gap-y-1">
      {entries.map(([key, label]) => (
        <li key={key} className="flex items-center gap-1.5 text-[11px] text-ink-muted">
          <span className={`map-swatch tone-${key}`} aria-hidden />
          {label}
        </li>
      ))}
    </ul>
  );
}

/**
 * The hover card.
 *
 * Positioned from the pointer's own client coordinates rather than anchored to
 * the shape, because the thing being hovered may be the size of the whole
 * panel or the size of a full stop.
 */
function HoverCard({ hover }: { hover: Hover }) {
  return (
    <div
      className="map-hover"
      style={{ left: hover.x, top: hover.y }}
      role="tooltip"
      aria-hidden
    >
      <div className="flex items-baseline gap-2">
        <span className={`map-swatch tone-${hover.tone}`} aria-hidden />
        <p className="text-xs font-medium text-ink">{hover.title}</p>
      </div>
      <p className="tabular mt-0.5 text-[11px] text-ink-muted">{hover.subtitle}</p>
      {hover.lines.map((line) => (
        <p key={line} className="tabular mt-0.5 text-[11px] text-ink-muted">
          {line}
        </p>
      ))}
    </div>
  );
}

/* -------------------------------------------------------------------------
 * View arithmetic
 * ---------------------------------------------------------------------- */

/**
 * The part of the drawing surface worth showing, with a margin.
 *
 * The geometry is fitted into a square, and Ghana is appreciably taller than
 * it is wide, so a quarter of that square is empty on either side. Drawing
 * the whole of it letterboxes the country inside its own panel and makes
 * every outline smaller than it needs to be. The margin is there because the
 * fit is edge to edge vertically: without it the southern coast and the pins
 * on it sit flush against the container and a pin's outer half is clipped.
 */
const MARGIN = 26;

function surfaceBox(regions: Geography | null) {
  if (!regions) return "0 0 1000 1000";
  const box = union(regions.shapes) ?? regions.viewBox;
  return [
    box[0] - MARGIN,
    box[1] - MARGIN,
    box[2] - box[0] + MARGIN * 2,
    box[3] - box[1] + MARGIN * 2,
  ].join(" ");
}

function index<T extends { boundary_code: string | null }>(areas: T[]) {
  const map = new Map<string, T>();
  for (const area of areas) if (area.boundary_code) map.set(area.boundary_code, area);
  return map;
}

/** Where this caller's map opens: their own ground, not a country they cannot read. */
function openingView(data: MapPayload, ceiling: Level): View {
  if (ceiling === "district" || data.home_district_boundary_code) {
    return {
      level: "district",
      regionCode: data.home_region_boundary_code,
      districtCode: data.home_district_boundary_code,
    };
  }
  if (ceiling === "region" || data.home_region_boundary_code) {
    return { level: "region", regionCode: data.home_region_boundary_code, districtCode: null };
  }
  return { level: "national", regionCode: null, districtCode: null };
}

/**
 * Keep a requested view inside what this caller may see.
 *
 * Belt and braces. The API already refuses to return a place out of scope, so
 * a view pointing at one would draw nothing — but "nothing" and "not allowed"
 * look identical on a map, and only one of them is true.
 */
function clamp(view: View, ceiling: Level, data: MapPayload): View {
  if (ceiling === "national") return view;
  if (ceiling === "region") {
    return view.regionCode === data.home_region_boundary_code
      ? view
      : { level: "region", regionCode: data.home_region_boundary_code, districtCode: null };
  }
  return {
    level: "district",
    regionCode: data.home_region_boundary_code,
    districtCode: data.home_district_boundary_code,
  };
}

function canGoUp(view: View, ceiling: Level) {
  if (view.level === "district") return ceiling !== "district";
  if (view.level === "region") return ceiling === "national";
  return false;
}

function up(view: View, ceiling: Level): View {
  if (view.level === "district") {
    return { level: "region", regionCode: view.regionCode, districtCode: null };
  }
  if (ceiling === "national") return { level: "national", regionCode: null, districtCode: null };
  return view;
}

function inView(facility: MapFacility, view: View) {
  if (view.level === "national") return true;
  if (view.level === "region") return facility.region_boundary_code === view.regionCode;
  return facility.district_boundary_code === view.districtCode;
}

function tone(area: MapArea | undefined) {
  return area?.tone ?? "none";
}

/* -------------------------------------------------------------------------
 * What a hover says
 * ---------------------------------------------------------------------- */

const COUNT = new Intl.NumberFormat();

function describe(place: MapArea | MapFacility) {
  if (place.isolate_count === 0) return "no isolates reported";
  if (place.resistant_percent === null) return `${COUNT.format(place.isolate_count)} isolates`;
  return `${place.resistant_percent}% non-susceptible, n=${COUNT.format(place.isolate_count)}`;
}

function areaHover(
  event: React.PointerEvent,
  name: string,
  area: MapArea,
  kind: string,
): Hover {
  const lines = [
    `${area.reporting_facilities} of ${area.facilities} laboratories reporting`,
    ...area.alerts.slice(0, 2).map((alert) => `${alert.label} · ${COUNT.format(alert.count)}`),
  ];
  return {
    x: event.clientX,
    y: event.clientY,
    title: name,
    subtitle: `${kind} · ${describe(area)}`,
    lines,
    tone: area.tone,
  };
}

function facilityHover(
  event: React.PointerEvent,
  facility: MapFacility,
  approximate: boolean,
): Hover {
  const lines = facility.alerts
    .slice(0, 3)
    .map((alert) => `${alert.label} · ${COUNT.format(alert.count)}`);
  if (facility.is_syncing) lines.unshift("Receiving results");
  if (approximate) lines.push("Position approximate: district centre");
  return {
    x: event.clientX,
    y: event.clientY,
    title: facility.name,
    subtitle: `${facility.code} · ${describe(facility)}`,
    lines,
    tone: facility.tone,
  };
}
