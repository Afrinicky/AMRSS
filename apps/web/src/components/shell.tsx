import Link from "next/link";

import { NavOverflow } from "@/components/nav-overflow";
import type { Profile } from "@/lib/api";

/** Any one of these opens the surveillance views. Roles holding none of them —
 * the system administrator and the auditor — are kept away from pages that
 * would answer 403, and land somewhere they can work instead. */
const SURVEILLANCE = [
  "surveillance:view_regional",
  "surveillance:view_cross_facility",
  "surveillance:view_own_facility",
];

const ADMIN_CONSOLE = [
  "facility:enroll",
  "block:manage",
  "dictionary:manage",
  "mapping:review",
  "methodology:manage",
  "qc:manage_gating",
  "audit:read",
];

const USER_ADMIN = ["user:manage", "user:manage_facility"];

// Everything the shell links to lives under /console now — the signed-in half
// of the platform. The public dashboard is a separate, login-free tree at the
// root, so these paths all carry the prefix.
export function landingPathFor(profile: Profile): string {
  if (SURVEILLANCE.some((p) => profile.permissions.includes(p))) return "/console";
  if (USER_ADMIN.some((p) => profile.permissions.includes(p))) return "/console/admin/users";
  if (profile.permissions.includes("audit:read")) return "/console/admin/audit";
  return "/console/account/password";
}

/** Navigation is filtered by permission, but the API enforces access
 * independently. Hiding a link is a courtesy to the user, never a control —
 * SDD 7 requires enforcement at the API layer.
 *
 * `permission` accepts a list, satisfied by holding any one of them. Two roles
 * need that: a system administrator and a facility administrator both reach
 * Accounts by different permissions, and previously the surveillance links
 * were shown unconditionally — so the two roles that hold no surveillance
 * permission at all were offered nine links that answer 403. */
/** `primary` entries sit in the header row; the rest live behind "More".
 *
 * Thirteen destinations never fitted one row — at 1440px the header wrapped
 * onto a second line under the brand mark. The split is by how often a view is
 * opened rather than by who may open it: the daily surveillance reading is in
 * the row, and the views someone goes to when something needs doing are one
 * click away, Alerts first among them.
 *
 * Seven is not an aesthetic choice. Eight entries plus the account block came
 * to about 1420px against 1392px of content width, and the overflow pushed the
 * account block onto a line of its own. Permission filtering is applied first, so a role holding only
 * the tail still sees a "More" control and a role holding none sees nothing. */
const NAV: Array<{
  href: string;
  label: string;
  permission: string | string[] | null;
  /** Shown only to these roles, whatever permissions they hold. One entry needs
   * it: national oversight is not a permission — a regional administrator holds
   * `block:manage` for its own block — so the link cannot be filtered the way
   * every other one is. It leads the overflow rather than the row: the row is
   * full at seven, and no other role sees this entry, so first in "More" is
   * first for everyone who has it. */
  roles?: string[];
  primary?: boolean;
}> = [
  { href: "/console", label: "Overview", permission: SURVEILLANCE, primary: true },
  { href: "/console/empiric", label: "Empiric guidance", permission: SURVEILLANCE, primary: true },
  { href: "/console/antibiogram", label: "Antibiogram", permission: SURVEILLANCE, primary: true },
  { href: "/console/organisms", label: "Organisms", permission: SURVEILLANCE, primary: true },
  { href: "/console/antibiotics", label: "Antibiotics", permission: SURVEILLANCE, primary: true },
  { href: "/console/specimens", label: "Specimens", permission: SURVEILLANCE, primary: true },
  { href: "/console/trends", label: "Trends", permission: SURVEILLANCE, primary: true },
  { href: "/console/national", label: "National", permission: null, roles: ["superadmin"] },
  { href: "/console/alerts", label: "Alerts", permission: SURVEILLANCE },
  { href: "/console/comparison", label: "Comparison", permission: "surveillance:view_regional" },
  { href: "/console/coverage", label: "Coverage", permission: "surveillance:view_regional" },
  { href: "/console/reports", label: "Reports", permission: "surveillance:view_regional" },
  { href: "/console/admin", label: "Administration", permission: ADMIN_CONSOLE },
  { href: "/console/admin/users", label: "Accounts", permission: USER_ADMIN },
];

const ROLE_LABELS: Record<string, string> = {
  clinician: "Clinician",
  laboratory_staff: "Laboratory staff",
  facility_administrator: "Facility administrator",
  data_steward: "Data steward",
  district_amr_administrator: "District AMR administrator",
  regional_amr_administrator: "Regional AMR administrator",
  superadmin: "Superadmin",
  auditor: "Auditor",
  system_administrator: "System administrator",
};

export function Shell({
  profile,
  current,
  children,
}: {
  profile: Profile;
  current: string;
  children: React.ReactNode;
}) {
  const visible = NAV.filter((item) => {
    if (item.roles && !item.roles.includes(profile.role)) return false;
    if (item.permission === null) return true;
    const needed = Array.isArray(item.permission) ? item.permission : [item.permission];
    return needed.some((permission) => profile.permissions.includes(permission));
  });
  const inRow = visible.filter((item) => item.primary);
  const inMenu = visible
    .filter((item) => !item.primary)
    .map((item) => ({ href: item.href, label: item.label, active: item.href === current }));

  return (
    <div className="min-h-screen">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded focus:bg-surface focus:px-3 focus:py-2 focus:text-sm"
      >
        Skip to content
      </a>

      {/* The header carries the brand green rather than sitting white on white.
          It is chrome only — no clinical value is ever encoded in it.

          Below `lg`, the navigation would stack into a column taller than the
          first screenful of content, so the row reorders: brand and account sit
          on one line and the navigation becomes a single horizontally
          scrollable row beneath them. `order` does the reordering rather than
          duplicated markup, so there is one nav in the accessibility tree, not
          two.

          Above `lg` the navigation never wraps — the entries past the seventh
          are behind the "More" control, which is what keeps this header one row
          tall at every width instead of two. */}
      {/* `z-40`: `.culture-field` sets `isolation: isolate`, so the header is
          its own stacking context. Without an explicit z-index it paints in
          document order, which put the page hero — also a `.culture-field` —
          over the navigation menu. */}
      <header className="brand-gradient brand-edge-bottom culture-field relative z-40">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center gap-x-6 gap-y-3 px-4 py-2.5 sm:px-6 lg:flex-nowrap">
          <Link href="/console" className="order-1 flex shrink-0 items-center gap-2.5">
            <CultureMark />
            <span className="flex items-baseline gap-2">
              <span className="text-lg font-semibold tracking-tight text-on-brand">
                AMR<span className="accent-text">SS</span>
              </span>
              {/* The spelled-out name only appears once there is room for it
                  beside a full navigation row; below that it pushed "Coverage"
                  onto a second line on its own. */}
              <span className="hidden text-xs text-on-brand-muted 2xl:inline">
                Antimicrobial Resistance Surveillance
              </span>
            </span>
          </Link>

          <nav
            aria-label="Main"
            className="scroll-row order-3 -mx-1 flex w-full min-w-0 items-center gap-0.5 overflow-x-auto px-1 lg:order-2 lg:mx-0 lg:w-auto lg:flex-1 lg:px-0"
          >
            {inRow.map((item) => {
              const active = item.href === current;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  className={`flex h-11 shrink-0 items-center whitespace-nowrap rounded-lg px-3 text-sm font-medium transition-colors ${
                    active
                      ? "bg-white/15 text-on-brand shadow-[inset_0_-2px_0_0_var(--color-accent)]"
                      : "text-on-brand-muted hover:bg-white/10 hover:text-on-brand"
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
            <NavOverflow items={inMenu} />
          </nav>

          <div className="order-2 ml-auto flex shrink-0 items-center gap-2 text-right lg:order-3">
            <div className="hidden min-w-0 sm:block">
              <div className="truncate text-sm font-medium text-on-brand">{profile.full_name}</div>
              <div className="truncate text-xs text-on-brand-muted">
                {ROLE_LABELS[profile.role] ?? profile.role}
              </div>
            </div>
            <Link
              href="/console/account/password"
              className="hidden h-11 items-center rounded-lg border border-white/25 px-3.5 text-sm text-on-brand-muted transition-colors hover:bg-white/10 hover:text-on-brand sm:flex"
            >
              Password
            </Link>
            <form action="/api/signout" method="post">
              <button
                type="submit"
                className="flex h-11 items-center rounded-lg border border-white/25 px-3.5 text-sm text-on-brand-muted transition-colors hover:bg-white/10 hover:text-on-brand"
              >
                Sign out
              </button>
            </form>
          </div>
        </div>
      </header>

      <main id="main" className="mx-auto max-w-[1440px] px-4 py-8 sm:px-6">
        {/* Shown on every page rather than only on the account screen: the
            window between an administrative reset and the owner choosing their
            own password is the window in which the audit trail cannot say who
            acted, and it should be short. */}
        {profile.must_change_password && current !== "/account/password" ? (
          <p className="measure-wide mb-6 rounded-[--radius-card] border border-accent-strong/45 bg-accent/10 px-4 py-3 text-sm text-ink">
            This account is using a password an administrator set.{" "}
            <Link href="/console/account/password" className="font-medium text-brand-700 underline">
              Choose your own
            </Link>{" "}
            — until you do, actions recorded against this account cannot be attributed to you
            alone.
          </p>
        ) : null}
        {children}
      </main>

      <footer className="brand-gradient brand-edge-top culture-field mt-4">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-4 px-4 py-5 sm:px-6">
          <div className="flex items-center gap-2.5">
            <CultureMark />
            <div>
              <div className="text-sm font-semibold text-on-brand">
                AMR<span className="accent-text">SS</span>
              </div>
              <div className="text-xs text-on-brand-muted">
                Antimicrobial Resistance Surveillance System
              </div>
            </div>
          </div>
          <p className="measure text-xs text-on-brand-muted">
            AMRSS reports surveillance intelligence, not prescribing advice. Figures reflect
            de-identified data submitted by participating laboratories.
          </p>
        </div>
      </footer>
    </div>
  );
}

/**
 * The product mark: a culture plate with colonies and an inhibition zone — the
 * disk-diffusion image this whole system is built around. It gives the interface
 * a domain identity that a generic chart icon would not, without decorating any
 * clinical figure.
 */
export function CultureMark({ className = "size-7" }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} role="img" aria-label="AMRSS">
      <circle cx="16" cy="16" r="14" fill="currentColor" opacity="0.14" />
      <circle cx="16" cy="16" r="14" fill="none" stroke="currentColor" strokeWidth="1.5" opacity="0.55" />
      {/* The antimicrobial disk and its zone of inhibition. */}
      <circle
        cx="16"
        cy="16"
        r="6.5"
        fill="none"
        stroke="var(--color-accent)"
        strokeWidth="1"
        strokeDasharray="2 2"
        opacity="0.85"
      />
      <circle cx="16" cy="16" r="2.6" fill="var(--color-accent)" />
      {/* Colonies growing beyond the zone edge. */}
      <circle cx="8.4" cy="10.5" r="1.5" fill="currentColor" opacity="0.75" />
      <circle cx="24" cy="11.5" r="1.2" fill="currentColor" opacity="0.6" />
      <circle cx="9.5" cy="22.5" r="1.3" fill="currentColor" opacity="0.65" />
      <circle cx="23" cy="22" r="1.6" fill="currentColor" opacity="0.7" />
    </svg>
  );
}

/**
 * Green page banner, matching the overview hero so every view is framed the same
 * way. Chrome only: the aside slot takes counts and context, never a
 * susceptibility figure — those belong in the antibiogram with their n and
 * period attached.
 */
export function PageHeading({
  title,
  description,
  aside,
}: {
  title: string;
  description?: string;
  aside?: React.ReactNode;
}) {
  return (
    <section className="brand-gradient brand-edge-bottom culture-field mb-6 overflow-hidden rounded-[--radius-card]">
      <div className="flex flex-wrap items-center justify-between gap-6 px-4 py-5 sm:px-6">
        <div className="min-w-[16rem] flex-1">
          <h1 className="text-2xl font-semibold tracking-tight text-on-brand">{title}</h1>
          {description ? (
            <p className="mt-1.5 max-w-3xl text-sm text-on-brand-muted">{description}</p>
          ) : null}
        </div>
        {aside ? <div className="flex flex-wrap items-center gap-4">{aside}</div> : null}
      </div>
    </section>
  );
}

/** A figure on a green banner. */
export function BannerFigure({
  label,
  value,
  detail,
}: {
  label: string;
  value: string | number;
  detail?: string;
}) {
  return (
    <div className="rounded-xl border border-white/20 bg-white/10 px-4 py-3">
      <div className="accent-text text-xs font-medium uppercase tracking-wide">{label}</div>
      <div className="tabular mt-1 text-2xl font-semibold text-on-brand">{value}</div>
      {detail ? <div className="text-xs text-on-brand-muted">{detail}</div> : null}
    </div>
  );
}
