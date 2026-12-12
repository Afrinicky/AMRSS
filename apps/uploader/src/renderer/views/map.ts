/**
 * The surveillance map.
 *
 * The same map the browser console draws, from the same two sources and
 * neither of them guessed here: the outlines are the bundled geometry
 * (ADR-0007), and the colours, counts and alerts are the platform's `/map`
 * endpoint, which has already applied this account's scope and the thresholds
 * an administrator configured. Nothing on this screen decides what a
 * laboratory's colour means.
 *
 * One drawing surface, three levels of view, and a camera that moves between
 * them rather than cutting. The cut is what the camera is for: somebody who
 * clicks a region and is shown a different picture has to work out what they
 * are looking at, while somebody who watches the country zoom in already
 * knows.
 *
 * It differs from the console in one respect, and deliberately. There, a click
 * on a place opens the antibiogram filtered to it, so zoom had to be a
 * separate gesture. The uploader has no filtered analysis to open — every
 * analytical screen here is either this computer's WHONET file or the whole
 * region — so a click drills in, which is what a pointer on a map is for, and
 * the question "what is happening here" is answered where the pointer already
 * is: the card, with the interpreted split, the organisms behind the figure
 * and twelve months of it.
 */

import {
  api,
  type MapArea,
  type MapFacility,
  type MapPatterns,
  type MapPayload,
} from "../api.js";
import type { ViewContext } from "../app.js";
import {
  type Camera,
  type Geography,
  type Shape,
  WHOLE,
  frame,
  loadGeography,
  project,
  union,
} from "../geography.js";
import { count, el, notice, svg } from "../ui.js";

type Level = "national" | "region" | "district";

interface View {
  level: Level;
  regionCode: string | null;
  districtCode: string | null;
}

/**
 * How far the pointer must travel before a press counts as a drag.
 *
 * Without a threshold every click is also a one-pixel pan, and the pointer
 * capture a drag needs would steal the click from the shape under it.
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
 * four straight lines.
 */
const MAX_SCALE = 24;

/** The zoom at which districts appear over the whole country. */
const DISTRICTS_AT = 1.8;

/**
 * The part of the drawing surface worth showing, with a margin.
 *
 * The geometry is fitted into a square and Ghana is appreciably taller than it
 * is wide, so a quarter of that square is empty either side. The margin is
 * there because the fit is edge to edge vertically: without it the southern
 * coast and the pins on it sit flush against the panel.
 */
const MARGIN = 26;

/** How far a caller may zoom out, as the API reports it. */
const CEILING_LEVEL: Record<string, Level> = {
  national: "national",
  region: "region",
  district: "district",
  facility: "district",
};

/** How often the figures are asked for again, while this window is in front. */
const REFRESH_MS = 30_000;

/** How long a place that has just moved stays marked. */
const FLASH_MS = 1600;

export async function renderMap(host: HTMLElement, context: ViewContext): Promise<void> {
  const online = context.status.connectivity.online && context.status.session?.mode === "online";

  host.replaceChildren(heading());

  if (!online) {
    host.append(
      notice(
        "warn",
        "The map is the platform's picture of every laboratory in scope, so it needs a "
          + "connection. Everything on this computer still works.",
      ),
    );
    return;
  }

  host.append(el("div", { className: "loading", text: "Loading the map…" }));

  // Both at once: the outlines are on this disk and the figures are over the
  // network, and waiting for one before asking for the other adds the slower
  // of the two to a screen that is already the slowest in the application.
  const [reply, outlines] = await Promise.all([
    api.platformMap(),
    loadGeography("regions").catch(() => null),
  ]);

  host.replaceChildren(heading());

  if (!reply.ok || !reply.data) {
    host.append(notice("bad", reply.message));
    return;
  }
  if (!outlines) {
    host.append(
      notice("bad", "The map outlines could not be read from this installation of the uploader."),
    );
    return;
  }

  host.append(draw(reply.data, outlines));
}

function heading(): HTMLElement {
  return el("div", {
    className: "page-head",
    children: [
      el("div", {
        children: [
          el("h2", { text: "Surveillance map" }),
          el("p", {
            text: "Where the results are coming from and what they show. Point at a place for "
              + "the figures behind its colour; click it to go in.",
          }),
        ],
      }),
    ],
  });
}

/* --- The panel ----------------------------------------------------------- */

function draw(initial: MapPayload, regions: Geography): HTMLElement {
  let data = initial;
  let districts: Geography | null = null;
  let view: View = openingView(data, ceilingOf(data));
  let manual: Camera | null = null;
  let spot: string | null = null;
  let changed = new Set<string>();
  let lastAt = Date.now();
  let dragging = false;
  let press: { x: number; y: number; camera: Camera; moved: boolean } | null = null;
  let aspect = 0;
  let flash: number | null = null;

  const bounds = outerBounds(regions);

  const surface = svg("svg", {
    class: "map-surface",
    viewBox: bounds.join(" "),
    role: "group",
    "aria-label": "Surveillance map",
  }) as SVGSVGElement;

  // The camera group outlives every repaint. Its transform is driven by three
  // registered custom properties, and a transition on them is what carries the
  // country into a region rather than cutting to it — so replacing the group
  // would replace the start of the animation with its end.
  const cameraGroup = svg("g", { class: "map-camera" });
  const regionGroup = svg("g", { class: "map-region-layer" });
  const districtGroup = svg("g", { class: "map-district-layer" });
  const borderGroup = svg("g", { class: "map-borders", "aria-hidden": "true" });
  const pinGroup = svg("g", { class: "map-pins" });
  cameraGroup.append(regionGroup, districtGroup, borderGroup, pinGroup);
  surface.append(cameraGroup);

  const upButton = el("button", {
    className: "map-chip map-up",
    text: "←",
    title: "Out one level",
    attrs: { type: "button", "aria-label": "Zoom out one level" },
    onClick: () => moveTo(up(view, ceilingOf(data))),
  });
  const hereChip = el("span", { className: "map-chip" });
  const intoButton = el("button", {
    className: "map-chip map-into",
    attrs: { type: "button" },
  });
  const breadcrumb = el("div", {
    className: "map-chrome left",
    children: [upButton, hereChip, intoButton],
  });

  const zoomIn = el("button", {
    className: "map-chip map-zoom",
    text: "+",
    attrs: { type: "button", "aria-label": "Zoom in" },
    onClick: () => zoomBy(ZOOM_STEP),
  });
  const zoomOut = el("button", {
    className: "map-chip map-zoom",
    text: "−",
    attrs: { type: "button", "aria-label": "Zoom out" },
    onClick: () => zoomBy(1 / ZOOM_STEP),
  });
  const zoomChrome = el("div", { className: "map-chrome right", children: [zoomIn, zoomOut] });

  const legend = el("ul", { className: "map-legend" });
  const liveChip = el("span", {
    className: "map-chip map-live",
    children: [el("span", { className: "map-live-dot" }), el("span", { className: "map-live-at" })],
  });
  const card = el("div", { className: "map-hover", attrs: { role: "tooltip", "aria-hidden": "true" } });
  card.hidden = true;

  const panel = el("div", {
    className: "map-panel",
    children: [surface, breadcrumb, zoomChrome, legend, liveChip, card],
  });

  const attribution = el("p", { className: "map-attribution", text: regions.attribution });

  /* --- Arithmetic -------------------------------------------------------- */

  function ceilingOf(payload: MapPayload): Level {
    return CEILING_LEVEL[payload.ceiling] ?? "national";
  }

  /**
   * The part of the surface actually on screen.
   *
   * SVG does not clip to the viewBox, so a panel wider than the surface shows
   * the surface at full height *plus* whatever lies beyond it left and right.
   * Framing against the viewBox alone therefore under-zooms by exactly that
   * ratio, and a region fills half the panel it was meant to fill.
   */
  function visible(): [number, number, number, number] {
    const [x, y, width, height] = bounds;
    if (aspect <= 0) return bounds;
    const own = width / height;
    if (aspect > own) {
      const shown = height * aspect;
      return [x - (shown - width) / 2, y, shown, height];
    }
    const shown = width / aspect;
    return [x, y - (shown - height) / 2, width, shown];
  }

  /** The framing of the current level, free zoom and panning held apart from
   * it in `manual` so leaving a region returns to a known frame. */
  function framed(): Camera {
    if (view.level === "national") return WHOLE;
    if (view.level === "district" && view.districtCode && districts) {
      const shape = districts.shapes.find((d) => d.code === view.districtCode);
      if (shape) return frame(shape.bounds, visible(), 0.12);
    }
    const region = regions.shapes.find((r) => r.code === view.regionCode);
    if (region) return frame(region.bounds, visible(), 0.08);
    return WHOLE;
  }

  function active(): Camera {
    return manual ?? framed();
  }

  function zoom(): number {
    return active().k / framed().k;
  }

  function showDistricts(): boolean {
    return view.level !== "national" || zoom() >= DISTRICTS_AT;
  }

  function districtShapes(): Shape[] {
    if (!districts) return [];
    if (view.regionCode) return districts.shapes.filter((s) => s.region === view.regionCode);
    return districts.shapes;
  }

  /* --- Gestures ---------------------------------------------------------- */

  function moveTo(next: View): void {
    hideCard();
    spot = null;
    manual = null;
    view = clamp(next, ceilingOf(data), data);
    paint();
  }

  /** Zoom about a point in surface units, or about the middle of the panel. */
  function zoomBy(factor: number, anchor?: [number, number]): void {
    const base = active();
    const reference = framed();
    const now = base.k / reference.k;
    const limit = Math.max(1, Math.min(MAX_ZOOM, MAX_SCALE / reference.k));
    const next = Math.min(Math.max(now * factor, 1), limit);
    if (Math.abs(next - now) < 0.001) return;
    const step = next / now;
    const box = visible();
    const point = anchor ?? [box[0] + box[2] / 2, box[1] + box[3] / 2];
    hideCard();
    manual = {
      k: base.k * step,
      x: point[0] - step * (point[0] - base.x),
      y: point[1] - step * (point[1] - base.y),
    };
    paint();
  }

  // Non-passive, because the default would scroll the screen behind the
  // gesture that was meant to zoom the map.
  surface.addEventListener(
    "wheel",
    (event: WheelEvent) => {
      event.preventDefault();
      zoomBy(Math.exp(-event.deltaY * 0.0016), pointerIn(surface, event));
    },
    { passive: false },
  );

  surface.addEventListener("pointerdown", (event) => {
    const pointer = event as PointerEvent;
    if (pointer.button !== 0) return;
    // No pointer capture here. Capturing on pointerdown redirects the whole
    // gesture — the click included — to the element that took it, so every
    // click on a region or a pin would be delivered to the surface and the map
    // would never drill in. Capture is taken below, once the pointer has moved
    // far enough that this is a drag and not a click that wobbled.
    press = { x: pointer.clientX, y: pointer.clientY, camera: active(), moved: false };
  });

  surface.addEventListener("pointermove", (event) => {
    const pointer = event as PointerEvent;
    const from = press;
    if (!from) return;

    if (!dragging) {
      if (Math.hypot(pointer.clientX - from.x, pointer.clientY - from.y) < DRAG_THRESHOLD) return;
      dragging = true;
      from.moved = true;
      hideCard();
      surface.classList.add("is-dragging");
      surface.setPointerCapture(pointer.pointerId);
    }

    // Client pixels to user units: the surface is a fixed number of units wide
    // however large the element is, so one screen pixel is more than one unit.
    const unit = bounds[2] / surface.getBoundingClientRect().width;
    manual = {
      k: from.camera.k,
      x: from.camera.x + (pointer.clientX - from.x) * unit,
      y: from.camera.y + (pointer.clientY - from.y) * unit,
    };
    applyCamera();
  });

  function endDrag(event: Event): void {
    const pointer = event as PointerEvent;
    press = null;
    if (dragging) {
      dragging = false;
      surface.classList.remove("is-dragging");
    }
    if (surface.hasPointerCapture(pointer.pointerId)) {
      surface.releasePointerCapture(pointer.pointerId);
    }
  }

  surface.addEventListener("pointerup", endDrag);
  surface.addEventListener("pointercancel", endDrag);
  surface.addEventListener("pointerleave", () => hideCard());

  /* --- Painting ---------------------------------------------------------- */

  function applyCamera(): void {
    const camera = active();
    cameraGroup.style.setProperty("--cam-x", String(camera.x));
    cameraGroup.style.setProperty("--cam-y", String(camera.y));
    cameraGroup.style.setProperty("--cam-k", String(camera.k));
  }

  function paint(): void {
    applyCamera();
    paintRegions();
    paintDistricts();
    paintBorders();
    paintPins();
    paintChrome();
    paintLegend();
    paintLive();
    wantDistricts();
  }

  /** Districts arrive on the first drill-down, on the first deep zoom, and on
   * mount for an account whose view already starts below the national level —
   * a regional administrator opens inside their own region, so waiting for a
   * click they will never make would leave them looking at an empty outline.
   * They are also needed to place a laboratory with no recorded coordinates. */
  function wantDistricts(): void {
    if (districts) return;
    const unplaced = data.facilities.some((facility) => facility.latitude === null);
    if (!showDistricts() && !unplaced) return;
    void loadGeography("districts")
      .then((loaded) => {
        districts = loaded;
        paint();
      })
      .catch(() => {
        // The regions are already on screen and are the larger part of the
        // answer. A second notice over them would say less than they do.
      });
  }

  function paintRegions(): void {
    const byCode = index(data.regions);
    regionGroup.replaceChildren(
      ...regions.shapes.map((shape, order) => {
        const area = byCode.get(shape.code);
        return shapePath(shape, area, order, "Region", () =>
          moveTo({ level: "region", regionCode: shape.code, districtCode: null }),
        );
      }),
    );
  }

  function paintDistricts(): void {
    if (!showDistricts()) {
      districtGroup.replaceChildren();
      return;
    }
    const byCode = index(data.districts);
    districtGroup.replaceChildren(
      ...districtShapes().map((shape, order) => {
        const area = byCode.get(shape.code);
        const path = shapePath(shape, area, order, "District", () =>
          moveTo({
            level: "district",
            regionCode: shape.region ?? view.regionCode,
            districtCode: shape.code,
          }),
        );
        path.classList.add("is-district");
        return path;
      }),
    );
  }

  function shapePath(
    shape: Shape,
    area: MapArea | undefined,
    order: number,
    kind: string,
    enter: () => void,
  ): SVGElement {
    const dimmed =
      kind === "Region"
        ? view.regionCode !== null && view.regionCode !== shape.code
        : view.districtCode !== null && view.districtCode !== shape.code;

    const path = svg("path", {
      d: shape.d,
      class: `map-area tone-${area?.tone ?? "none"}${dimmed ? " is-dimmed" : ""}${
        area && changed.has(area.id) ? " is-changed" : ""
      }`,
      "aria-label": area ? `${shape.name}, ${describe(area)}` : shape.name,
      tabindex: area ? "0" : "-1",
    });
    // Capped: two hundred and sixty districts at fourteen milliseconds each
    // would still be arriving four seconds later.
    path.style.setProperty("--order", String(Math.min(order, 22)));
    if (area) path.setAttribute("role", "button");

    path.addEventListener("click", () => {
      if (dragging) return;
      enter();
    });
    path.addEventListener("keydown", (event) => {
      const key = (event as KeyboardEvent).key;
      if (key === "Enter" || key === " " || key === "+" || key === "=") {
        event.preventDefault();
        enter();
      }
    });
    path.addEventListener("pointermove", (event) => {
      if (!area || dragging) return;
      showCard(event as PointerEvent, areaCard(shape.name, area, kind));
      spot = shape.code;
      paintChrome();
    });
    return path;
  }

  /**
   * Region borders again, over the districts.
   *
   * A region's edge is only ever the edge of its fill, so the moment districts
   * are drawn on top of it the one line saying which region you are in goes
   * underneath them. This layer is that line and nothing else.
   */
  function paintBorders(): void {
    borderGroup.replaceChildren(
      ...regions.shapes.map((shape) =>
        svg("path", {
          d: shape.d,
          class: `map-border${
            view.regionCode !== null && view.regionCode !== shape.code ? " is-dimmed" : ""
          }`,
        }),
      ),
    );
  }

  function paintPins(): void {
    const centroids = new Map((districts?.shapes ?? []).map((s) => [s.code, s.centroid]));
    const nodes: SVGElement[] = [];
    let order = 0;

    for (const facility of data.facilities) {
      if (!inView(facility, view)) continue;
      // Placed from its own coordinates where a laboratory has them, and from
      // its district's centre where nobody has recorded any. Dropping the
      // unplaced ones would make a real laboratory invisible on a map of
      // laboratories, which reads as a laboratory that does not exist.
      const at =
        facility.latitude !== null && facility.longitude !== null
          ? project(regions.projection, facility.latitude, facility.longitude)
          : (centroids.get(facility.district_boundary_code ?? "") ?? null);
      if (!at) continue;

      const approximate = facility.latitude === null;
      const anchor = svg("g", { class: "map-pin-anchor" });
      anchor.style.setProperty("--pin-x", String(at[0]));
      anchor.style.setProperty("--pin-y", String(at[1]));
      anchor.style.setProperty("--order", String(Math.min(order, 14)));
      order += 1;

      // The pulse means one thing only: results are arriving from this
      // laboratory now. A separate ring rather than a property of the pin, so
      // the pin's colour still reads its resistance while it beats.
      if (facility.is_syncing) anchor.append(svg("circle", { r: 7, class: "map-pin-pulse" }));

      const pin = svg("circle", {
        r: 7,
        class: `map-pin tone-${facility.tone}${facility.is_syncing ? " is-syncing" : ""}${
          approximate ? " is-approximate" : ""
        }${changed.has(facility.id) ? " is-changed" : ""}${
          facility.id === data.home_facility_id ? " is-home" : ""
        }`,
        tabindex: "0",
        role: "button",
        "aria-label": `${facility.name}, ${describe(facility)}`,
      });
      pin.addEventListener("pointermove", (event) => {
        event.stopPropagation();
        if (dragging) return;
        showCard(event as PointerEvent, facilityCard(facility, approximate, data.home_facility_id));
      });
      pin.addEventListener("click", (event) => event.stopPropagation());

      anchor.append(pin);
      nodes.push(anchor);
    }

    pinGroup.replaceChildren(...nodes);
  }

  function paintChrome(): void {
    const ceiling = ceilingOf(data);
    const regionName = index(data.regions).get(view.regionCode ?? "")?.name;
    const districtName = index(data.districts).get(view.districtCode ?? "")?.name;

    hereChip.textContent =
      view.level === "district"
        ? (districtName ?? "District")
        : view.level === "region"
          ? (regionName ?? "Region")
          : ceiling === "national"
            ? "National"
            : (regionName ?? "Region");

    upButton.hidden = !canGoUp(view, ceiling);

    // The offer to open up the place the pointer was last over. It lives in the
    // chrome rather than on the shape, because a shape's centre is exactly
    // where a laboratory with no recorded coordinates is drawn.
    const target = offered();
    intoButton.hidden = target === null;
    if (target) {
      intoButton.replaceChildren(
        el("span", { text: "⊕", attrs: { "aria-hidden": "true" } }),
        el("span", { text: target.name }),
      );
      intoButton.onclick = () => moveTo(target.to);
    }

    const current = zoom();
    zoomIn.toggleAttribute("disabled", current >= MAX_ZOOM - 0.001);
    zoomOut.toggleAttribute("disabled", current <= 1.001);
  }

  function offered(): { name: string; to: View } | null {
    if (!spot) return null;
    const region = regions.shapes.find((s) => s.code === spot);
    if (region) {
      if (view.regionCode === region.code) return null;
      return {
        name: region.name,
        to: { level: "region", regionCode: region.code, districtCode: null },
      };
    }
    const district = districtShapes().find((s) => s.code === spot);
    if (!district || view.districtCode === district.code) return null;
    return {
      name: district.name,
      to: {
        level: "district",
        regionCode: district.region ?? view.regionCode,
        districtCode: district.code,
      },
    };
  }

  function paintLegend(): void {
    const bands = data.bands;
    const entries: Array<[string, string]> = [
      ["green", `under ${bands.amber_at}%`],
      ["amber", `${bands.amber_at}–${bands.red_at}%`],
      ["red", `${bands.red_at}%+ or alert`],
      ["quiet", `under n=${bands.minimum_isolates}`],
    ];
    legend.replaceChildren(
      ...entries.map(([tone, label]) =>
        el("li", {
          children: [
            el("span", { className: `map-swatch tone-${tone}`, attrs: { "aria-hidden": "true" } }),
            el("span", { text: label }),
          ],
        }),
      ),
    );
  }

  /** That the figures are current, and as of when. Without it, a map asked for
   * again every thirty seconds and a map drawn at nine this morning look
   * exactly alike. */
  function paintLive(): void {
    const at = liveChip.querySelector(".map-live-at");
    if (at) at.textContent = new Date(lastAt).toLocaleTimeString();
  }

  /* --- The card ---------------------------------------------------------- */

  function hideCard(): void {
    card.hidden = true;
  }

  function showCard(event: PointerEvent, content: Node[]): void {
    card.hidden = false;
    card.replaceChildren(...content);
    // Measured rather than assumed: the card's height depends on how many
    // organisms the platform had enough isolates to name.
    const box = card.getBoundingClientRect();
    const flipX = event.clientX + box.width + 28 > window.innerWidth;
    const flipY = event.clientY + box.height + 28 > window.innerHeight;
    card.style.left = `${event.clientX}px`;
    card.style.top = `${event.clientY}px`;
    card.style.transform = `translate(${flipX ? "calc(-100% - 14px)" : "14px"}, ${
      flipY ? "calc(-100% - 14px)" : "14px"
    })`;
  }

  /* --- Keeping it current ------------------------------------------------ */

  const observer = new ResizeObserver((entries) => {
    const entry = entries[0];
    if (!entry) return;
    const { width, height } = entry.contentRect;
    if (height <= 0) return;
    const next = width / height;
    if (Math.abs(next - aspect) < 0.001) return;
    aspect = next;
    paint();
  });
  observer.observe(surface);

  const timer = window.setInterval(() => {
    // The view is replaced wholesale whenever the shell redraws, so a detached
    // surface is how this screen learns it has been closed.
    if (!surface.isConnected) {
      window.clearInterval(timer);
      observer.disconnect();
      if (flash !== null) window.clearTimeout(flash);
      return;
    }
    // Nothing is asked for while the window is in the tray or behind another:
    // a request every thirty seconds for a screen nobody is looking at is a
    // request nobody wanted.
    if (document.visibilityState !== "visible") return;
    void again();
  }, REFRESH_MS);

  async function again(): Promise<void> {
    const reply = await api.platformMap();
    if (!reply.ok || !reply.data || !surface.isConnected) return;
    changed = moved(data, reply.data);
    data = reply.data;
    lastAt = Date.now();
    paint();
    if (changed.size === 0) return;
    if (flash !== null) window.clearTimeout(flash);
    flash = window.setTimeout(() => {
      changed = new Set();
      if (surface.isConnected) paint();
    }, FLASH_MS);
  }

  paint();
  return el("div", { className: "map-wrap", children: [panel, attribution] });
}

/* --- View arithmetic ----------------------------------------------------- */

function outerBounds(regions: Geography): [number, number, number, number] {
  const box = union(regions.shapes) ?? regions.viewBox;
  return [
    box[0] - MARGIN,
    box[1] - MARGIN,
    box[2] - box[0] + MARGIN * 2,
    box[3] - box[1] + MARGIN * 2,
  ];
}

/** A client point in the surface's own units, exactly — viewBox scaling and all. */
function pointerIn(
  surface: SVGSVGElement,
  event: { clientX: number; clientY: number },
): [number, number] | undefined {
  const matrix = surface.getScreenCTM();
  if (!matrix) return undefined;
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
  return [point.x, point.y];
}

function index(areas: MapArea[]): Map<string, MapArea> {
  const map = new Map<string, MapArea>();
  for (const area of areas) if (area.boundary_code) map.set(area.boundary_code, area);
  return map;
}

/** Where this account's map opens: their own ground, not a country they cannot read. */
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
 * Keep a requested view inside what this account may see.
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

function canGoUp(view: View, ceiling: Level): boolean {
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

function inView(facility: MapFacility, view: View): boolean {
  if (view.level === "national") return true;
  if (view.level === "region") return facility.region_boundary_code === view.regionCode;
  return facility.district_boundary_code === view.districtCode;
}

/** Which places' figures have moved between two readings of the map. */
function moved(before: MapPayload, after: MapPayload): Set<string> {
  const was = new Map<string, string>();
  for (const place of [...before.regions, ...before.districts]) {
    was.set(place.id, `${place.isolate_count}|${place.resistant_percent ?? ""}`);
  }
  for (const place of before.facilities) {
    was.set(place.id, `${place.isolate_count}|${place.resistant_percent ?? ""}`);
  }

  const now = new Set<string>();
  for (const place of [...after.regions, ...after.districts, ...after.facilities]) {
    const key = `${place.isolate_count}|${place.resistant_percent ?? ""}`;
    const earlier = was.get(place.id);
    if (earlier !== undefined && earlier !== key) now.add(place.id);
  }
  return now;
}

/* --- What a hover says --------------------------------------------------- */

function describe(place: MapArea | MapFacility): string {
  if (place.isolate_count === 0) return "no isolates reported";
  if (place.resistant_percent === null) return `${count(place.isolate_count)} isolates`;
  return `${place.resistant_percent}% non-susceptible, n=${count(place.isolate_count)}`;
}

function areaCard(name: string, area: MapArea, kind: string): Node[] {
  const lines = [
    `${area.reporting_facilities} of ${area.facilities} laboratories reporting`,
    ...area.alerts.slice(0, 2).map((alert) => `${alert.label} · ${count(alert.count)}`),
  ];
  return cardBody(area.tone, name, `${kind} · ${describe(area)}`, lines);
}

function facilityCard(facility: MapFacility, approximate: boolean, home: string | null): Node[] {
  const lines = facility.alerts.slice(0, 3).map((alert) => `${alert.label} · ${count(alert.count)}`);
  if (facility.is_syncing) lines.unshift("Receiving results");
  if (facility.id === home) lines.unshift("This laboratory");
  if (facility.isolate_count === 0) lines.push(statusLine(facility.status));
  if (approximate) lines.push("Position approximate: district centre");
  return cardBody(
    facility.tone,
    facility.name,
    `${facility.code} · ${describe(facility)}`,
    lines,
    facility.patterns,
  );
}

function cardBody(
  tone: string,
  title: string,
  subtitle: string,
  lines: string[],
  patterns?: MapPatterns,
): Node[] {
  const nodes: Node[] = [
    el("div", {
      className: "map-hover-head",
      children: [
        el("span", { className: `map-swatch tone-${tone}`, attrs: { "aria-hidden": "true" } }),
        el("span", { className: "map-hover-title", text: title }),
      ],
    }),
    el("p", { className: "map-hover-line", text: subtitle }),
    ...lines.map((line) => el("p", { className: "map-hover-line", text: line })),
  ];
  const charts = patterns ? patternCharts(patterns) : null;
  if (charts) nodes.push(charts);
  return nodes;
}

/**
 * Why a laboratory on the map has nothing to show.
 *
 * A grey pin is ambiguous in a way that matters: a laboratory that enrolled
 * last week and one that has stopped sending look identical, and only the
 * second is a problem.
 */
const WAITING: Record<string, string> = {
  pending: "Enrolled, not yet activated",
  under_verification: "Enrolled, under verification",
  suspended: "Suspended",
  inactive: "Inactive",
};

function statusLine(status: string): string {
  return WAITING[status] ?? "No results in this period";
}

/* --- The three small charts ---------------------------------------------- */

/**
 * A laboratory's card carries charts rather than sentences.
 *
 * The question somebody is asking with the pointer is "what is happening
 * here", and "61% non-susceptible" does not answer it: a figure that has been
 * falling for a year and one that doubled last month read identically as text.
 *
 * Every chart is drawn from the figures the platform sent, which have already
 * had suppression applied. A thin month arrives as null and is drawn as a gap,
 * never as a zero — the one thing a sparkline must not do is invent a floor.
 */
function patternCharts(patterns: MapPatterns): HTMLElement | null {
  const interpreted = patterns.susceptible + patterns.intermediate + patterns.resistant;
  const reported = patterns.trend.filter((point) => point.resistant_percent !== null);
  if (interpreted === 0 && patterns.organisms.length === 0) return null;

  const box = el("div", { className: "map-charts" });
  if (interpreted > 0) box.append(sirSplit(patterns, interpreted));
  if (patterns.organisms.length > 0) box.append(organismBars(patterns));
  if (reported.length > 1) box.append(sparkline(patterns));
  return box;
}

/** Susceptible, intermediate and resistant as one bar: the shape of the result. */
function sirSplit(patterns: MapPatterns, total: number): HTMLElement {
  const parts: Array<[string, string, number]> = [
    ["S", "sir-s", patterns.susceptible],
    ["I", "sir-i", patterns.intermediate],
    ["R", "sir-r", patterns.resistant],
  ];
  const bar = el("div", { className: "map-split" });
  for (const [, token, value] of parts) {
    if (value <= 0) continue;
    const part = el("span", { className: `map-split-part tone-${token}` });
    part.style.setProperty("--part", String(value / total));
    bar.append(part);
  }
  return el("div", {
    children: [
      el("span", { className: "map-caption", text: "Interpreted results" }),
      bar,
      el("p", {
        className: "map-split-key",
        children: parts.map(([key, , value]) =>
          el("span", { text: `${key} ${Math.round((value / total) * 100)}%` }),
        ),
      }),
    ],
  });
}

/** The organisms behind the figure, worst first. */
function organismBars(patterns: MapPatterns): HTMLElement {
  const list = el("ul", { className: "map-organisms" });
  patterns.organisms.forEach((organism, step) => {
    const bar = el("span", { className: "map-bar", attrs: { "aria-hidden": "true" } });
    bar.style.setProperty("--share", String(organism.resistant_percent / 100));
    bar.style.setProperty("--step", String(step));
    list.append(
      el("li", {
        children: [
          el("span", {
            className: "map-bar-row",
            children: [el("span", { className: "map-organism", text: organism.name }), bar],
          }),
          el("span", {
            className: "map-organism-value",
            text: `${Math.round(organism.resistant_percent)}%`,
          }),
        ],
      }),
    );
  });
  return el("div", {
    children: [
      el("span", { className: "map-caption", text: "Non-susceptible by organism" }),
      list,
    ],
  });
}

const SPARK = { width: 240, height: 34, pad: 3 };

/**
 * The narrowest band of percentage points the sparkline will show.
 *
 * Drawn against the full nought to a hundred it would be a flat line for every
 * laboratory on the map, because a year of resistance moves by single points.
 * Drawn against its own range alone it would be a mountain range for every
 * laboratory, because two points of noise would fill the box.
 */
const SPARK_SPAN = 20;

/**
 * Twelve months of non-susceptibility.
 *
 * Drawn as separate segments rather than one polyline, so a suppressed month
 * breaks the line instead of being interpolated across. Joining the two sides
 * of a gap would draw a trend through a month nobody may report.
 */
function sparkline(patterns: MapPatterns): HTMLElement {
  const values = patterns.trend
    .map((point) => point.resistant_percent)
    .filter((value): value is number => value !== null);
  const middle = (Math.min(...values) + Math.max(...values)) / 2;
  const span = Math.max(Math.max(...values) - Math.min(...values), SPARK_SPAN);
  const low = Math.max(0, Math.min(middle - span / 2, 100 - span));
  const high = low + span;
  const across = Math.max(patterns.trend.length - 1, 1);

  const points = patterns.trend.map((point, order) => {
    if (point.resistant_percent === null) return null;
    const place = (point.resistant_percent - low) / (high - low);
    return [
      SPARK.pad + (order / across) * (SPARK.width - SPARK.pad * 2),
      SPARK.pad + (1 - place) * (SPARK.height - SPARK.pad * 2),
    ] as [number, number];
  });

  const segments: Array<Array<[number, number]>> = [];
  for (const point of points) {
    if (!point) {
      if (segments.at(-1)?.length) segments.push([]);
      continue;
    }
    if (segments.length === 0) segments.push([]);
    segments[segments.length - 1]!.push(point);
  }

  const chart = svg("svg", {
    class: "map-spark",
    viewBox: `0 0 ${SPARK.width} ${SPARK.height}`,
    "aria-hidden": "true",
  });
  chart.append(
    svg("line", {
      x1: 0,
      x2: SPARK.width,
      y1: SPARK.height - SPARK.pad,
      y2: SPARK.height - SPARK.pad,
      class: "map-spark-base",
    }),
  );
  for (const segment of segments) {
    if (segment.length > 1) {
      chart.append(
        svg("polyline", {
          points: segment.map(([x, y]) => `${x},${y}`).join(" "),
          class: "map-spark-line",
        }),
      );
    } else if (segment.length === 1) {
      chart.append(
        svg("circle", { cx: segment[0]![0], cy: segment[0]![1], r: 1.6, class: "map-spark-dot" }),
      );
    }
  }
  const last = points.filter((point) => point !== null).at(-1);
  if (last) {
    chart.append(svg("circle", { cx: last[0], cy: last[1], r: 2.4, class: "map-spark-head" }));
  }

  return el("div", {
    children: [
      el("span", {
        className: "map-caption",
        text: `Last 12 months · ${Math.round(low)}–${Math.round(high)}%`,
      }),
      chart,
    ],
  });
}
