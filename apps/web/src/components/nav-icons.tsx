/**
 * One glyph per navigation destination.
 *
 * The pill stacks a glyph over its label, so the glyph has to survive at 20px
 * with the label still carrying the meaning — it is a landmark you aim at once
 * you know where things are, not a puzzle to decode. Everything below is drawn
 * on the same 24-unit grid with the same 1.6 stroke so the row reads as one
 * set rather than fifteen separate drawings.
 *
 * Deliberately hand-drawn rather than an icon package. Fifteen glyphs is less
 * code than the dependency, and half of these — a culture plate, a vial, a
 * sensitivity grid — have no good match in a general-purpose set.
 */

export type NavIcon =
  | "overview"
  | "empiric"
  | "antibiogram"
  | "organisms"
  | "antibiotics"
  | "specimens"
  | "trends"
  | "national"
  | "alerts"
  | "comparison"
  | "coverage"
  | "reports"
  | "administration"
  | "accounts"
  | "more";

const PATHS: Record<NavIcon, React.ReactNode> = {
  // Four panels: the dashboard.
  overview: (
    <>
      <rect x="3" y="3" width="7.5" height="7.5" rx="1.8" />
      <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.8" />
      <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8" />
      <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.8" />
    </>
  ),
  // A clipboard with a tick: the recommendation you act on before a result.
  empiric: (
    <>
      <path d="M9 4H7.5A1.5 1.5 0 0 0 6 5.5v13A1.5 1.5 0 0 0 7.5 20h9a1.5 1.5 0 0 0 1.5-1.5v-13A1.5 1.5 0 0 0 16.5 4H15" />
      <rect x="9" y="2.5" width="6" height="3" rx="1.1" />
      <path d="m9.3 13.2 1.9 1.9 3.5-3.9" />
    </>
  ),
  // The sensitivity grid: organisms down, agents across.
  antibiogram: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9h18M9 9v11M15 9v11" />
    </>
  ),
  // A plate with colonies.
  organisms: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="9.4" cy="10" r="1.5" />
      <circle cx="14.6" cy="13.4" r="1.9" />
      <circle cx="10.6" cy="15" r="1" />
    </>
  ),
  // A capsule.
  antibiotics: (
    <>
      <rect x="2.6" y="8.2" width="18.8" height="7.6" rx="3.8" transform="rotate(-38 12 12)" />
      <path d="M9.1 7.1 16.9 16.9" />
    </>
  ),
  // A specimen vial.
  specimens: (
    <>
      <path d="M8.5 3h7M10 3v13.5a2.5 2.5 0 0 0 5 0V3" />
      <path d="M10 11.5h5" />
    </>
  ),
  trends: (
    <>
      <path d="M3 19.5h18" />
      <path d="m4.5 15 4.5-5 3.5 3L20 5.5" />
      <path d="M20 10V5.5h-4.5" />
    </>
  ),
  // The country: a globe, not an outline, because the outline is the map.
  national: (
    <>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M3.4 12h17.2" />
      <path d="M12 3.4c2.4 2.4 3.6 5.3 3.6 8.6s-1.2 6.2-3.6 8.6c-2.4-2.4-3.6-5.3-3.6-8.6S9.6 5.8 12 3.4Z" />
    </>
  ),
  alerts: (
    <>
      <path d="M12 3.6 21 19.4H3Z" />
      <path d="M12 9.8v4.1" />
      <path d="M12 16.9h.01" />
    </>
  ),
  // Two columns of different heights: one place measured against another.
  comparison: (
    <>
      <path d="M3 20.4h18" />
      <rect x="5" y="9" width="5" height="9" rx="1.4" />
      <rect x="14" y="4.5" width="5" height="13.5" rx="1.4" />
    </>
  ),
  // A part of a whole.
  coverage: (
    <>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M12 3.4V12l6.1 6.1" />
    </>
  ),
  reports: (
    <>
      <path d="M13.5 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5Z" />
      <path d="M13.5 3v5.5H19" />
      <path d="M8.8 13h6.4M8.8 16.6h4.3" />
    </>
  ),
  // Sliders: the settings behind the surveillance.
  administration: (
    <>
      <path d="M4 7.5h16M4 16.5h16" />
      <circle cx="9.5" cy="7.5" r="2.4" />
      <circle cx="15" cy="16.5" r="2.4" />
    </>
  ),
  accounts: (
    <>
      <circle cx="9.5" cy="8.2" r="3.4" />
      <path d="M3.6 19.4c.5-3.1 3-5.2 5.9-5.2s5.4 2.1 5.9 5.2" />
      <path d="M16.2 5.4a3.4 3.4 0 0 1 0 6.5" />
      <path d="M17.4 14.6c1.7.7 2.9 2.4 3.2 4.5" />
    </>
  ),
  more: (
    <>
      <circle cx="5.5" cy="12" r="1.3" />
      <circle cx="12" cy="12" r="1.3" />
      <circle cx="18.5" cy="12" r="1.3" />
    </>
  ),
};

export function NavGlyph({ name, className = "size-5" }: { name: NavIcon; className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      {PATHS[name]}
    </svg>
  );
}
