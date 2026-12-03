"use client";

import { useEffect, useRef } from "react";

/**
 * The sign-in graphic: a disk-diffusion plate, drawn rather than described.
 *
 * This is the image the whole system rests on. A paper disk of an antimicrobial
 * is laid on a lawn of bacteria; overnight, the drug diffuses outward and
 * wherever it is strong enough nothing grows. The clear ring that results is the
 * zone of inhibition, and its diameter — read against a breakpoint table — is
 * what becomes an S, an I or an R in every figure this software produces.
 *
 * So the animation is not decoration standing in for a product shot. It is the
 * measurement itself, performed once on arrival: the zones open out of their
 * disks, the colonies settle everywhere the drug did not reach, and the plate
 * then holds still. Someone who has never used AMRSS still recognises the
 * bench they work at.
 *
 * Three constraints shaped it.
 *
 * **No numbers and no labels.** A zone drawn here is a shape, not a reading. The
 * moment it carries a millimetre figure or an agent name it starts to look like
 * data this system is asserting, and nothing on the sign-in screen is data.
 *
 * **Deterministic geometry.** Colony positions come from a seeded hash rather
 * than `Math.random`, so the server and the client render identical markup and
 * hydration is silent. It also means the plate looks the same every visit,
 * which is what stops it reading as a toy.
 *
 * **Visible before it animates.** The final state is what the SVG declares; the
 * motion is a CSS animation that runs backwards from it. A browser that never
 * runs the animation — a headless render, a background tab, reduced motion —
 * still shows a finished plate rather than an empty circle.
 */

const SIZE = 400;
const CENTRE = SIZE / 2;
const PLATE_RADIUS = 184;

/** Disk positions, in polar coordinates about the plate centre.
 *
 * Deliberately irregular. A real plate is laid out by hand under time pressure,
 * and five disks on a perfect pentagon reads as a logo rather than as work. The
 * zone radii vary the way susceptibilities do: one agent clears a wide ring,
 * another barely clears its own disk.
 *
 * The distances and radii are chosen so that no two zones touch — the nearest
 * pair are 126 units apart with radii summing to 100 — and so that the middle
 * of the plate stays clear of all of them. Both matter. Overlapping zones
 * stack their darkening into a muddy blot and stop reading as separate
 * measurements, and a plate whose every square millimetre is inhibited has no
 * lawn left to be inhibited *from*, which is the thing the picture is about. */
const DISKS: Array<{ angle: number; distance: number; zone: number; delay: number }> = [
  { angle: 200, distance: 112, zone: 38, delay: 0 },
  { angle: 272, distance: 106, zone: 52, delay: 150 },
  { angle: 344, distance: 116, zone: 46, delay: 300 },
  { angle: 56, distance: 104, zone: 58, delay: 450 },
  { angle: 128, distance: 110, zone: 42, delay: 600 },
];

const DISK_RADIUS = 12;

/** Rounded to two decimals, and that is not cosmetic.
 *
 * Node and the browser disagree on the last bit of `Math.cos`, so an unrounded
 * coordinate serialises as 70.84269855894536 on the server and
 * 70.84269855894533 in the client — which React reports as a hydration
 * mismatch on about one colony in forty. Fixing the precision makes the two
 * strings identical, and two decimals is far below what any viewport can
 * resolve on a 400-unit canvas. */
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

/** A seeded pseudo-random stream. Not cryptographic and not trying to be — it
 *  exists so that colony scatter is identical on the server and in the browser. */
function stream(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

interface Colony {
  x: number;
  y: number;
  r: number;
  opacity: number;
  delay: number;
}

/** Growth everywhere the drug did not reach.
 *
 * Colonies are rejected inside any zone and near the plate rim, which is what
 * makes the zones legible as absences rather than as drawn rings. Density is
 * deliberately uneven: a lawn with perfectly spaced colonies is a texture, and
 * what is wanted is a culture. */
function colonies(): Colony[] {
  const next = stream(20_260_301);
  const placed: Colony[] = [];
  const centres = DISKS.map((disk) => ({ ...polar(disk.angle, disk.distance), zone: disk.zone }));

  for (let attempt = 0; attempt < 1600 && placed.length < 240; attempt += 1) {
    const angle = next() * Math.PI * 2;
    // Square-rooted radius, so points spread evenly over area instead of
    // bunching at the middle the way a linear radius does.
    const distance = Math.sqrt(next()) * (PLATE_RADIUS - 10);
    const x = CENTRE + Math.cos(angle) * distance;
    const y = CENTRE + Math.sin(angle) * distance;

    const inhibited = centres.some(
      (centre) => Math.hypot(x - centre.x, y - centre.y) < centre.zone + 3,
    );
    if (inhibited) continue;

    placed.push({
      x: round(x),
      y: round(y),
      r: round(1.1 + next() * 2.4),
      opacity: round(0.2 + next() * 0.45),
      delay: Math.round(320 + next() * 900),
    });
  }

  return placed;
}

const COLONIES = colonies();

export function CulturePlate({ className = "" }: { className?: string }) {
  const host = useRef<HTMLDivElement>(null);

  /**
   * The pointer response.
   *
   * Two things move: the plate tips a few degrees towards the pointer, and the
   * disk nearest it lifts — its zone opens a little wider and its edge
   * brightens, the way a plate held up to the light does.
   *
   * It is done by writing two custom properties rather than by re-rendering, so
   * nothing in React runs on pointer move. The transform itself is composited.
   *
   * Reduced motion removes the tilt entirely. The nearest-disk highlight stays:
   * it is a state change, not travel, and it is the part that makes the graphic
   * answer to the person rather than merely play at them.
   */
  useEffect(() => {
    const node = host.current;
    if (!node) return;

    const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;

    function apply(event: PointerEvent) {
      if (!node) return;
      const box = node.getBoundingClientRect();
      if (box.width === 0) return;

      const x = (event.clientX - box.left) / box.width - 0.5;
      const y = (event.clientY - box.top) / box.height - 0.5;

      node.style.setProperty("--tilt-x", calm.matches ? "0deg" : `${(-y * 11).toFixed(2)}deg`);
      node.style.setProperty("--tilt-y", calm.matches ? "0deg" : `${(x * 11).toFixed(2)}deg`);

      // Which disk the pointer is closest to, in the SVG's own coordinates.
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

      node.querySelectorAll<SVGGElement>("[data-disk]").forEach((group, index) => {
        group.classList.toggle("is-near", index === nearest && best < 150);
      });
    }

    function onMove(event: PointerEvent) {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        apply(event);
      });
    }

    function onLeave() {
      if (!node) return;
      node.style.setProperty("--tilt-x", "0deg");
      node.style.setProperty("--tilt-y", "0deg");
      node.querySelectorAll<SVGGElement>("[data-disk]").forEach((group) => {
        group.classList.remove("is-near");
      });
    }

    node.addEventListener("pointermove", onMove);
    node.addEventListener("pointerleave", onLeave);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      node.removeEventListener("pointermove", onMove);
      node.removeEventListener("pointerleave", onLeave);
    };
  }, []);

  return (
    <div ref={host} className={`culture-plate ${className}`.trim()} aria-hidden>
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} role="presentation" focusable="false">
        <defs>
          <radialGradient id="plate-agar" cx="38%" cy="30%" r="78%">
            <stop offset="0%" stopColor="rgb(255 255 255 / 0.13)" />
            <stop offset="62%" stopColor="rgb(255 255 255 / 0.05)" />
            <stop offset="100%" stopColor="rgb(255 255 255 / 0.015)" />
          </radialGradient>
        </defs>

        {/* The dish: a filled agar surface with a rim, and a second hairline
            inside it for the moulded lip a Petri dish actually has. */}
        <circle cx={CENTRE} cy={CENTRE} r={PLATE_RADIUS} fill="url(#plate-agar)" />
        <circle
          cx={CENTRE}
          cy={CENTRE}
          r={PLATE_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeOpacity="0.26"
          strokeWidth="1.5"
        />
        <circle
          cx={CENTRE}
          cy={CENTRE}
          r={PLATE_RADIUS - 9}
          fill="none"
          stroke="currentColor"
          strokeOpacity="0.1"
          strokeWidth="1"
        />

        <g className="plate-lawn">
          {COLONIES.map((colony, index) => (
            <circle
              key={index}
              cx={colony.x}
              cy={colony.y}
              r={colony.r}
              fill="currentColor"
              opacity={colony.opacity}
              style={{ animationDelay: `${colony.delay}ms` }}
            />
          ))}
        </g>

        {DISKS.map((disk, index) => {
          const point = polar(disk.angle, disk.distance);
          return (
            <g
              key={index}
              data-disk={index}
              className="plate-disk"
              style={{ animationDelay: `${disk.delay}ms` }}
            >
              {/* The zone of inhibition: clear agar, bounded by the edge where
                  the drug stopped being strong enough. */}
              <circle
                className="plate-zone-fill"
                cx={point.x}
                cy={point.y}
                r={disk.zone}
                style={{ transformOrigin: `${point.x}px ${point.y}px` }}
              />
              <circle
                className="plate-zone-edge"
                cx={point.x}
                cy={point.y}
                r={disk.zone}
                style={{ transformOrigin: `${point.x}px ${point.y}px` }}
              />
              {/* The paper disk itself. */}
              <circle className="plate-disk-body" cx={point.x} cy={point.y} r={DISK_RADIUS} />
              <circle
                className="plate-disk-rim"
                cx={point.x}
                cy={point.y}
                r={DISK_RADIUS - 3.5}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
}
