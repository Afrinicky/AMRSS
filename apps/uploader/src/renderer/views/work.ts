/**
 * Checks & uploads — one module, three tabs.
 *
 * The three screens answer one question asked three ways: what is wrong with
 * the records (Checks), what has gone to the platform and what has not
 * (Uploads), and, for a reviewer, what laboratories have sent (Submissions).
 * They share a frame with the WHONET database — the same tabs, the same panel,
 * the same dense tables — because a person moves between them and the
 * database constantly: a finding opens its record there, and saving brings
 * them back here.
 *
 * Which tabs appear follows what the account and the computer are for. A
 * laboratory workstation has Checks and Uploads; an account that reviews
 * batches has Submissions; an administrator on a machine with no WHONET file
 * has only Submissions, and lands on it.
 */

import { api, type Status } from "../api.js";
import type { ViewContext } from "../app.js";
import { isLaboratoryWorkstation } from "../nav.js";
import { el } from "../ui.js";

export type WorkRoute = "validation" | "upload" | "submissions";

interface WorkTab {
  route: WorkRoute;
  label: string;
  /** The figure beside the name: what is waiting on somebody. */
  count: number | null;
  tone: "bad" | "warn" | "plain";
}

/** Held batches, read from the platform at most once a minute: the count on a
 * tab is not worth a request on every redraw. */
let heldBatches: { count: number | null; at: number } = { count: null, at: 0 };

export function canReview(status: Status): boolean {
  return status.session?.permissions.includes("batch:review") ?? false;
}

export function workTabs(status: Status): WorkTab[] {
  const tabs: WorkTab[] = [];
  if (isLaboratoryWorkstation(status)) {
    const fix = status.workspace.validation?.blockedRowKeys.length ?? 0;
    const waiting = status.pending?.total ?? 0;
    tabs.push(
      { route: "validation", label: "Checks", count: fix || null, tone: "bad" },
      { route: "upload", label: "Uploads", count: waiting || null, tone: "plain" },
    );
  }
  if (canReview(status)) {
    tabs.push({ route: "submissions", label: "Submissions", count: heldBatches.count || null, tone: "warn" });
  }
  return tabs;
}

/** Where the module opens for this account. */
export function workEntry(status: Status): WorkRoute {
  return workTabs(status)[0]?.route ?? "validation";
}

export interface WorkFrame {
  /** The panel under the tabs, for the tab's own content. */
  body: HTMLElement;
}

/**
 * Draw the module's frame for one tab, and return the panel to fill.
 * Null when the tab is not this account's: the module has moved to one that is.
 */
export function workFrame(
  host: HTMLElement,
  context: ViewContext,
  active: WorkRoute,
  actions: Array<HTMLElement | null> = [],
): WorkFrame | null {
  const tabs = workTabs(context.status);
  if (!tabs.some((tab) => tab.route === active)) {
    const fallback = tabs[0]?.route;
    if (fallback && fallback !== active) {
      context.navigate(fallback);
      return null;
    }
  }

  host.classList.add("work-page");
  const strip = el("div", { className: "db-tabs work-tabs", attrs: { role: "tablist" } });
  for (const tab of tabs) {
    const current = tab.route === active;
    strip.append(
      el("button", {
        className: `db-tab${current ? " active" : ""}`,
        attrs: { role: "tab", "aria-selected": String(current) },
        onClick: () => {
          if (!current) context.navigate(tab.route);
        },
        children: [
          el("span", { className: "db-tab-name", text: tab.label }),
          tab.count !== null
            ? el("span", { className: `db-tab-count tone-${tab.tone}`, text: tab.count.toLocaleString() })
            : null,
        ],
      }),
    );
  }

  const body = el("div", { className: "db-body work-body" });
  host.replaceChildren(
    el("div", {
      className: "page-head",
      children: [
        el("h2", { text: "Checks & uploads" }),
        el("div", { className: "page-actions", children: actions.filter((node): node is HTMLElement => node !== null) }),
      ],
    }),
    strip,
    body,
  );

  if (canReview(context.status) && Date.now() - heldBatches.at > 60_000) void refreshHeld(strip);
  return { body };
}

async function refreshHeld(strip: HTMLElement): Promise<void> {
  heldBatches.at = Date.now();
  const result = await api.platformBatches({ status: "qc_hold" });
  if (!result.ok) return;
  heldBatches = { count: result.data?.length ?? 0, at: Date.now() };
  noteHeld(strip, heldBatches.count);
}

/** Put the held-batch figure on the Submissions tab, where it is drawn. */
export function noteHeld(strip: Element | null, count: number | null): void {
  heldBatches = { count, at: Date.now() };
  const tab = [...(strip?.querySelectorAll(".db-tab") ?? [])].find(
    (node) => node.querySelector(".db-tab-name")?.textContent === "Submissions",
  );
  if (!tab) return;
  tab.querySelector(".db-tab-count")?.remove();
  if (count) tab.append(el("span", { className: "db-tab-count tone-warn", text: count.toLocaleString() }));
}

/** Which WHONET file a workspace key belongs to: the first file's rows carry no
 * prefix, every other file's carry its name. */
export function fileOfKey(status: Status, key: string): string | null {
  const readable = status.workspace.sources.filter((source) => source.problem === null);
  const hash = key.indexOf("#");
  if (hash > 0) return key.slice(0, hash);
  return readable[0]?.label ?? null;
}

/** A file's name the way the database's tabs show it. */
export function fileName(label: string | null): string {
  return (label ?? "").replace(/\.[^.]+$/, "");
}

/** One line of a summary strip: a figure and what it counts. Clickable where
 * there is somewhere to go. */
export function figure(
  value: string,
  label: string,
  options: { tone?: string; onClick?: () => void; title?: string; active?: boolean } = {},
): HTMLElement {
  const children = [
    options.tone ? el("span", { className: "db-dot" }) : null,
    el("strong", { text: value }),
    document.createTextNode(` ${label}`),
  ];
  if (!options.onClick) {
    return el("span", { className: `db-chip static${options.tone ? ` tone-${options.tone}` : ""}`, children });
  }
  return el("button", {
    className: `db-chip${options.tone ? ` tone-${options.tone}` : ""}${options.active ? " active" : ""}`,
    attrs: { title: options.title ?? "", "aria-pressed": String(Boolean(options.active)) },
    onClick: options.onClick,
    children,
  });
}
