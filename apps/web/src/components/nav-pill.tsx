"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { NavGlyph, type NavIcon } from "@/components/nav-icons";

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
 * A fixed-width gold arch, 56px, that translates to sit under the target tab —
 * the active one at rest, the hovered or focused one while you are pointing at
 * the row. Fixed width is the whole trick: it can be moved with `translateX`
 * alone, so there is no `width` transition making the browser lay the row out
 * sixty times a second, and no `scaleX` stretching the curve's stroke and
 * radius out of shape on a wide tab.
 *
 * `--mark-x` is a registered custom property, so it interpolates as a length
 * instead of being swapped at the end of the transition. Declaring it in CSS
 * also keeps the timing in the stylesheet beside the two shared easing curves,
 * rather than in a style attribute here.
 *
 * On first paint the indicator is placed with no transition at all. Navigating
 * remounts this component — the console shell is rendered per page, not in a
 * layout — so an entrance would replay on every page load, which is tens of
 * times a day and well past where motion still reads as deliberate. It moves
 * when you point at it, and not otherwise.
 */

/** The hump's drawing width. It is scaled to whatever tab it is cradling, so
 *  this is only the unit the scale is expressed in. */
const HUMP = 100;

/** How far the cradle reaches past the tab on each side. Without it the
 *  curve's shoulders come down through the ends of the label. */
const CRADLE_PAD = 15;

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
    scale: number;
    left: number;
    right: number;
  } | null>(null);
  const [ready, setReady] = useState(false);

  const dock = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const tabs = useRef<Array<HTMLElement | null>>([]);
  const moreButton = useRef<HTMLButtonElement | null>(null);
  const panelId = useId();

  // The overflow control counts as a tab for the indicator, and it carries the
  // current-page marking when the page being shown is behind it — otherwise
  // the row cannot answer "where am I" until somebody opens the panel.
  const overflowHoldsCurrent = overflow.some((item) => item.active);
  const activeIndex = overflowHoldsCurrent
    ? items.length
    : items.findIndex((item) => item.active);
  const target = pointing ?? activeIndex;

  const measure = useCallback(() => {
    const container = row.current;
    const tab = target >= 0 ? tabs.current[target] : null;
    if (!container || !tab) {
      setRail(null);
      return;
    }
    const outer = container.getBoundingClientRect();
    const inner = tab.getBoundingClientRect();
    const left = inner.left - outer.left;
    const width = outer.width || 1;
    const span = inner.width + CRADLE_PAD * 2;
    setRail({
      x: left - CRADLE_PAD,
      // The hump takes the tab's own width plus a margin, so the cradle hugs
      // whatever it is around rather than cutting across a long label.
      scale: span / HUMP,
      // Fractions of the row, so the two straight runs can be scaled rather
      // than resized. Every one of these is affine in the measured left and
      // width and they share one transition, which is what keeps the three
      // pieces welded at every frame of the move rather than only at its two
      // ends.
      left: Math.max(0, (left - CRADLE_PAD) / width),
      right: Math.max(0, (width - (left - CRADLE_PAD + span)) / width),
    });
  }, [target]);

  useLayoutEffect(measure, [measure]);

  useEffect(() => {
    const container = row.current;
    if (!container) return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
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

  // Touch reports a hover on tap and keeps it until the next tap elsewhere,
  // which would park the indicator on a tab nobody is pointing at. Only a real
  // pointer moves it.
  const point = (index: number) => (event: React.PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    setPointing(index);
  };

  const panelItems = compact ? [...items, ...overflow] : overflow;

  return (
    <div ref={dock} className="nav-dock sticky top-0 z-40 px-3 pb-3 pt-3 sm:px-4">
      <div className="nav-pill mx-auto flex max-w-[1440px] items-center gap-3 px-3 py-2 sm:gap-4 sm:px-5">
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

          {/* The rail: two straight runs and one travelling hump, which is
              how the reference draws it — a single line along the bar that
              rises to cradle whatever is active rather than a mark parked
              under it. Three pieces because a shape cannot be tweened with a
              transform, but a scale and a translate can: the runs scale
              horizontally (a 2px line scaled sideways is still a 2px line)
              and the hump, fixed at 84px, only moves. */}
          <span
            aria-hidden
            className="nav-rail"
            data-ready={ready ? "" : undefined}
            data-shown={rail ? "" : undefined}
            style={
              rail
                ? ({
                    "--rail-x": `${rail.x}px`,
                    "--rail-s": rail.scale,
                    "--rail-l": rail.left,
                    "--rail-r": rail.right,
                  } as React.CSSProperties)
                : undefined
            }
          >
            <span className="nav-rail-run nav-rail-run-left" />
            <span className="nav-rail-hump">
              <svg viewBox="0 0 100 56" fill="none" preserveAspectRatio="none">
                <path
                  d="M0 54C20 54 20 12 50 12S80 54 100 54"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
            </span>
            <span className="nav-rail-run nav-rail-run-right" />
          </span>
        </div>

        <div className="ml-auto hidden shrink-0 items-center gap-2 xl:flex">{trailing}</div>

        <button
          type="button"
          aria-expanded={compact}
          aria-controls={compact ? panelId : undefined}
          onClick={() => setCompact((open) => !open)}
          className="nav-compact ml-auto flex xl:hidden"
        >
          <span aria-hidden className={`nav-burger ${compact ? "is-open" : ""}`}>
            <span />
            <span />
          </span>
          Menu
        </button>
      </div>

      {menu || compact ? (
        <div
          id={panelId}
          role="menu"
          className={`nav-panel mx-auto mt-2 p-2 ${compact ? "max-w-[1440px]" : "max-w-2xl"}`}
        >
          <div className="grid gap-1 sm:grid-cols-2">
            {panelItems.map((item) => (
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

          {compact ? (
            <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-white/15 px-1 pt-3">
              {trailing}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
