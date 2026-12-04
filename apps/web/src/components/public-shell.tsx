import Link from "next/link";

import { NavPill } from "@/components/nav-pill";

/**
 * The frame around every public page.
 *
 * Deliberately lighter than the signed-in console's shell: there is no account,
 * no permission-filtered navigation, and one call to action — sign in — because
 * the people who do more than read are the ones who have a login. The tabs move
 * between the aggregate views anyone may see.
 */

const PUBLIC_NAV = [
  { href: "/", label: "Overview", icon: "overview" },
  { href: "/empiric", label: "Empiric guidance", icon: "empiric" },
  { href: "/antibiogram", label: "Antibiogram", icon: "antibiogram" },
  { href: "/organisms", label: "Organisms", icon: "organisms" },
  { href: "/antibiotics", label: "Antibiotics", icon: "antibiotics" },
  { href: "/specimens", label: "Specimens", icon: "specimens" },
] as const;

export function PublicShell({
  current,
  children,
}: {
  current: string;
  children: React.ReactNode;
}) {
  return (
    <div className="min-h-screen">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded focus:bg-surface focus:px-3 focus:py-2 focus:text-sm"
      >
        Skip to content
      </a>

      <NavPill
        items={PUBLIC_NAV.map((item) => ({ ...item, active: item.href === current }))}
        brand={
          <Link href="/" className="flex shrink-0 items-center gap-2.5 text-on-brand">
            <CultureMark />
            <span className="text-lg font-semibold tracking-tight">
              AMR<span className="accent-text">SS</span>
            </span>
          </Link>
        }
        trailing={
          <Link href="/console" className="nav-action nav-action-strong">
            Sign in
          </Link>
        }
      />

      <main id="main" className="mx-auto max-w-[1440px] px-4 pb-8 pt-2 sm:px-6">
        {children}
      </main>

      <footer className="mx-auto max-w-[1440px] px-4 py-10 text-xs text-ink-muted sm:px-6">
        <p className="measure-wide border-t border-line pt-4">
          Figures are the regional aggregate: pooled across every contributing laboratory,
          with combinations below the reporting threshold withheld. They cover the whole period
          held unless a narrower one is chosen. They describe surveillance, not an individual
          result, and are not a prescribing guide. Access to facility-level data and administration is through{" "}
          <Link href="/console" className="text-brand-700 underline">
            sign in
          </Link>
          .
        </p>
      </footer>
    </div>
  );
}

/** The culture-plate mark, matching the console's, so the two halves read as one
 *  system. Kept local to avoid the public bundle importing the console shell. */
function CultureMark() {
  return (
    <span
      aria-hidden
      className="flex size-8 items-center justify-center rounded-full bg-white/12 ring-1 ring-white/20"
    >
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none">
        <circle cx="12" cy="12" r="9" stroke="var(--color-accent)" strokeWidth="2" />
        <circle cx="9.5" cy="10" r="1.6" fill="var(--color-accent)" />
        <circle cx="14.5" cy="11.5" r="1.2" fill="var(--color-accent)" />
        <circle cx="11" cy="14.5" r="1" fill="var(--color-accent)" />
      </svg>
    </span>
  );
}
