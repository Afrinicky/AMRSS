/**
 * The sign-in graphic: a disk-diffusion plate, drawn rather than described.
 *
 * This is the image the whole system rests on. A paper disk of an antimicrobial
 * is laid on a lawn of bacteria; overnight, the drug diffuses outward and
 * wherever it is strong enough nothing grows. The clear ring that results is the
 * zone of inhibition, and its diameter — read against a breakpoint table — is
 * what becomes an S, an I or an R in every figure this software produces.
 *
 * It replaces the four-bullet feature list that used to fill this panel. That
 * list was accurate and nobody read it: a person signing in has already decided
 * to sign in, and prose that argues for software you are already opening is
 * furniture. A picture of the measurement says what this is in the time it
 * takes to look at it.
 *
 * The geometry is identical to `apps/web/src/components/culture-plate.tsx`, so
 * the two sign-in screens show the same plate. Duplicated rather than shared,
 * because the uploader has no build step that could pull a module out of the
 * web application and no runtime that could fetch one.
 *
 * Three constraints shaped it.
 *
 * **No numbers and no labels.** A zone drawn here is a shape, not a reading.
 * The moment it carries a millimetre figure or an agent name it starts to look
 * like data this system is asserting, and nothing on the sign-in screen is
 * data.
 *
 * **Nothing from the network.** The renderer's content security policy allows
 * no remote anything, which is the point of an offline uploader on a clinical
 * workstation. This is SVG built in the DOM: no image file, no font, no
 * request.
 *
 * **Visible before it animates.** The final state is what the markup declares;
 * the motion is a CSS animation that runs backwards from it. If the animation
 * never runs — reduced motion, a window that was never shown — the plate is
 * simply already finished.
 */

import { svg } from "./ui.js";

const SIZE = 400;
const CENTRE = SIZE / 2;
const PLATE_RADIUS = 184;
const DISK_RADIUS = 12;

/** Disk positions, in polar coordinates about the plate centre.
 *
 * Deliberately irregular. A real plate is laid out by hand under time pressure,
 * and five disks on a perfect pentagon reads as a logo rather than as work. The
 * zone radii vary the way susceptibilities do: one agent clears a wide ring,
 * another barely clears its own disk.
 *
 * The distances and radii are chosen so that no two zones touch — the nearest
 * pair are 126 units apart with radii summing to 100 — and so that the middle
 * of the plate stays clear of all of them. Both matter. Overlapping zones stack
 * their darkening into a muddy blot and stop reading as separate measurements,
 * and a plate whose every square millimetre is inhibited has no lawn left to be
 * inhibited *from*, which is the thing the picture is about. */
const DISKS: Array<{ angle: number; distance: number; zone: number; delay: number }> = [
  { angle: 200, distance: 112, zone: 38, delay: 0 },
  { angle: 272, distance: 106, zone: 52, delay: 150 },
  { angle: 344, distance: 116, zone: 46, delay: 300 },
  { angle: 56, distance: 104, zone: 58, delay: 450 },
  { angle: 128, distance: 110, zone: 42, delay: 600 },
];

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function polar(angle: number, distance: number): { x: number; y: number } {
  const radians = (angle * Math.PI) / 180;
  return {
    x: round(CENTRE + Math.cos(radians) * distance),
    y: round(CENTRE + Math.sin(radians) * distance),
  };
}

/** A seeded pseudo-random stream, so the plate is the same every time this
 *  window opens. A scatter that reshuffles on each sign-in reads as a toy. */
function stream(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

/** Growth everywhere the drug did not reach.
 *
 * Colonies are rejected inside any zone and near the plate rim, which is what
 * makes the zones legible as absences rather than as drawn rings. */
function lawn(): SVGElement {
  const next = stream(20_260_301);
  const group = svg("g", { class: "plate-lawn" });
  const centres = DISKS.map((disk) => ({ ...polar(disk.angle, disk.distance), zone: disk.zone }));
  let placed = 0;

  for (let attempt = 0; attempt < 1600 && placed < 240; attempt += 1) {
    const angle = next() * Math.PI * 2;
    // Square-rooted radius, so points spread evenly over area instead of
    // bunching at the middle the way a linear radius does.
    const distance = Math.sqrt(next()) * (PLATE_RADIUS - 10);
    const x = CENTRE + Math.cos(angle) * distance;
    const y = CENTRE + Math.sin(angle) * distance;

    const r = round(1.1 + next() * 2.4);
    const opacity = round(0.2 + next() * 0.45);
    const delay = Math.round(320 + next() * 900);

    const inhibited = centres.some(
      (centre) => Math.hypot(x - centre.x, y - centre.y) < centre.zone + 3,
    );
    if (inhibited) continue;

    const colony = svg("circle", {
      cx: round(x),
      cy: round(y),
      r,
      fill: "currentColor",
      opacity,
    });
    colony.setAttribute("style", `animation-delay:${delay}ms`);
    group.append(colony);
    placed += 1;
  }

  return group;
}

/**
 * Build the plate, wired to the pointer.
 *
 * Two things answer the pointer: the plate tips a few degrees towards it, and
 * the disk nearest it lifts — its zone opens a little wider and its edge
 * brightens, the way a plate held up to the light does. Both are written as
 * custom properties and class toggles on a rAF, so nothing lays out on move.
 *
 * Reduced motion removes the tilt. The nearest-disk highlight stays: it is a
 * state change rather than travel, and it is the part that makes the graphic
 * answer to the person rather than merely play at them.
 */
export function culturePlate(): HTMLElement {
  const host = document.createElement("div");
  host.className = "culture-plate";
  host.setAttribute("aria-hidden", "true");

  const root = svg("svg", {
    viewBox: `0 0 ${SIZE} ${SIZE}`,
    role: "presentation",
    focusable: "false",
  });

  const defs = svg("defs");
  const agar = svg("radialGradient", { id: "plate-agar", cx: "38%", cy: "30%", r: "78%" });
  agar.append(
    svg("stop", { offset: "0%", "stop-color": "rgb(255 255 255 / 0.13)" }),
    svg("stop", { offset: "62%", "stop-color": "rgb(255 255 255 / 0.05)" }),
    svg("stop", { offset: "100%", "stop-color": "rgb(255 255 255 / 0.015)" }),
  );
  defs.append(agar);

  // The dish: a filled agar surface with a rim, and a second hairline inside it
  // for the moulded lip a Petri dish actually has.
  root.append(
    defs,
    svg("circle", { cx: CENTRE, cy: CENTRE, r: PLATE_RADIUS, fill: "url(#plate-agar)" }),
    svg("circle", {
      cx: CENTRE,
      cy: CENTRE,
      r: PLATE_RADIUS,
      fill: "none",
      stroke: "currentColor",
      "stroke-opacity": 0.26,
      "stroke-width": 1.5,
    }),
    svg("circle", {
      cx: CENTRE,
      cy: CENTRE,
      r: PLATE_RADIUS - 9,
      fill: "none",
      stroke: "currentColor",
      "stroke-opacity": 0.1,
      "stroke-width": 1,
    }),
    lawn(),
  );

  const groups: SVGElement[] = [];
  for (const disk of DISKS) {
    const point = polar(disk.angle, disk.distance);
    const group = svg("g", { class: "plate-disk" });
    group.setAttribute("style", `animation-delay:${disk.delay}ms`);

    const origin = `transform-origin:${point.x}px ${point.y}px`;
    const fill = svg("circle", {
      class: "plate-zone-fill",
      cx: point.x,
      cy: point.y,
      r: disk.zone,
    });
    fill.setAttribute("style", origin);
    const edge = svg("circle", {
      class: "plate-zone-edge",
      cx: point.x,
      cy: point.y,
      r: disk.zone,
    });
    edge.setAttribute("style", origin);

    group.append(
      fill,
      edge,
      svg("circle", { class: "plate-disk-body", cx: point.x, cy: point.y, r: DISK_RADIUS }),
      svg("circle", { class: "plate-disk-rim", cx: point.x, cy: point.y, r: DISK_RADIUS - 3.5 }),
    );
    root.append(group);
    groups.push(group);
  }

  host.append(root);

  const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  let frame = 0;

  function apply(event: PointerEvent): void {
    const box = host.getBoundingClientRect();
    if (box.width === 0) return;

    const x = (event.clientX - box.left) / box.width - 0.5;
    const y = (event.clientY - box.top) / box.height - 0.5;
    host.style.setProperty("--tilt-x", calm.matches ? "0deg" : `${(-y * 11).toFixed(2)}deg`);
    host.style.setProperty("--tilt-y", calm.matches ? "0deg" : `${(x * 11).toFixed(2)}deg`);

    const px = (event.clientX - box.left) * (SIZE / box.width);
    const py = (event.clientY - box.top) * (SIZE / box.height);
    let nearest = -1;
    let best = Infinity;
    DISKS.forEach((disk, index) => {
      const point = polar(disk.angle, disk.distance);
      const distance = Math.hypot(px - point.x, py - point.y);
      if (distance < best) {
        best = distance;
        nearest = index;
      }
    });

    groups.forEach((group, index) => {
      group.classList.toggle("is-near", index === nearest && best < 150);
    });
  }

  host.addEventListener("pointermove", (event) => {
    if (frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      apply(event);
    });
  });

  host.addEventListener("pointerleave", () => {
    host.style.setProperty("--tilt-x", "0deg");
    host.style.setProperty("--tilt-y", "0deg");
    for (const group of groups) group.classList.remove("is-near");
  });

  return host;
}
