"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";

/**
 * The tail of the console navigation, behind one "More" control.
 *
 * Thirteen destinations do not fit a header row. At 1440px — a standard laptop,
 * not an edge case — the row wrapped, and six entries dropped onto a second
 * line underneath the brand mark, where they read as an accident rather than a
 * level of the hierarchy. The header took a hundred pixels off every page to
 * say so.
 *
 * The split is by frequency, not by permission: the first seven are the
 * surveillance views someone opens all day, and the rest are the ones they
 * open when something needs attending to. Permission filtering happens before
 * this component sees anything, so an account that holds none of the tail
 * entries never renders the control at all.
 *
 * Deliberately not a `<details>` element, which was the cheaper option. A
 * details panel does not close when you click past it, and a navigation menu
 * that stays open behind the page you just moved to is worse than a second
 * row. This closes on outside pointer-down, on Escape, and on navigation, and
 * it returns focus to the button when Escape closes it.
 *
 * The panel is positioned `fixed` against a measured trigger rectangle rather
 * than `absolute` inside the header. It has to be: below `lg` the navigation
 * is a horizontally scrolling row, and an absolutely positioned child of a
 * scroll container is clipped by it — the first build of this rendered the
 * menu correctly into the DOM and showed a 1px sliver of it. Fixed positioning
 * leaves the scroll container entirely, and the measurement is redone on
 * resize and on scroll so the panel cannot drift away from its button.
 */

export interface OverflowItem {
  href: string;
  label: string;
  active: boolean;
}

export function NavOverflow({ items, label = "More" }: { items: OverflowItem[]; label?: string }) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ top: number; right: number } | null>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  const place = useCallback(() => {
    const box = trigger.current?.getBoundingClientRect();
    if (!box) return;
    setAnchor({ top: box.bottom + 8, right: Math.max(8, window.innerWidth - box.right) });
  }, []);

  // Whether anything behind the control is the page being shown. If so the
  // control itself carries the current-page marking, so the header still
  // answers "where am I" without the panel being open.
  const holdsCurrent = items.some((item) => item.active);

  useEffect(() => {
    if (!open) return;
    place();

    function onPointerDown(event: PointerEvent) {
      const target = event.target as Node;
      if (wrapper.current?.contains(target)) return;
      if (document.getElementById(panelId)?.contains(target)) return;
      setOpen(false);
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    }

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", place);
    // `true` so a scroll in the navigation row, not just the page, is caught.
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, place, panelId]);

  if (items.length === 0) return null;

  return (
    <div ref={wrapper} className="relative shrink-0">
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          place();
          setOpen((value) => !value);
        }}
        className={`flex h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-sm font-medium transition-colors ${
          holdsCurrent || open
            ? "bg-white/15 text-on-brand"
            : "text-on-brand-muted hover:bg-white/10 hover:text-on-brand"
        } ${holdsCurrent ? "shadow-[inset_0_-2px_0_0_var(--color-accent)]" : ""}`}
      >
        {label}
        <svg
          aria-hidden
          width="10"
          height="7"
          viewBox="0 0 10 7"
          fill="none"
          className={`transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        >
          <path
            d="M1 1.5 5 5.5 9 1.5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {open && anchor ? (
        <div
          id={panelId}
          role="menu"
          style={{ top: anchor.top, right: anchor.right }}
          className="nav-overflow-panel fixed z-30 min-w-56 overflow-hidden rounded-xl border border-line bg-surface py-1.5 shadow-xl shadow-black/20"
        >
          {items.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              role="menuitem"
              aria-current={item.active ? "page" : undefined}
              onClick={() => setOpen(false)}
              className={`block px-3.5 py-2.5 text-sm transition-colors ${
                item.active
                  ? "bg-brand-50 font-medium text-brand-700"
                  : "text-ink hover:bg-surface-muted"
              }`}
            >
              {item.label}
            </Link>
          ))}
        </div>
      ) : null}
    </div>
  );
}
