/**
 * What this account sees down the side, and why.
 *
 * The application does two different jobs for two different kinds of person,
 * and the navigation is where that has to be honest.
 *
 * A **laboratory** works on the file on this computer: the grid, the checks,
 * the corrections, the analysis, the upload. Those modules are about *this
 * machine's* data, so they appear when this machine has data — a WHONET file
 * configured — or when the account belongs to a facility.
 *
 * An **administrator** does the same duties here as in the browser console:
 * accounts, the network of regions and laboratories, the submission queues, the
 * audit trail. They are not facility users and are not asked to pretend to be
 * one; the laboratory modules simply are not their work.
 *
 * Every entry is gated on a permission the platform actually issues, read from
 * the session rather than inferred from the role name. That matters for one
 * specific reason: the role list is not closed. A permission moved between
 * roles on the server changes this menu on the next sign-in, with nothing here
 * to update — whereas a menu written as `if (role === "laboratory_staff")` would
 * go quietly wrong, and a role defined on the server after this build shipped
 * would get no menu at all.
 *
 * Hiding is a courtesy, never a control. Everything behind these entries is
 * refused at the API for an account that should not reach it, exactly as it is
 * for the browser.
 */

import type { Status } from "./api.js";

export type Permission =
  | "upload:submit"
  | "surveillance:view_own_facility"
  | "surveillance:view_regional"
  | "surveillance:view_cross_facility"
  | "batch:review"
  | "mapping:review"
  | "facility:enroll"
  | "facility:propose_details"
  | "facility:approve_details"
  | "block:manage"
  | "block:create"
  | "user:manage"
  | "user:manage_facility"
  | "audit:read"
  | "methodology:manage";

export interface NavItem {
  route: string;
  label: string;
  /** The single-glyph mark drawn beside the label. Deliberately abstract: a
   * pictogram of a laboratory means nothing at 18 pixels, whereas a consistent
   * set of simple shapes gives each module a position the eye learns. */
  icon: string;
  /** Other routes that are part of this entry: the analysis tabs, and the
   * upload history that now lives on the Uploads screen. The entry is marked
   * as current on any of them. */
  also?: string[];
  /** Shown when any of these is held. Absent means everyone. */
  needs?: Permission[];
  /** Shown only when this machine is set up as a laboratory workstation. */
  laboratory?: boolean;
  /** Or, for a `laboratory` entry, when any of these is held. */
  orNeeds?: Permission[];
  /** Shown only to these roles, whatever permissions they hold.
   *
   * The exception the paragraph above warns against, and it earns it: national
   * oversight is not a permission. A regional administrator holds
   * `block:manage` for its own block, so gating this entry on a permission
   * would offer every region's figures to the person responsible for one. The
   * API refuses it the same way — on the tier, not on a permission — so this
   * is the menu agreeing with the server rather than guessing ahead of it. */
  roles?: string[];
}

export interface NavGroup {
  /** Null for the laboratory's own group, which leads and needs no heading. */
  group: string | null;
  items: NavItem[];
}

/** The five analysis views, shown as tabs of one screen. */
export const ANALYSIS_TABS: Array<{ route: string; label: string }> = [
  { route: "antibiogram", label: "Antibiogram" },
  { route: "organisms", label: "Organisms" },
  { route: "antibiotics", label: "Antimicrobials" },
  { route: "specimens", label: "Specimens & sites" },
  { route: "trends", label: "Trends" },
];

/**
 * The menu.
 *
 * A laboratory's day is four places — what is happening, the WHONET database,
 * what needs fixing and what has gone up, and what the data says — so those
 * four lead and carry no heading. Everything else is somebody else's work or something
 * opened rarely, and is grouped below them.
 */
export const NAV: NavGroup[] = [
  {
    group: null,
    items: [
      { route: "dashboard", label: "Home", icon: "home", laboratory: true },
      { route: "database", label: "WHONET database", icon: "rows", laboratory: true },
      // Checks, Uploads and, for a reviewer, Submissions: three tabs of one
      // module. A reviewer on a machine with no WHONET file sees it too, with
      // Submissions alone.
      {
        route: "validation",
        label: "Checks & uploads",
        icon: "check",
        laboratory: true,
        orNeeds: ["batch:review"],
        also: ["upload", "history", "submissions"],
      },
      {
        route: "antibiogram",
        label: "Analysis",
        icon: "matrix",
        laboratory: true,
        also: ANALYSIS_TABS.map((tab) => tab.route),
      },
    ],
  },
  {
    group: "Platform",
    items: [
      // Ungated, and the only entry here that is. The map is the platform's
      // own drawing of whatever this account may read: a national account sees
      // the country, a regional one its region, a scientist their district
      // with their own bench marked on it. There is no narrower thing to gate
      // it on, and the endpoint resolves the scope itself.
      { route: "map", label: "Surveillance map", icon: "compass" },
      {
        route: "national",
        label: "National oversight",
        icon: "map",
        roles: ["superadmin"],
      },
      {
        route: "regional",
        label: "Regional picture",
        icon: "globe",
        needs: ["surveillance:view_regional", "surveillance:view_cross_facility"],
      },
      // Both halves of the same screen: a laboratory proposes a correction to
      // its own entry, an administrator rules on what the laboratories it
      // oversees have proposed. Held by permission rather than split in two,
      // because an account that can do both should see both at once.
      {
        route: "facility",
        label: "Facility register",
        icon: "pin",
        needs: ["facility:propose_details", "facility:approve_details"],
      },
    ],
  },
  {
    group: "Administration",
    items: [
      { route: "accounts", label: "Accounts", icon: "people", needs: ["user:manage", "user:manage_facility"] },
      { route: "network", label: "Network", icon: "network", needs: ["facility:enroll", "block:manage"] },
      { route: "audit", label: "Audit trail", icon: "seal", needs: ["audit:read"] },
    ],
  },
  {
    group: "Tools",
    items: [
      // Its own module, not a settings panel: this is the table a laboratory
      // reads while it works, consulted far more often than it is configured.
      { route: "breakpoints", label: "Breakpoints", icon: "table" },
      { route: "settings", label: "Settings", icon: "sliders" },
    ],
  },
];

/** The entry a route belongs to, for marking the menu. */
export function navOwner(route: string): string {
  for (const group of NAV) {
    for (const item of group.items) {
      if (item.route === route || item.also?.includes(route)) return item.route;
    }
  }
  return route;
}

/**
 * Whether this installation is a laboratory workstation.
 *
 * True once a WHONET file has been chosen, and true for any account attached to
 * a facility even before that — a laboratory scientist signing in on a fresh
 * machine needs to *see* the modules in order to finish setting one up. A
 * national administrator on their own laptop sees neither, which is right:
 * there is no WHONET file on it and they are not the person who would load one.
 */
export function isLaboratoryWorkstation(status: Status): boolean {
  return status.setupComplete || status.session?.facilityId !== null;
}

export function visibleNav(status: Status): NavGroup[] {
  const held = new Set(status.session?.permissions ?? []);
  const laboratory = isLaboratoryWorkstation(status);

  return NAV.map((group) => ({
    group: group.group,
    items: group.items.filter((item) => {
      if (item.laboratory && !laboratory && !item.orNeeds?.some((permission) => held.has(permission))) {
        return false;
      }
      if (item.roles && !item.roles.includes(status.session?.role ?? "")) return false;
      if (!item.needs) return true;
      return item.needs.some((permission) => held.has(permission));
    }),
  })).filter((group) => group.items.length > 0);
}

/** Where to land after signing in.
 *
 * Not always the dashboard. An administrator with no laboratory on this machine
 * would land on an empty screen telling them to choose a WHONET file, which is
 * not their job and not their machine's purpose. */
export function defaultRoute(status: Status): string {
  const groups = visibleNav(status);
  if (isLaboratoryWorkstation(status)) return status.setupComplete ? "dashboard" : "setup";
  // An administrator's day starts on the platform's own screens; the review
  // queue is a tab they open, not where they land.
  const first = groups.flatMap((group) => group.items).find((item) => !item.laboratory);
  return first?.route ?? groups[0]?.items[0]?.route ?? "settings";
}

/** Where a menu entry opens for this account. */
export function entryRoute(item: NavItem, status: Status): string {
  if (item.route === "validation" && !isLaboratoryWorkstation(status)) return "submissions";
  return item.route;
}

/**
 * The navigation marks.
 *
 * Inline paths on a 24-unit grid, stroked rather than filled so they hold their
 * weight beside text at any size and inherit the current colour in both
 * themes. Drawn here rather than pulled from an icon package: eleven shapes is
 * not worth a dependency on a laboratory workstation, and every dependency in
 * this application is one more thing to vouch for.
 */
export const ICONS: Record<string, string> = {
  home: "M4 10.5L12 4l8 6.5V20a1 1 0 01-1 1h-4.5v-6h-5v6H5a1 1 0 01-1-1z",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  rows: "M3 6h18M3 12h18M3 18h18",
  check: "M4 12.5l5 5L20 6.5",
  upload: "M12 19V5M6 11l6-6 6 6M4 21h16",
  matrix: "M4 4h16v16H4zM4 9.5h16M4 15h16M9.5 4v16M15 4v16",
  cell: "M12 3a9 9 0 100 18 9 9 0 000-18zM8.5 10.5a1 1 0 100 .01M14 9a1 1 0 100 .01M12 15a1 1 0 100 .01",
  flask: "M9 3h6M10 3v6L5 19a1.5 1.5 0 001.3 2.2h11.4A1.5 1.5 0 0019 19l-5-10V3M7.5 14h9",
  drop: "M12 3s6 6.7 6 10.5a6 6 0 11-12 0C6 9.7 12 3 12 3z",
  trend: "M3 17l5.5-5.5 3.5 3.5L21 6M21 6h-5M21 6v5",
  globe: "M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z",
  inbox: "M3 13h5l1.5 3h5L16 13h5M5 5h14l2 8v6H3v-6z",
  people: "M8 11a3.2 3.2 0 100-6.4A3.2 3.2 0 008 11zM2.5 20c0-3 2.5-5 5.5-5s5.5 2 5.5 5M16 11.5a3 3 0 100-6M17 15.2c2.6.4 4.5 2.3 4.5 4.8",
  network: "M12 3v5M6.5 21v-4M17.5 21v-4M4 8h16v4H4zM6.5 12v5M17.5 12v5M12 12v5",
  seal: "M12 3l2.4 1.7 2.9-.3 1 2.8 2.4 1.7-1 2.8 1 2.8-2.4 1.7-1 2.8-2.9-.3L12 21l-2.4-1.7-2.9.3-1-2.8L3.3 15l1-2.8-1-2.8 2.4-1.7 1-2.8 2.9.3z",
  table: "M3 5h18v14H3zM3 10h18M9 10v9M15 10v9",
  pin: "M12 21s7-6.3 7-11a7 7 0 10-14 0c0 4.7 7 11 7 11zM12 12.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z",
  map: "M9 4.5L3.5 6.8v12.7L9 17.2l6 2.3 5.5-2.3V4.5L15 6.8zM9 4.5v12.7M15 6.8v12.7",
  compass: "M12 3a9 9 0 100 18 9 9 0 000-18zM15.3 8.7l-1.8 4.8-4.8 1.8 1.8-4.8z",
  clock: "M12 3a9 9 0 100 18 9 9 0 000-18zM12 7.5V12l3 2",
  sliders: "M4 7h9M17 7h3M4 17h3M11 17h9M15 4.5v5M7 14.5v5",
  file: "M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8zM14 3v5h5M9 13h6M9 17h4",
  link: "M10 14a4.5 4.5 0 006.4 0l3-3a4.5 4.5 0 00-6.4-6.4l-1 1M14 10a4.5 4.5 0 00-6.4 0l-3 3a4.5 4.5 0 006.4 6.4l1-1",
  alert: "M12 4l9 16H3zM12 10v4M12 17.2v.1",
  out: "M15 4h3a2 2 0 012 2v12a2 2 0 01-2 2h-3M10 16l-4-4 4-4M6 12h10",
  external: "M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 01-2 2H6a2 2 0 01-2-2V8a2 2 0 012-2h4",
  chevron: "M8 10l4 4 4-4",
  live: "M12 12h.01M8.5 15.5a5 5 0 010-7M15.5 8.5a5 5 0 010 7M5.6 18.4a9 9 0 010-12.8M18.4 5.6a9 9 0 010 12.8",
  sun: "M12 7a5 5 0 100 10 5 5 0 000-10zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4",
};
