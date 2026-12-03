/**
 * National oversight: every region at once.
 *
 * The one screen the regional console cannot assemble, because the regional
 * console is bounded by construction — it answers every question about one
 * block and none about the others. A superadmin reading it would see one
 * region's numbers and have no way to tell whether that was the country.
 *
 * It does not repeat the resistance picture. Regional surveillance already
 * computes that over every region at once for a national account, because the
 * request carries no block. This answers the other question, the one only
 * national authority has to answer: which regions are functioning, and where
 * the figures are thin enough that the resistance picture should be read with
 * care.
 *
 * Nothing is recomputed here beyond summing what the API sent. A total worked
 * out in a renderer is a total that can disagree with the browser console's.
 */

import { api, type NationalRegion } from "../../api.js";
import type { ViewContext } from "../../app.js";
import { badge, card, count, el, empty, notice, relativeTime, table, tally } from "../../ui.js";

export async function renderNational(host: HTMLElement, context: ViewContext): Promise<void> {
  const online =
    context.status.connectivity.online && context.status.session?.mode === "online";

  host.replaceChildren(heading());

  if (!online) {
    host.append(
      notice(
        "warn",
        "This is the platform's picture of the whole programme, so it needs a connection.",
      ),
    );
    return;
  }

  host.append(el("div", { className: "loading", text: "Loading the national picture…" }));

  const reply = await api.platformNational();
  host.replaceChildren(heading());

  if (!reply.ok || !reply.data) {
    host.append(notice("bad", reply.message));
    return;
  }

  const { regions, unscopedAccounts } = reply.data;

  if (regions.length === 0) {
    host.append(empty("No region exists yet. The first one is created under Network."));
    return;
  }

  const facilities = regions.reduce((n, r) => n + r.facilityCount, 0);
  const active = regions.reduce((n, r) => n + r.activeFacilities, 0);
  const isolates = regions.reduce((n, r) => n + r.isolatesThisMonth, 0);
  const overdue = regions.reduce((n, r) => n + r.overdueFacilities, 0);
  const nonCompliant = regions.reduce((n, r) => n + r.qualityNoncompliant, 0);
  const silent = regions.filter((r) => r.reportingThisWeek === 0).length;

  // Four, not six: the size of the programme belongs under the table it
  // describes, and a row of tiles that wraps to leave one orphan reads as a
  // layout accident rather than a fifth thing worth looking at.
  host.append(
    card(
      "Needs attention",
      undefined,
      el("div", {
        className: "stat-row",
        children: [
          tile("Regions silent this week", count(silent), "No facility reported"),
          tile("Facilities overdue", count(overdue), "Past their upload schedule"),
          tile("Quality follow-up", count(nonCompliant), "QC or EQA not current"),
          tile("Unscoped accounts", count(unscopedAccounts), "Belong to no region"),
        ],
      }),
    ),
  );

  host.append(
    card(
      "Regions",
      `${tally(regions.length, "region")} · ${count(active)} of ${count(facilities)} facilities `
        + `active · ${count(isolates)} isolates this month. Districts and facilities count those `
        + "reporting against those enrolled.",
      table<NationalRegion>(
        [
          {
            label: "Region",
            sticky: true,
            value: (row) =>
              el("div", {
                className: "cell-stack",
                children: [
                  el("span", { className: "cell-title", text: row.name }),
                  el("span", {
                    className: "cell-sub",
                    text: `${row.code} · ${row.governingBody}`,
                  }),
                ],
              }),
          },
          { label: "Status", value: (row) => statusBadge(row.status) },
          { label: "Districts", numeric: true, value: (row) => `${row.districtsReporting} / ${row.districtCount}` },
          { label: "Facilities", numeric: true, value: (row) => `${row.activeFacilities} / ${row.facilityCount}` },
          {
            label: "Reported (week)",
            title: "Facilities in this region that have submitted in the last seven days.",
            numeric: true,
            value: (row) =>
              row.reportingThisWeek === 0
                ? badge("bad", "none")
                : count(row.reportingThisWeek),
          },
          {
            label: "Overdue",
            numeric: true,
            value: (row) => (row.overdueFacilities > 0 ? badge("warn", count(row.overdueFacilities)) : "—"),
          },
          {
            label: "Quality",
            numeric: true,
            title: "Facilities whose QC or EQA attestation is not current.",
            value: (row) => (row.qualityNoncompliant > 0 ? badge("warn", count(row.qualityNoncompliant)) : "—"),
          },
          { label: "Isolates (month)", numeric: true, value: (row) => count(row.isolatesThisMonth) },
          { label: "Last submission", value: (row) => relativeTime(row.lastSubmissionAt) },
          { label: "Accounts", numeric: true, value: (row) => count(row.accountCount) },
        ],
        regions,
      ),
    ),
  );
}

function heading(): HTMLElement {
  return el("div", {
    className: "page-head",
    children: [
      el("div", {
        children: [
          el("h2", { text: "National oversight" }),
          el("p", {
            text: "Every region at once: who is reporting, who has gone quiet, and where "
              + "quality needs following up.",
          }),
        ],
      }),
    ],
  });
}

function tile(label: string, value: string, hint?: string | null): HTMLElement {
  return el("div", {
    className: "stat",
    children: [
      el("div", { className: "label", text: label }),
      el("div", { className: value.length > 9 ? "value long" : "value", text: value }),
      hint ? el("div", { className: "hint", text: hint }) : null,
    ].filter(Boolean) as Node[],
  });
}

function statusBadge(status: string): HTMLElement {
  const text = status.replaceAll("_", " ");
  return badge(status === "active" ? "ok" : "warn", text);
}
