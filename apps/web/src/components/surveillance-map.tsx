"use client";

/**
 * The surveillance map.
 *
 * One drawing surface, three levels of view, and a camera that moves between
 * them rather than cutting. The cut is what the camera is for: a user who
 * clicks a region and is shown a different picture has to work out what they
 * are looking at, while a user who watches the country zoom in already knows.
 *
 * Two gestures, kept apart on purpose. A *click* asks what is happening here,
 * and is answered by the antibiogram filtered to that place — the map draws a
 * figure, and clicking it goes to the working that produced it. *Zoom* asks to
 * see more closely, and is the wheel, the two camera buttons, and the badge
 * that appears on the place under the pointer. Collapsing the two into one
 * click is what made the map a thing you could only look at: every attempt to
 * read a district either navigated away or never reached it.
 *
 * Everything the map draws comes from two places and neither is guessed here.
 * The outlines are the bundled geometry (ADR-0007); the colours, counts and
 * alerts are the `/map` endpoint, which applies the caller's scope and the
 * thresholds an administrator configured. This component decides nothing
 * about what a laboratory's colour means.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { HoverCard, type MapCard } from "@/components/map-card";
import type { MapArea, MapFacility, MapPayload } from "@/lib/api";
import {
  type Camera,
  type Geography,
  WHOLE,
  frame,
  loadGeography,
  project,
  union,
} from "@/lib/geography";

type Level = "national" | "region" | "district";

/** What a click asks for: the patterns of one place. */
export interface MapTarget {
  kind: "region" | "district" | "facility";
  id: string;
  name: string;
}

/**
 * How far the pointer must travel before a press counts as a drag.
 *
 * Without a threshold every click is also a one-pixel pan, and — worse — the
 * pointer capture a drag needs would steal the click from the shape under it.
 */
const DRAG_THRESHOLD = 4;

/** How far the camera may push past the framing of the current level. */
const MAX_ZOOM = 6;

/** One press of a camera button. */
const ZOOM_STEP = 1.5;

/**
 * The absolute scale the camera will not pass.
 *
 * The outlines are simplified so the bundled files stay small, and past this
 * the simplification itself becomes the thing on screen: a coastline drawn as
 * four straight lines. The limit is lower than `MAX_ZOOM` allows inside a
 * single district, which already frames at up to fourteen.
 */
const MAX_SCALE = 24;

/**
 * The zoom at which districts appear over the whole country.
 *
 * Entering a region reveals its districts whatever the zoom; this is the other
 * half of the same promise, for a user who would rather wheel into the middle
 * of the country than pick a region first.
 */
const DISTRICTS_AT = 1.8;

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

/**
 * The last place the pointer was over, which the chrome offers to zoom into.
 *
 * Sticky on purpose. The obvious place for a "zoom into this" affordance is on
 * the shape itself, and that is where it was — but a shape's centre is exactly
 * where laboratories with no recorded coordinates are drawn, so on the
 * districts that most need opening up the badge sat under a pin. Remembering
 * the place instead lets the button live in the chrome, where it can always be
 * reached, and stay there long enough for the pointer to travel to it.
 */
interface Spot {
  code: string;
  name: string;
  level: "region" | "district";
}

export function SurveillanceMap({
  data,
  onOpen,
  changed,
  live,
}: {
  data: MapPayload;
  /** Where a click goes. Routing is the page's business — a component that
   * navigates is a component that cannot be rendered anywhere else. */
  onOpen?: (target: MapTarget) => void;
  /** Place and facility identifiers whose figures have just moved. They are
   * marked for a moment, because a map that changes while somebody is reading
   * it should say which part of it did. */
  changed?: ReadonlySet<string>;
  /** When the figures were last refreshed, if they are being refreshed at all. */
  live?: number | null;
}) {
  const ceiling = CEILING_LEVEL[data.ceiling] ?? "national";

  const [regions, setRegions] = useState<Geography | null>(null);
  const [districts, setDistricts] = useState<Geography | null>(null);
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState<View>(() => openingView(data, ceiling));
  const [card, setCard] = useState<MapCard | null>(null);
  const [spot, setSpot] = useState<Spot | null>(null);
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

  const byRegionCode = useMemo(() => index(data.regions), [data.regions]);
  const byDistrictCode = useMemo(() => index(data.districts), [data.districts]);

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

  // The framing of the current level. Free zoom and panning are held apart
  // from it in `manual`, so leaving a region always returns to a known frame
  // rather than to wherever the last gesture happened to leave the camera.
  const framed = useMemo(() => {
    if (!regions) return WHOLE;
    if (view.level === "national") return WHOLE;
    if (view.level === "district" && view.districtCode && districts) {
      const shape = districts.shapes.find((d) => d.code === view.districtCode);
      if (shape) return frame(shape.bounds, visible, 0.12);
    }
    const region = regions.shapes.find((r) => r.code === view.regionCode);
    if (region) return frame(region.bounds, visible, 0.08);
    return WHOLE;
  }, [regions, districts, visible, view]);

  // Panning and wheel zoom set the camera directly, so they track the pointer
  // rather than easing towards it. `manual` wins until the view changes, which
  // is what makes a drag feel attached and a drill-down feel like a move.
  const [manual, setManual] = useState<Camera | null>(null);
  useEffect(() => setManual(null), [view]);
  const active = manual ?? framed;
  const zoom = active.k / framed.k;

  // Districts arrive on the first drill-down, on the first deep zoom, and on
  // mount for a caller whose view already starts below the national level — a
  // regional administrator opens inside their own region, so waiting for a
  // click they will never make would leave them looking at an empty outline.
  const unplaced = useMemo(
    () => data.facilities.some((facility) => facility.latitude === null),
    [data.facilities],
  );
  const showDistricts = view.level !== "national" || zoom >= DISTRICTS_AT;
  const needDistricts = showDistricts || unplaced;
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

  const districtShapes = useMemo(() => {
    if (!districts) return [];
    if (view.regionCode) return districts.shapes.filter((s) => s.region === view.regionCode);
    return districts.shapes;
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
      .filter(
        (
          pin,
        ): pin is {
          facility: MapFacility;
          at: [number, number];
          approximate: boolean;
        } => Boolean(pin),
      );
  }, [regions, districts, data.facilities, view]);

  const moveTo = useCallback(
    (next: View) => {
      setCard(null);
      setSpot(null);
      setView(clamp(next, ceiling, data));
    },
    [ceiling, data],
  );

  const open = useCallback(
    (target: MapTarget) => {
      setCard(null);
      onOpen?.(target);
    },
    [onOpen],
  );

  /** Zoom about a point in surface units, or about the middle of the panel. */
  const zoomBy = useCallback(
    (factor: number, anchor?: [number, number]) => {
      const base = manual ?? framed;
      const now = base.k / framed.k;
      const ceilingZoom = Math.max(1, Math.min(MAX_ZOOM, MAX_SCALE / framed.k));
      const next = Math.min(Math.max(now * factor, 1), ceilingZoom);
      if (Math.abs(next - now) < 0.001) return;
      const step = next / now;
      const point = anchor ?? [visible[0] + visible[2] / 2, visible[1] + visible[3] / 2];
      setCard(null);
      setManual({
        k: base.k * step,
        x: point[0] - step * (point[0] - base.x),
        y: point[1] - step * (point[1] - base.y),
      });
    },
    [manual, framed, visible],
  );

  // A non-passive listener, because React's own wheel handler cannot call
  // preventDefault — and without that the page scrolls away underneath the
  // gesture that was meant to zoom the map.
  useEffect(() => {
    const element = surface.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      zoomBy(Math.exp(-event.deltaY * 0.0016), pointerIn(element, event));
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [zoomBy]);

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
      setCard(null);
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

  const regionLayer = useMemo(() => {
    if (!regions) return null;
    return regions.shapes.map((shape, order) => {
      const area = byRegionCode.get(shape.code);
      const dimmed = view.regionCode !== null && view.regionCode !== shape.code;
      const enter = () => moveTo({ level: "region", regionCode: shape.code, districtCode: null });
      return (
        <path
          key={shape.code}
          d={shape.d}
          className={`map-area tone-${tone(area)} ${dimmed ? "is-dimmed" : ""} ${
            area && changed?.has(area.id) ? "is-changed" : ""
          }`}
          style={{ "--order": order } as React.CSSProperties}
          tabIndex={area && ceiling === "national" ? 0 : -1}
          role={area ? "button" : undefined}
          aria-label={area ? `${shape.name}, ${describe(area)}` : shape.name}
          onClick={() => area && open({ kind: "region", id: area.id, name: area.name })}
          onKeyDown={(event) => {
            if (!area) return;
            if (event.key === "Enter") open({ kind: "region", id: area.id, name: area.name });
            if (event.key === "+" || event.key === "=") enter();
          }}
          onPointerMove={(event) => {
            if (!area) return;
            setCard(areaCard(event, shape.name, area, "Region"));
            remember(setSpot, {
              code: shape.code,
              name: shape.name,
              level: "region",
            });
          }}
        />
      );
    });
  }, [regions, byRegionCode, view.regionCode, ceiling, moveTo, open, changed]);

  const districtLayer = useMemo(() => {
    if (!showDistricts) return null;
    return districtShapes.map((shape, order) => {
      const area = byDistrictCode.get(shape.code);
      const dimmed = view.districtCode !== null && view.districtCode !== shape.code;
      const enter = () =>
        moveTo({
          level: "district",
          regionCode: shape.region ?? view.regionCode,
          districtCode: shape.code,
        });
      return (
        <path
          key={shape.code}
          d={shape.d}
          className={`map-area is-district tone-${tone(area)} ${dimmed ? "is-dimmed" : ""} ${
            area && changed?.has(area.id) ? "is-changed" : ""
          }`}
          style={{ "--order": order } as React.CSSProperties}
          tabIndex={area ? 0 : -1}
          role={area ? "button" : undefined}
          aria-label={area ? `${shape.name}, ${describe(area)}` : shape.name}
          onClick={() => area && open({ kind: "district", id: area.id, name: area.name })}
          onKeyDown={(event) => {
            if (!area) return;
            if (event.key === "Enter") open({ kind: "district", id: area.id, name: area.name });
            if (event.key === "+" || event.key === "=") enter();
          }}
          onPointerMove={(event) => {
            if (!area) return;
            setCard(areaCard(event, shape.name, area, "District"));
            remember(setSpot, {
              code: shape.code,
              name: shape.name,
              level: "district",
            });
          }}
        />
      );
    });
  }, [
    showDistricts,
    districtShapes,
    byDistrictCode,
    view.districtCode,
    view.regionCode,
    moveTo,
    open,
    changed,
  ]);

  // Region borders again, over the districts: a region boundary that is only
  // the edge of a fill disappears the moment districts are drawn on top of it,
  // and with it the one line that says which region a district is in.
  const borderLayer = useMemo(() => {
    if (!regions) return null;
    return (
      <g className="map-borders" aria-hidden>
        {regions.shapes.map((shape) => (
          <path
            key={shape.code}
            d={shape.d}
            className={`map-border ${
              view.regionCode !== null && view.regionCode !== shape.code ? "is-dimmed" : ""
            }`}
          />
        ))}
      </g>
    );
  }, [regions, view.regionCode]);

  const pinLayer = useMemo(
    () => (
      <g className="map-pins">
        {pins.map(({ facility, at, approximate }, order) => (
          <g
            key={facility.id}
            className="map-pin-anchor"
            style={
              {
                "--pin-x": at[0],
                "--pin-y": at[1],
                "--order": order,
              } as React.CSSProperties
            }
          >
            {facility.is_syncing ? <circle r={7} className="map-pin-pulse" /> : null}
            <circle
              r={7}
              className={`map-pin tone-${facility.tone} ${
                facility.is_syncing ? "is-syncing" : ""
              } ${approximate ? "is-approximate" : ""} ${
                changed?.has(facility.id) ? "is-changed" : ""
              }`}
              tabIndex={0}
              role="button"
              aria-label={`${facility.name}, ${describe(facility)}`}
              onClick={(event) => {
                event.stopPropagation();
                open({
                  kind: "facility",
                  id: facility.id,
                  name: facility.name,
                });
              }}
              onKeyDown={(event) =>
                event.key === "Enter" &&
                open({ kind: "facility", id: facility.id, name: facility.name })
              }
              onPointerMove={(event) => {
                event.stopPropagation();
                setCard(facilityCard(event, facility, approximate));
              }}
            />
          </g>
        ))}
      </g>
    ),
    [pins, open, changed],
  );

  // What the chrome offers to open up: the last place the pointer was over,
  // unless that is already the place being looked at.
  const zoomInto = useMemo(() => {
    if (!spot) return null;
    const shapes = spot.level === "region" ? (regions?.shapes ?? []) : districtShapes;
    const shape = shapes.find((s) => s.code === spot.code);
    if (!shape) return null;
    const already =
      spot.level === "region" ? view.regionCode === shape.code : view.districtCode === shape.code;
    if (already) return null;
    return {
      name: shape.name,
      go: () =>
        moveTo(
          spot.level === "region"
            ? { level: "region", regionCode: shape.code, districtCode: null }
            : {
                level: "district",
                regionCode: shape.region ?? view.regionCode,
                districtCode: shape.code,
              },
        ),
    };
  }, [spot, regions, districtShapes, view, moveTo]);

  if (failed) {
    return (
      <div className="flex h-full min-h-[22rem] items-center justify-center rounded-[--radius-card] border border-line bg-surface-muted">
        <p className="text-sm text-ink-muted">The map outlines could not be loaded.</p>
      </div>
    );
  }

  const ready = regions !== null && (!showDistricts || districts !== null);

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
        onPointerLeave={() => setCard(null)}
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
          {regionLayer}
          {districtLayer}
          {borderLayer}
          {pinLayer}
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
        zoomInto={zoomInto}
        onZoomIn={() => zoomBy(ZOOM_STEP)}
        onZoomOut={() => zoomBy(1 / ZOOM_STEP)}
        canZoomIn={zoom < MAX_ZOOM - 0.001}
        canZoomOut={zoom > 1.001}
      />

      <Legend bands={data.bands} />

      {live ? <LiveChip at={live} /> : null}

      {card ? <HoverCard card={card} /> : null}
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
  zoomInto,
  onZoomIn,
  onZoomOut,
  canZoomIn,
  canZoomOut,
}: {
  view: View;
  ceiling: Level;
  regionName?: string;
  districtName?: string;
  onUp: () => void;
  canGoUp: boolean;
  zoomInto: { name: string; go: () => void } | null;
  onZoomIn: () => void;
  onZoomOut: () => void;
  canZoomIn: boolean;
  canZoomOut: boolean;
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
    <>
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
        {zoomInto ? (
          <button
            type="button"
            onClick={zoomInto.go}
            className="map-chip map-into pointer-events-auto"
          >
            <span aria-hidden>⊕</span>
            {zoomInto.name}
          </button>
        ) : null}
      </div>

      <div className="absolute right-3 top-3 flex flex-col gap-1">
        <button
          type="button"
          onClick={onZoomIn}
          disabled={!canZoomIn}
          className="map-chip map-zoom"
          aria-label="Zoom in"
        >
          +
        </button>
        <button
          type="button"
          onClick={onZoomOut}
          disabled={!canZoomOut}
          className="map-chip map-zoom"
          aria-label="Zoom out"
        >
          −
        </button>
      </div>
    </>
  );
}

/**
 * That the figures are current, and as of when.
 *
 * Small, but it is the difference between a colour somebody trusts and a
 * colour somebody has to go and check. Without it a map polled every thirty
 * seconds and a map rendered at nine this morning look exactly alike.
 */
function LiveChip({ at }: { at: number }) {
  return (
    <span className="map-chip map-live absolute bottom-3 right-3">
      <span className="map-live-dot" aria-hidden />
      {CLOCK.format(at)}
    </span>
  );
}

const CLOCK = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});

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

/** A client point in the surface's own units, exactly — viewBox scaling and all. */
function pointerIn(
  svg: SVGSVGElement,
  event: { clientX: number; clientY: number },
): [number, number] | undefined {
  const matrix = svg.getScreenCTM();
  if (!matrix) return undefined;
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
  return [point.x, point.y];
}

/** Keep the same spot object while the pointer stays on one shape, so moving
 * across a district does not re-run everything that watches it. */
function remember(set: (next: (current: Spot | null) => Spot | null) => void, spot: Spot) {
  set((current) => (current?.code === spot.code ? current : spot));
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
    return {
      level: "region",
      regionCode: data.home_region_boundary_code,
      districtCode: null,
    };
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
      : {
          level: "region",
          regionCode: data.home_region_boundary_code,
          districtCode: null,
        };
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

function areaCard(event: React.PointerEvent, name: string, area: MapArea, kind: string): MapCard {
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

function facilityCard(
  event: React.PointerEvent,
  facility: MapFacility,
  approximate: boolean,
): MapCard {
  const lines = facility.alerts
    .slice(0, 3)
    .map((alert) => `${alert.label} · ${COUNT.format(alert.count)}`);
  if (facility.is_syncing) lines.unshift("Receiving results");
  if (facility.isolate_count === 0) lines.push(statusLine(facility.status));
  if (approximate) lines.push("Position approximate: district centre");
  return {
    x: event.clientX,
    y: event.clientY,
    title: facility.name,
    subtitle: `${facility.code} · ${describe(facility)}`,
    lines,
    patterns: facility.patterns,
    tone: facility.tone,
  };
}

/**
 * Why a laboratory on the map has nothing to show.
 *
 * A grey pin is ambiguous in a way that matters: a laboratory that enrolled
 * last week and one that has stopped sending look identical, and only the
 * second is a problem. The status says which.
 */
const WAITING: Record<string, string> = {
  pending: "Enrolled, not yet activated",
  under_verification: "Enrolled, under verification",
  suspended: "Suspended",
  inactive: "Inactive",
};

function statusLine(status: string) {
  return WAITING[status] ?? "No results in this period";
}
