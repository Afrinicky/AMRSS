"use client";

import { useEffect, useState } from "react";

type Theme = "light" | "dark";

const KEY = "amrss-theme";

/**
 * Light or dark, chosen and remembered.
 *
 * Two named options rather than one button that flips, because a flipping
 * button has to be read twice: once to see which icon it is showing and once
 * to work out whether that is the current state or the thing it would do. The
 * knob says which theme is on, and each half says what tapping it gets you.
 *
 * The choice is written to the document immediately and to localStorage for
 * next time; the inline script in the root layout puts it back before the
 * first paint. Nothing round-trips — a theme change that waits on the network
 * feels broken, and this one has nothing to ask the server about.
 *
 * `mounted` is not ceremony. The server renders the light state because light
 * is the default, and the script may have changed it before React arrives; so
 * the switch reads the document rather than assuming, and holds its visual
 * state back for one tick rather than rendering a knob under the wrong half.
 */
export function ThemeToggle({ className = "" }: { className?: string }) {
  const [theme, setTheme] = useState<Theme>("light");
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
    setMounted(true);
  }, []);

  function choose(next: Theme) {
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem(KEY, next);
    } catch {
      // Private browsing refuses storage. The page still changes; it simply
      // forgets, which is a better outcome than refusing to change.
    }
    setTheme(next);
  }

  return (
    <div
      className={`theme-switch ${className}`}
      data-theme={mounted ? theme : undefined}
      role="group"
      aria-label="Colour theme"
    >
      <span aria-hidden className="theme-switch-knob" />
      {OPTIONS.map((option) => (
        <button
          key={option.value}
          type="button"
          onClick={() => choose(option.value)}
          aria-pressed={mounted ? theme === option.value : undefined}
          className="theme-switch-option"
        >
          {option.icon}
          {option.label}
        </button>
      ))}
    </div>
  );
}

const SUN = (
  <svg viewBox="0 0 20 20" aria-hidden className="size-[15px] shrink-0">
    <circle cx="10" cy="10" r="3.6" fill="currentColor" />
    {[0, 45, 90, 135, 180, 225, 270, 315].map((angle) => (
      <line
        key={angle}
        x1="10"
        y1="2.4"
        x2="10"
        y2="4.4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        transform={`rotate(${angle} 10 10)`}
      />
    ))}
  </svg>
);

const MOON = (
  <svg viewBox="0 0 20 20" aria-hidden className="size-[15px] shrink-0">
    {/* One path, not a disc with a disc cut out of it: the crescent has to keep
        its shape against a dark ground as well as a light one. */}
    <path
      d="M15.6 12.6A6.6 6.6 0 0 1 7.4 4.4a6.6 6.6 0 1 0 8.2 8.2Z"
      fill="currentColor"
    />
  </svg>
);

const OPTIONS: Array<{ value: Theme; label: string; icon: React.ReactNode }> = [
  { value: "light", label: "Light", icon: SUN },
  { value: "dark", label: "Dark", icon: MOON },
];
