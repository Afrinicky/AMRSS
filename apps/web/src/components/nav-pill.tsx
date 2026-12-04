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
  const [markX, setMarkX] = useState<number | null>(null);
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
      setMarkX(null);
      return;
    }
    const outer = container.getBoundingClientRect();
    const inner = tab.getBoundingClientRect();
    setMarkX(inner.left - outer.left + inner.width / 2);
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
    if (ready || markX === null) return;
    const frame = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(frame);
  }, [ready, markX]);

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

          {/* The gold arch. Its own `left: -28px` puts its centre on the row's
              origin, so the measured tab centre is the whole translation. */}
          <span
            aria-hidden
            className="nav-mark"
            data-ready={ready ? "" : undefined}
            data-shown={markX !== null ? "" : undefined}
            style={markX !== null ? ({ "--mark-x": `${markX}px` } as React.CSSProperties) : undefined}
          >
            <svg viewBox="0 0 56 10" fill="none" preserveAspectRatio="none">
              <path
                d="M1 8.6C10 8.6 14 1.6 28 1.6S46 8.6 55 8.6"
                stroke="var(--color-accent)"
                strokeWidth="2.1"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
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
