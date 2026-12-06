import Link from "next/link";

import type { NavIcon } from "@/components/nav-icons";
import { NavPill, type PillItem } from "@/components/nav-pill";
import type { Profile } from "@/lib/api";
import { placeQuery } from "@/lib/place";
import { currentPlace } from "@/lib/place-memory";

/** Any one of these opens the surveillance views. An account holding none of
 * them — which a custom role can be, and a facility administrator granted
 * nothing beyond its own accounts is — is kept away from pages that would
 * answer 403, and lands somewhere it can work instead. */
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
  // The only way to the facility-change queue. Every built-in role that can
  // approve one already holds something else on this list, but a custom role
  // granted this permission alone would otherwise have no route to the page.
  "facility:approve_details",
  // Likewise the submissions queue. A held batch is counted in nothing until
  // somebody rules on it, so an account that may rule must have a route to it.
  "batch:review",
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
 * need that: a regional administrator and a facility administrator both reach
 * Accounts by different permissions, and previously the surveillance links
 * were shown unconditionally — so an account holding no surveillance
 * permission at all was offered nine links that answer 403. */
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
  icon: NavIcon;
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
  { href: "/console", label: "Overview", icon: "overview", permission: SURVEILLANCE, primary: true },
  { href: "/console/empiric", label: "Empiric guidance", icon: "empiric", permission: SURVEILLANCE, primary: true },
  { href: "/console/antibiogram", label: "Antibiogram", icon: "antibiogram", permission: SURVEILLANCE, primary: true },
  { href: "/console/organisms", label: "Organisms", icon: "organisms", permission: SURVEILLANCE, primary: true },
  { href: "/console/antibiotics", label: "Antibiotics", icon: "antibiotics", permission: SURVEILLANCE, primary: true },
  { href: "/console/specimens", label: "Specimens", icon: "specimens", permission: SURVEILLANCE, primary: true },
  { href: "/console/trends", label: "Trends", icon: "trends", permission: SURVEILLANCE, primary: true },
  { href: "/console/national", label: "National", icon: "national", permission: null, roles: ["superadmin"] },
  { href: "/console/alerts", label: "Alerts", icon: "alerts", permission: SURVEILLANCE },
  { href: "/console/comparison", label: "Comparison", icon: "comparison", permission: "surveillance:view_regional" },
  { href: "/console/coverage", label: "Coverage", icon: "coverage", permission: "surveillance:view_regional" },
  { href: "/console/reports", label: "Reports", icon: "reports", permission: "surveillance:view_regional" },
  { href: "/console/admin", label: "Administration", icon: "administration", permission: ADMIN_CONSOLE },
  { href: "/console/admin/users", label: "Accounts", icon: "accounts", permission: USER_ADMIN },
];

/** The six tiers, plus the retired values an account may still carry until the
 * migration that reassigns it has run — labelled rather than shown raw. */
const ROLE_LABELS: Record<string, string> = {
  clinician: "Clinician",
  laboratory_staff: "Laboratory scientist",
  facility_administrator: "Facility administrator",
  district_amr_administrator: "District AMR administrator",
  regional_amr_administrator: "Regional AMR administrator",
  superadmin: "Superadmin",
  data_steward: "Data steward",
  auditor: "Auditor",
  system_administrator: "System administrator",
};

/** The views that honour the remembered place, so their links carry it.
 *
 * Carrying it rather than leaving the cookie to speak for itself is not belt
 * and braces. The browser reuses a page it rendered in the last thirty seconds
 * (see `staleTimes` in next.config), and a cookie set after that render cannot
 * reach into a page already cached. Naming the place in the link gives each
 * place its own address, so a tab visited half a minute ago cannot come back
 * with the whole country in it.
 *
 * The rest of the console is left alone: Administration, Reports and the audit
 * trail are not filtered by geography, and a parameter they ignore would still
 * sit in the address bar implying otherwise. */
const PLACE_AWARE = new Set([
  "/console",
  "/console/empiric",
  "/console/antibiogram",
  "/console/organisms",
  "/console/antibiotics",
  "/console/specimens",
  "/console/trends",
  "/console/comparison",
]);

export async function Shell({
  profile,
  current,
  children,
}: {
  profile: Profile;
  current: string;
  children: React.ReactNode;
}) {
  const query = placeQuery(await currentPlace());
  const visible = NAV.filter((item) => {
    if (item.roles && !item.roles.includes(profile.role)) return false;
    if (item.permission === null) return true;
    const needed = Array.isArray(item.permission) ? item.permission : [item.permission];
    return needed.some((permission) => profile.permissions.includes(permission));
  });
  const toPill = (item: (typeof NAV)[number]): PillItem => ({
    href: PLACE_AWARE.has(item.href) ? `${item.href}${query}` : item.href,
    label: item.label,
    icon: item.icon,
    // Compared against the bare path: which tab is current does not depend on
    // which place it is showing.
    active: item.href === current,
  });
  const inRow = visible.filter((item) => item.primary).map(toPill);
  const inMenu = visible.filter((item) => !item.primary).map(toPill);

  const initials = profile.full_name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");

  return (
    <div className="min-h-screen">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded focus:bg-surface focus:px-3 focus:py-2 focus:text-sm"
      >
        Skip to content
      </a>

      <NavPill
        items={inRow}
        overflow={inMenu}
        brand={
          <Link href="/console" className="nav-brand">
            <span className="nav-brand-badge">
              <CultureMark className="size-7" />
            </span>
            <span className="text-lg font-semibold tracking-tight">
              AMR<span className="accent-text">SS</span>
            </span>
          </Link>
        }
        trailing={
          <>
            {/* The initials carry identity in the pill; the name and role
                appear beside them where there is room, and in the panel on a
                narrow screen, which is where the two read out in full. */}
            <span className="nav-avatar" aria-hidden>
              {initials}
            </span>
            <div className="min-w-0 xl:hidden 2xl:block">
              <div className="truncate text-sm font-medium text-on-brand">
                {profile.full_name}
              </div>
              <div className="truncate text-xs text-on-brand-muted">
                {ROLE_LABELS[profile.role] ?? profile.role}
              </div>
            </div>
            <Link href="/console/account/password" className="nav-action">
              Password
            </Link>
            <form action="/api/signout" method="post">
              <button type="submit" className="nav-action">
                Sign out
              </button>
            </form>
          </>
        }
      />

      <main id="main" className="mx-auto max-w-[1440px] px-4 pb-8 pt-2 sm:px-6">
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

      <footer className="brand-gradient brand-edge-top mt-4">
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
    <section className="brand-gradient brand-edge-bottom mb-6 overflow-hidden rounded-[--radius-card]">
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
