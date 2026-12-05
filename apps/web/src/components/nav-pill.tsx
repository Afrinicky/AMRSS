"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { NavGlyph, type NavIcon } from "@/components/nav-icons";
import { ThemeToggle } from "@/components/theme-toggle";

/**
 * The navigation: one floating pill holding the mark, the destinations and the
 * account, with a gold curve that slides to whatever you are pointing at.
 *
 * It replaces a full-width header whose middle section was a horizontally
 * scrolling row. That row was the problem. A scrollbar inside a navigation bar
 * hides destinations behind a gesture — on a trackpad you find the eighth link
 * by accident — and it drew a 4px track across the chrome on every page.
 * Nothing here scrolls: above `lg` the overflow goes behind one control, below
 * it the whole set goes behind one button.
 *
 * Each destination is a glyph over a label. Two lines cost about 18px of
 * height and buy a landmark: once someone knows the console they aim at a
 * shape rather than reading seven words every time.
 *
 * ## The indicator
 *
 * One continuous gold line along the bar that rises into a hump around the
 * target tab — the active one at rest, the hovered or focused one while you
 * are pointing at the row. The hump is not a mark parked under the tab: the
 * line goes *into* it and comes out the other side, and the tab's glyph and
 * label sit inside it.
 *
 * ### Why it is five pieces
 *
 * A path cannot be tweened with a transform, and a hump drawn as one stretched
 * SVG is worse: scaling a Bézier horizontally flattens its shoulders on a wide
 * tab and steepens them on a narrow one, so the contour changes shape as it
 * travels. That is the defect this construction exists to avoid.
 *
 * So the hump is cut where the geometry stops mattering. The two shoulders —
 * the S-curves — are a fixed 34px and are never scaled, so their contour is
 * identical at every tab width. The plateau between them is flat, and a flat
 * run can be widened losslessly. Either side of the hump, the baseline is a
 * 2px line scaled horizontally, which leaves it a 2px line.
 *
 * The pieces stay welded because each one's position is an affine function of
 * the same two measurements and they share one transition: the hump's left
 * edge is `--rail-x`, its right edge is `--rail-x + --rail-w`, and the two
 * runs end exactly there. Both interpolate linearly, so their sum does too —
 * the joints hold at every frame of the move, not only at its two ends.
 *
 * Every value is a registered custom property, so it interpolates as a length
 * or a number rather than being swapped at the end of the transition, and the
 * timing lives in the stylesheet beside the shared easing curves rather than
 * in a style attribute here.
 *
 * ### Where the curve meets the straight line
 *
 * Both ends of each shoulder's cubic have a horizontal tangent — the first
 * control point is level with the start, the last with the end — so the curve
 * leaves the baseline and arrives at the plateau without a kink. Butt caps,
 * not round: the segments meet exactly, and a round cap would bulge at each
 * joint.
 *
 * On first paint the indicator is placed with no transition at all. Navigating
 * remounts this component — the console shell is rendered per page, not in a
 * layout — so an entrance would replay on every page load, which is tens of
 * times a day and well past where motion still reads as deliberate. It moves
 * when you point at it, and not otherwise.
 */

/** The height of the indicator band, in CSS pixels. The tabs are this tall
 *  too, and the shoulder SVGs are drawn at this height in user units, so the
 *  three have to agree: `--nav-rail-h` in the stylesheet, `RAIL` here, and the
 *  viewBox below. */
const RAIL = 80;

/** Where the flat top of the hump sits, and where the baseline sits, both as
 *  the centre line of a 2px stroke. The 18px of clear air this leaves above
 *  the glyph is the same 18px left below the label, so the tab's contents are
 *  centred in the hump rather than pressed against its roof. */
const TOP = 5;
const BASE = RAIL - 1;

/** The S-curve at each end of the hump, in CSS pixels. Never scaled — see the
 *  note above on why the shoulders are cut out of the stretchable part.
 *
 *  Two of these is the hump's smallest width, which is the arch a short label
 *  gets, so this number is a compromise between two things pulling opposite
 *  ways. Wider reads rounder. Narrower leaves the label more room, because a
 *  sweep that is 36px wide at the baseline has already come 16px inward by the
 *  height the label sits at — and a label wider than the curve at its own
 *  height is a label with a line drawn through it. */
const SHOULDER = 36;

/** How far the hump reaches past the tab on each side.
 *
 *  Two numbers bound this. Below it, the curve has closed in by about 16px a
 *  side by the time it reaches the label, so the hump has to start that much
 *  wider than the tab or it cuts through the text. Above it, the hump must
 *  stay off the labels either side: it has the 2px between the tabs and the
 *  neighbour's own 12px of padding to spend, and no more. */
const PLATEAU_PAD = 10;

/**
 * One S-curve, drawn twice — the right shoulder is this flipped.
 *
 * Both paths come from the same control points, which is the point: the fill
 * is bounded by the curve itself, so the lit area inside the hump ends exactly
 * where the line is rather than at the corners of a box behind it.
 *
 * The gradient runs over the path's own bounding box, which is the plateau
 * line down to the baseline — the same span the flat middle piece fills with
 * the same three colours, so the three pieces read as one surface with no
 * seam where they meet.
 */
function Shoulder({ gradientId }: { gradientId: string }) {
  // Control points crossed: the one belonging to the foot of the curve sits
  // past the middle, the one belonging to its head sits short of it. That is
  // what rounds the two ends.
  //
  // An end's radius grows with the distance from the endpoint to its own
  // control point, so pulling each control point *away* from its end — past
  // the other one — gives a long round departure from the baseline and a long
  // round arrival at the plateau, with the height spent steeply in between.
  // Putting them the other way round shortens both handles, and the hump
  // stops being a dome and becomes a rectangle with its corners filed off.
  // They stay close enough to the middle that x never doubles back.
  const c1 = SHOULDER * 0.72;
  const c2 = SHOULDER * 0.28;
  const curve = `M0 ${BASE}C${c1} ${BASE} ${c2} ${TOP} ${SHOULDER} ${TOP}`;
  return (
    <svg viewBox={`0 0 ${SHOULDER} ${RAIL}`} width={SHOULDER} height={RAIL} fill="none">
      <defs>
        {/* In user units from the plateau line to the baseline, which is the
            band the flat middle fills too. In the default object-bounding-box
            units it would run the SVG's whole height instead, and the five
            pixels of difference showed up as a seam where the shoulder meets
            the plateau. */}
        <linearGradient
          id={gradientId}
          gradientUnits="userSpaceOnUse"
          x1="0"
          y1={TOP}
          x2="0"
          y2={RAIL}
        >
          <stop offset="0" stopColor="var(--hump-a)" />
          <stop offset="0.5" stopColor="var(--hump-b)" />
          <stop offset="1" stopColor="var(--hump-c)" />
        </linearGradient>
      </defs>
      <path d={`${curve}L${SHOULDER} ${RAIL}L0 ${RAIL}Z`} fill={`url(#${gradientId})`} />
      <path d={curve} stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

export interface PillItem {
  href: string;
  label: string;
  icon: NavIcon;
  active: boolean;
}

export function NavPill({
  brand,
  items,
  overflow = [],
  trailing,
  moreLabel = "More",
}: {
  /** The mark and wordmark, as a link. Server-rendered and passed through. */
  brand: React.ReactNode;
  items: PillItem[];
  overflow?: PillItem[];
  /** The account block, or the public shell's single sign-in button. */
  trailing: React.ReactNode;
  moreLabel?: string;
}) {
  const [menu, setMenu] = useState(false);
  const [compact, setCompact] = useState(false);
  const [pointing, setPointing] = useState<number | null>(null);
  const [rail, setRail] = useState<{
    x: number;
    w: number;
    left: number;
    right: number;
  } | null>(null);
  const [ready, setReady] = useState(false);

  const dock = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const tabs = useRef<Array<HTMLElement | null>>([]);
  const moreButton = useRef<HTMLButtonElement | null>(null);
  const panelId = useId();
  const sidebarId = `${panelId}-sidebar`;

  // The overflow control counts as a tab for the indicator, and it carries the
  // current-page marking when the page being shown is behind it — otherwise
  // the row cannot answer "where am I" until somebody opens the panel.
  const overflowHoldsCurrent = overflow.some((item) => item.active);
  const activeIndex = overflowHoldsCurrent
    ? items.length
    : items.findIndex((item) => item.active);
  const target = pointing ?? activeIndex;

  const measure = useCallback(() => {
    // Measured against the whole bar, not the tab row: the reference runs its
    // line the full width of the chrome, passing behind the mark and the
    // account block, rather than stopping where the destinations do.
    const container = pill.current;
    const tab = target >= 0 ? tabs.current[target] : null;
    if (!container || !tab) {
      setRail(null);
      return;
    }
    const outer = container.getBoundingClientRect();
    const inner = tab.getBoundingClientRect();
    const width = outer.width || 1;
    // The hump is the tab's own footprint, near enough: the two shoulders are
    // cut *out of* it rather than added either side. That is what keeps it off
    // the labels next to it — a hump that grew by a fixed amount per side
    // reached over the neighbouring tab whatever the label was — and it is
    // also what keeps it an arch, because the flat top is only ever whatever
    // the tab has left over once both sweeps are paid for. A short label
    // leaves nothing over and gets a dome with no flat top at all, which is
    // the floor: the hump is never narrower than its two shoulders.
    const span = Math.max(SHOULDER * 2, inner.width + PLATEAU_PAD * 2);
    // Centred on the tab, so the glyph and the label sit in the middle of the
    // arch whichever of the two measurements won.
    const x = inner.left - outer.left + inner.width / 2 - span / 2;
    setRail({
      x,
      w: span,
      // Fractions of the bar, so the two straight runs can be scaled rather
      // than resized. Every one of these is affine in the measured left and
      // width and they share one transition, which is what keeps the pieces
      // welded at every frame of the move rather than only at its two ends.
      left: Math.max(0, x / width),
      right: Math.max(0, (width - (x + span)) / width),
    });
  }, [target]);

  useLayoutEffect(measure, [measure]);

  useEffect(() => {
    const observer = new ResizeObserver(measure);
    if (pill.current) observer.observe(pill.current);
    if (row.current) observer.observe(row.current);
    return () => observer.disconnect();
  }, [measure]);

  // One frame after the first placement, so the opening position paints
  // without a transition and every move after it has one.
  useEffect(() => {
    if (ready || rail === null) return;
    const frame = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(frame);
  }, [ready, rail]);

  const closeAll = useCallback(() => {
    setMenu(false);
    setCompact(false);
  }, []);

  useEffect(() => {
    if (!menu && !compact) return;

    function onPointerDown(event: PointerEvent) {
      if (event.target instanceof Node && dock.current?.contains(event.target)) return;
      closeAll();
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      closeAll();
      moreButton.current?.focus();
    }

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menu, compact, closeAll]);

  // The page does not scroll behind an open drawer. Without this, a flick
  // meant for the thirteen entries scrolls the antibiogram underneath and the
  // drawer stays where it is, which reads as the gesture having missed.
  useEffect(() => {
    if (!compact) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [compact]);

  // Touch reports a hover on tap and keeps it until the next tap elsewhere,
  // which would park the indicator on a tab nobody is pointing at. Only a real
  // pointer moves it.
  const point = (index: number) => (event: React.PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    setPointing(index);
  };

  return (
    <div ref={dock} className="nav-dock sticky top-0 z-40">
      <div ref={pill} className="nav-pill relative mx-auto flex max-w-[1440px] items-center gap-3 sm:gap-4">
        {brand}

        <div
          ref={row}
          className="relative hidden flex-1 items-end justify-center xl:flex"
          onPointerLeave={() => setPointing(null)}
          onFocus={(event) => {
            const index = tabs.current.findIndex((tab) => tab?.contains(event.target as Node));
            if (index >= 0) setPointing(index);
          }}
          onBlur={(event) => {
            if (!row.current?.contains(event.relatedTarget as Node | null)) setPointing(null);
          }}
        >
          <nav aria-label="Main" className="flex items-end gap-0.5">
            {items.map((item, index) => (
              <Link
                key={item.href}
                ref={(node) => {
                  tabs.current[index] = node;
                }}
                href={item.href}
                aria-current={item.active ? "page" : undefined}
                onPointerEnter={point(index)}
                className={`nav-tab ${item.active ? "is-current" : ""}`}
              >
                <NavGlyph name={item.icon} />
                <span className="nav-tab-label">{item.label}</span>
              </Link>
            ))}

            {overflow.length > 0 ? (
              <button
                ref={(node) => {
                  tabs.current[items.length] = node;
                  moreButton.current = node;
                }}
                type="button"
                aria-expanded={menu}
                aria-haspopup="menu"
                aria-controls={menu ? panelId : undefined}
                onPointerEnter={point(items.length)}
                onClick={() => setMenu((open) => !open)}
                className={`nav-tab ${overflowHoldsCurrent ? "is-current" : ""}`}
              >
                <NavGlyph name="more" />
                <span className="nav-tab-label">{moreLabel}</span>
              </button>
            ) : null}
          </nav>
        </div>

        <div className="ml-auto hidden shrink-0 items-center gap-2 xl:flex">{trailing}</div>

        <button
          type="button"
          aria-expanded={compact}
          aria-controls={sidebarId}
          onClick={() => setCompact((open) => !open)}
          className="nav-compact ml-auto flex xl:hidden"
        >
          <span aria-hidden className={`nav-burger ${compact ? "is-open" : ""}`}>
            <span />
            <span />
          </span>
          Menu
        </button>

        {/* The rail. Left run, left shoulder, plateau, right shoulder, right
            run — see the note at the top of this file for why it is cut
            into five and why only the flat pieces are allowed to stretch.
            The fill and the line are the same geometry: the shoulder's
            filled path is bounded by its own curve, so there is no
            rectangle behind the active tab, only the inside of the hump. */}
        <span
          aria-hidden
          className="nav-rail hidden xl:block"
          data-ready={ready ? "" : undefined}
          data-shown={rail ? "" : undefined}
          style={
            rail
              ? ({
                  "--rail-x": `${rail.x}px`,
                  "--rail-w": `${rail.w}px`,
                  "--rail-l": rail.left,
                  "--rail-r": rail.right,
                } as React.CSSProperties)
              : undefined
          }
        >
          <span className="nav-rail-run nav-rail-run-left" />
          <span className="nav-rail-hump">
            <span className="nav-rail-shoulder nav-rail-shoulder-left">
              <Shoulder gradientId={`${panelId}-l`} />
            </span>
            <span className="nav-rail-plateau" />
            <span className="nav-rail-shoulder nav-rail-shoulder-right">
              <Shoulder gradientId={`${panelId}-r`} />
            </span>
          </span>
          <span className="nav-rail-run nav-rail-run-right" />
        </span>
      </div>

      {/* The overflow, on a wide window. The band has no padding of its own,
          so the panel brings its own gutter rather than sitting flush against
          the window's edges. */}
      {menu ? (
        <div className="px-3 pb-3 sm:px-4">
          <div id={panelId} role="menu" className="nav-panel mx-auto max-w-2xl p-2">
            <div className="grid gap-1 sm:grid-cols-2">
              {overflow.map((item) => (
                <Link
                  key={item.href}
                  href={item.href}
                  role="menuitem"
                  aria-current={item.active ? "page" : undefined}
                  onClick={closeAll}
                  className={`nav-panel-item ${item.active ? "is-current" : ""}`}
                >
                  <NavGlyph name={item.icon} className="size-[18px] shrink-0" />
                  {item.label}
                </Link>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {/* On a phone the same destinations are a sidebar rather than a panel
          under the bar. A panel pushed the page down and put thirteen entries
          in a two-column grid the thumb had to aim at; a sidebar gives each
          one a full-width row at the edge the thumb already rests on, and
          leaves the page where it was underneath.

          Always in the DOM, so it can slide rather than appear, and `inert`
          while closed so nothing inside it takes focus or reaches a screen
          reader. */}
      <div className="nav-sidebar-layer xl:hidden" data-open={compact ? "" : undefined}>
        <button
          type="button"
          tabIndex={-1}
          aria-hidden
          className="nav-scrim"
          onClick={closeAll}
        />
        <aside
          id={sidebarId}
          aria-label="Main"
          className="nav-sidebar"
          inert={!compact}
        >
          <div className="nav-sidebar-head">
            <span className="text-sm font-medium text-on-brand">Menu</span>
            <button
              type="button"
              onClick={closeAll}
              aria-label="Close the menu"
              className="nav-sidebar-close"
            >
              <span aria-hidden>×</span>
            </button>
          </div>

          <nav aria-label="Destinations" className="nav-sidebar-list">
            {[...items, ...overflow].map((item) => (
              <Link
                key={item.href}
                href={item.href}
                aria-current={item.active ? "page" : undefined}
                onClick={closeAll}
                className={`nav-panel-item ${item.active ? "is-current" : ""}`}
              >
                <NavGlyph name={item.icon} className="size-[18px] shrink-0" />
                {item.label}
              </Link>
            ))}
          </nav>

          <div className="nav-sidebar-foot">
            <ThemeToggle />
            <div className="flex flex-wrap items-center gap-2">{trailing}</div>
          </div>
        </aside>
      </div>
    </div>
  );
}
