/**
 * The application shell: sign-in, navigation, and the connection light.
 *
 * The shape is the shape of the rest of the software a laboratory uses — a
 * signed-in header, a module list down the side, one screen per task — rather
 * than a single page with everything on it. Uploading, checking data, looking
 * at an antibiogram, reviewing another laboratory's submission and appointing
 * an administrator are different jobs, done by different people, at different
 * times.
 *
 * Which of them appear is decided by `nav.ts` from the permissions the platform
 * issued this account, not by role names written into this file. An
 * administrator signing in on their own machine gets the consoles and none of
 * the laboratory modules; a scientist gets the laboratory and none of the
 * consoles; somebody who is both gets both.
 */

import { api, type Status } from "./api.js";
import { applyTheme, beep, cultureMark, el, icon, tally, toast } from "./ui.js";
import { ANALYSIS_TABS, defaultRoute, entryRoute, ICONS, navOwner, visibleNav } from "./nav.js";
import { renderSetup } from "./views/setup.js";
import { openConnectionSettings, renderSignIn } from "./views/signin.js";
import { renderDashboard } from "./views/dashboard.js";
import { renderDatabase } from "./views/database.js";
import { renderValidation } from "./views/validation.js";
import { renderUpload } from "./views/upload.js";
import {
  renderAntibiogram,
  renderAntibiotics,
  renderOrganisms,
  renderSpecimens,
  renderTrends,
} from "./views/analysis.js";
import { renderBreakpoints } from "./views/breakpoints.js";
import { renderFacility } from "./views/facility.js";
import { renderMap } from "./views/map.js";
import { renderSettings } from "./views/settings.js";
import { renderAccounts } from "./views/platform/accounts.js";
import { renderNetwork } from "./views/platform/network.js";
import { renderSubmissions } from "./views/platform/submissions.js";
import { renderAudit } from "./views/platform/audit.js";
import { renderRegional } from "./views/platform/regional.js";
import { renderNational } from "./views/platform/national.js";

export interface ViewContext {
  status: Status;
  navigate: (route: string) => void;
  refresh: () => Promise<void>;
}

type View = (host: HTMLElement, context: ViewContext) => void | Promise<void>;

/** Route → screen. Kept apart from the navigation definition so that a route
 * reached some other way — a deep link from a notice, a redirect after setup —
 * still resolves even when the menu entry for it is hidden. */
const VIEWS: Record<string, View> = {
  setup: renderSetup,
  dashboard: renderDashboard,
  database: renderDatabase,
  validation: renderValidation,
  upload: renderUpload,
  antibiogram: renderAntibiogram,
  organisms: renderOrganisms,
  antibiotics: renderAntibiotics,
  specimens: renderSpecimens,
  trends: renderTrends,
  map: renderMap,
  national: renderNational,
  regional: renderRegional,
  submissions: renderSubmissions,
  accounts: renderAccounts,
  network: renderNetwork,
  audit: renderAudit,
  breakpoints: renderBreakpoints,
  facility: renderFacility,
  // Upload history is part of the Uploads screen now; the route stays so the
  // tray and old notices still land somewhere sensible.
  history: renderUpload,
  settings: renderSettings,
};

const root = document.getElementById("app")!;

let status: Status | null = null;
let route: string | null = null;
let offlineAlarm: number | null = null;
let lastConnectionState: boolean | null = null;
/** The last upload-gate verdict drawn on screen. A status tick that changes it
 * has changed what the current view says, so the view is redrawn rather than
 * left claiming the batch can be sent while the header says the line is down. */
let lastGateCode: string | null = null;

async function refresh(): Promise<void> {
  status = await api.status();
  lastGateCode = status.gate.code;
  render();
}

function navigate(next: string): void {
  route = next;
  render();
}

function context(): ViewContext {
  return { status: status!, navigate, refresh };
}

function render(): void {
  if (!status) return;
  closeMenu();
  root.replaceChildren();

  if (!status.session) {
    renderSignIn(root, async () => {
      await refresh();
      // A laboratory that has not chosen its WHONET file yet has one job, and
      // it is the setup screen. An administrator on a machine that will never
      // hold one is sent to their own work instead.
      if (status && !status.setupComplete && status.session?.facilityId) navigate("setup");
    });
    return;
  }

  if (route === null || !reachable(route)) route = defaultRoute(status);
  if (ANALYSIS_TABS.some((tab) => tab.route === route)) lastAnalysis = route;

  const content = el("main", { className: "content", attrs: { id: "main" } });
  root.append(el("div", { className: "shell", children: [sidebar(), content] }));
  const view = VIEWS[route ?? ""] ?? VIEWS.settings!;
  void view(content, context());
}

/** The analysis tab somebody last had open, so Analysis reopens where they
 * left it. */
let lastAnalysis = "antibiogram";

/** Whether a route is one this account can still get to. Guards the case where
 * somebody is looking at a console and their role changes underneath them. */
function reachable(candidate: string): boolean {
  if (!status) return false;
  if (!(candidate in VIEWS)) return false;
  if (candidate === "setup") return status.session?.facilityId !== null || status.setupComplete;
  const owner = navOwner(candidate);
  return visibleNav(status).some((group) => group.items.some((item) => item.route === owner));
}

/* --- Chrome --------------------------------------------------------------- */

function sidebar(): HTMLElement {
  const state = status!;
  const current = navOwner(route ?? "");

  const nav = el("nav", { className: "side-nav", attrs: { "aria-label": "Main" } });
  for (const group of visibleNav(state)) {
    if (group.group) nav.append(el("div", { className: "side-group", text: group.group }));
    for (const item of group.items) {
      const target = item.route === "antibiogram" ? lastAnalysis : entryRoute(item, state);
      const active = current === item.route;
      const node = el("button", {
        className: `nav-item${active ? " active" : ""}`,
        attrs: active ? { "aria-current": "page" } : {},
        onClick: () => navigate(target),
        children: [
          icon(ICONS[item.icon] ?? ICONS.grid!, 20),
          el("span", { className: "nav-label", text: item.label }),
        ],
      });
      const count = navCount(item.route, state);
      if (count) node.append(count);
      nav.append(node);
    }
  }

  return el("aside", {
    className: "sidebar",
    children: [
      el("div", {
        className: "side-brand",
        children: [
          el("div", { className: "brand-mark", children: [cultureMark()] }),
          el("div", {
            className: "brand-text",
            children: [
              el("div", {
                className: "wordmark",
                children: [document.createTextNode("AMR"), el("span", { className: "accent", text: "SS" })],
              }),
              el("div", { className: "brand-sub", text: whereAmI(state) }),
            ],
          }),
        ],
      }),
      nav,
      el("div", { className: "side-foot", children: [statusLight(state), accountButton(state)] }),
    ],
  });
}

/** The figure beside a menu entry: only where something needs a person. */
function navCount(item: string, state: Status): HTMLElement | null {
  if (item === "validation") {
    const blocking = state.workspace.validation?.blockedRowKeys.length ?? 0;
    return blocking > 0
      ? el("span", { className: "nav-count bad", text: String(blocking), title: `${tally(blocking, "record")} to fix` })
      : null;
  }
  if (item === "settings" && state.mappingAttention > 0) {
    return el("span", {
      className: "nav-count warn",
      text: String(state.mappingAttention),
      title: `${tally(state.mappingAttention, "code")} to map`,
    });
  }
  if (item === "breakpoints" && state.session?.facilityId && !state.workspace.breakpoints.loaded) {
    return el("span", { className: "nav-count warn", text: "!", title: "No breakpoint table loaded" });
  }
  return null;
}

/**
 * Is the line up, and is it sending — one control, at the foot of the menu.
 * Pressing it re-reads WHONET and re-checks the connection.
 */
function statusLight(state: Status): HTMLElement {
  const online = state.connectivity.online && state.session?.mode === "online";
  const waiting = state.pending?.total ?? 0;
  const automatic = state.schedule.mode === "automatic";
  let sub: string;
  if (!online) sub = "Uploads resume when back online";
  else if (!state.setupComplete) sub = state.session?.facilityId ? "Setup not finished" : "Signed in";
  else if (state.automation.running) sub = "Uploading now…";
  else if (waiting > 0) sub = automatic ? `${waiting.toLocaleString()} waiting · uploads automatically` : `${waiting.toLocaleString()} waiting`;
  else sub = automatic ? "Uploading automatically" : "Everything uploaded";

  return el("button", {
    className: `side-status ${online ? "online" : "offline"}`,
    title: online
      ? `${state.connectivity.detail}${state.connectivity.latencyMs ? ` (${state.connectivity.latencyMs} ms)` : ""}`
      : state.connectivity.detail,
    onClick: () => {
      void api.reload().then(refresh);
    },
    children: [
      el("span", { className: "dot" }),
      el("span", {
        className: "side-status-text",
        children: [
          el("div", { className: "side-status-title", text: online ? "Online" : "Offline" }),
          el("div", { className: "side-status-sub", text: sub }),
        ],
      }),
    ],
  });
}

let openMenu: HTMLElement | null = null;

function closeMenu(): void {
  openMenu?.remove();
  openMenu = null;
  document.querySelector(".side-account")?.setAttribute("aria-expanded", "false");
}

function accountButton(state: Status): HTMLElement {
  const session = state.session!;
  const role =
    session.mode === "offline"
      ? `${session.roleLabel} · offline${
          session.offlineDaysRemaining !== null ? `, ${tally(session.offlineDaysRemaining, "day")} left` : ""
        }`
      : session.roleLabel;

  const trigger = el("button", {
    className: "side-account",
    attrs: { "aria-haspopup": "menu", "aria-expanded": "false" },
    children: [
      el("div", { className: "avatar", text: initials(session.fullName) }),
      el("div", {
        className: "who",
        children: [
          el("div", { className: "name", text: session.fullName }),
          el("div", { className: "role", text: role }),
        ],
      }),
      icon(ICONS.chevron!, 16),
    ],
  });
  trigger.querySelector("svg")?.classList.add("chevron");

  trigger.addEventListener("click", (event) => {
    event.stopPropagation();
    if (openMenu) {
      closeMenu();
      return;
    }
    const item = (label: string, glyph: string, action: () => void): HTMLElement =>
      el("button", {
        attrs: { role: "menuitem" },
        onClick: () => {
          closeMenu();
          action();
        },
        children: [icon(ICONS[glyph]!, 18), el("span", { text: label })],
      });
    const menu = el("div", {
      className: "menu",
      attrs: { role: "menu" },
      children: [
        item("Live upload window", "live", () => void api.liveOpen()),
        item("Open the AMRSS website", "external", () => void openConsole()),
        item("Settings", "sliders", () => navigate("settings")),
        el("hr"),
        item("Sign out", "out", () => void signOut()),
      ],
    });
    document.body.append(menu);
    const box = trigger.getBoundingClientRect();
    menu.style.left = `${box.left}px`;
    menu.style.width = `${box.width}px`;
    menu.style.bottom = `${window.innerHeight - box.top + 6}px`;
    openMenu = menu;
    trigger.setAttribute("aria-expanded", "true");
    (menu.querySelector("button") as HTMLButtonElement | null)?.focus();
  });
  return trigger;
}

document.addEventListener("click", (event) => {
  if (openMenu && !openMenu.contains(event.target as Node)) closeMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && openMenu) {
    closeMenu();
    (document.querySelector(".side-account") as HTMLElement | null)?.focus();
  }
});

/**
 * The line under the wordmark.
 *
 * Says what this window is looking at, which differs by who is signed in. A
 * facility user's answer is their laboratory; a regional administrator's is
 * their region; the national authority's is the programme.
 */
function whereAmI(state: Status): string {
  const session = state.session;
  if (session?.role === "superadmin") return "National programme";
  if (state.facility.code) return state.facility.name ?? state.facility.code;
  if (session?.regionalBlockId) return "Regional programme";
  return "Laboratory uploader";
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0]![0] ?? "";
  const last = parts.length > 1 ? (parts[parts.length - 1]![0] ?? "") : "";
  return `${first}${last}`.toUpperCase();
}

async function openConsole(): Promise<void> {
  const result = await api.openWebConsole();
  toast(result.message, result.ok ? "ok" : "warn");
}

async function signOut(): Promise<void> {
  status = await api.signOut();
  route = null;
  render();
}

/**
 * The offline alert.
 *
 * A red light is easy to miss on a busy bench, so being offline also makes a
 * sound at the interval the facility sets. It stops the moment the connection
 * returns, and it can be turned off in Settings for a laboratory where a
 * repeating tone would be intolerable — a shared bench, or a night shift.
 */
function updateOfflineAlarm(): void {
  const state = status;
  if (offlineAlarm !== null) {
    window.clearInterval(offlineAlarm);
    offlineAlarm = null;
  }
  if (!state?.session) return;
  const online = state.connectivity.online && state.session.mode === "online";
  if (online || !state.connectivitySettings.audibleAlert) return;

  beep();
  offlineAlarm = window.setInterval(
    () => beep(),
    Math.max(15, state.connectivitySettings.alertIntervalSeconds) * 1000,
  );
}

api.onStatus((next) => {
  const wasSignedIn = status?.session !== null && status?.session !== undefined;
  status = next;
  const online = next.connectivity.online && next.session?.mode === "online";

  if (next.session && lastConnectionState !== null && lastConnectionState !== online) {
    toast(
      online
        ? "Connection to the surveillance platform restored."
        : "Connection lost. You can keep working; uploads resume when the connection returns.",
      online ? "ok" : "warn",
    );
  }
  lastConnectionState = next.session ? online : null;
  updateOfflineAlarm();

  // Only redraw when something structural changed. Redrawing on every status
  // tick would reset a half-typed filter every thirty seconds; never redrawing
  // leaves a screen saying "ready to send" beside a header saying "offline".
  const gateChanged = lastGateCode !== null && lastGateCode !== next.gate.code;
  lastGateCode = next.gate.code;
  if (wasSignedIn !== (next.session !== null) || gateChanged) render();
  else if (next.session) refreshChrome();
});

function refreshChrome(): void {
  const shell = root.querySelector(".shell");
  const side = root.querySelector(".sidebar");
  if (!shell || !side || openMenu) return;
  shell.replaceChild(sidebar(), side);
}

/** A redraw held back because somebody was in the middle of an edit. */
let redrawWhenFree = false;

/** Whether redrawing now would take work out from under somebody: a dialog
 * open over the screen, or a cell being typed into. */
function busyEditing(): boolean {
  return document.querySelector(".modal-backdrop, .db-cell-input") !== null;
}

api.onData(({ trigger }) => {
  void api.status().then((next) => {
    status = next;
    if (trigger === "watcher") {
      toast("The WHONET file changed — data reloaded.", "ok");
      if (busyEditing()) redrawWhenFree = true;
      else render();
    } else {
      refreshChrome();
    }
  });
});

document.addEventListener("amrss:editing-done", () => {
  if (!redrawWhenFree || busyEditing()) return;
  redrawWhenFree = false;
  render();
});

api.onSchedule((event) => {
  toast(
    event.ran
      ? `Automatic upload: ${event.reason ?? "completed"}`
      : `Automatic upload held back: ${event.reason ?? "not ready"}`,
    event.ran ? "ok" : "warn",
  );
  applyTheme();
void refresh();
});

// The tray asking for a screen — "manage outstanding uploads" and the like.
api.onNavigate(({ route }) => {
  if (status) navigate(route);
});

// Help → Connection settings, from anywhere in the application.
api.onOpenConnectionSettings(() => {
  void openConnectionSettings(() => void refresh());
});

applyTheme();
void refresh();
