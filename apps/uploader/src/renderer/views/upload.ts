/**
 * Uploads — where data leaves the building, and what has.
 *
 * Two things are stated plainly here every time, because they are what a
 * facility is agreeing to. First, what is in the batch: counts, coverage,
 * checksum, nothing else. Second, what is *not* in it: no name, no hospital
 * number, no date of birth, no ward. The record that travels is assembled field
 * by field from an allow-list, so an identifier has nowhere to go — and pressing
 * send is the facility's consent to contribute what is listed.
 *
 * Every figure that stands for records somebody may need to look at opens
 * those records: the ones waiting, the ones kept back, the repeats. They open
 * in the WHONET database, and the database brings the person back here.
 */

import { api, type Status, type UploadLogEntry } from "../api.js";
import type { ViewContext } from "../app.js";
import {
  badge,
  button,
  bytes,
  count,
  dateTime,
  definitionList,
  el,
  notice,
  relativeTime,
  tally,
  toast,
} from "../ui.js";
import { formatMoment, formatPeriod, openDatabaseFiltered, useLocalDates, type Filter } from "./database.js";
import { figure, workFrame } from "./work.js";

const BACK = { route: "upload", label: "Uploads" };

/**
 * The outcome of the last send, kept outside the render.
 *
 * Sending ends with a refresh, and a refresh redraws the screen — which threw
 * the result away the instant it appeared. A laboratory saw a message flash and
 * vanish, and the one time that matters most is when the message was the reason
 * the upload was refused.
 */
let lastOutcome: { tone: "ok" | "warn" | "bad"; message: string; findings: string[] } | null = null;

/**
 * How the first prepare on a long history reports itself.
 *
 * A linkage key is memory-hard by design, and a laboratory with years of
 * records has thousands of patients to derive one for. That work happens off
 * the thread that draws this window, so nothing freezes — but minutes of a
 * screen saying only "Preparing…" is its own kind of broken. Showing the count
 * makes the wait a wait rather than a fault. It is shown once in a
 * laboratory's life: the keys are kept, so later batches derive only the
 * patients they have newly seen.
 *
 * Subscribed at module level, like the outcome above, because a subscription
 * taken out per render would leave one behind on every visit to this screen.
 */
let liveProgressHost: HTMLElement | null = null;
let progress: { done: number; total: number } | null = null;

function drawProgress(): void {
  const host = liveProgressHost;
  if (!host) return;
  if (!progress || progress.total === 0 || progress.done >= progress.total) {
    host.replaceChildren();
    return;
  }
  host.replaceChildren(
    notice(
      "info",
      `Deriving linkage keys for patients not seen before: ${count(progress.done)} of `
        + `${count(progress.total)}. Each one is kept, so the next batch will be quick.`,
    ),
  );
}

api.onPrepareProgress((next) => {
  progress = next;
  drawProgress();
});

export async function renderUpload(host: HTMLElement, context: ViewContext): Promise<void> {
  const frame = workFrame(host, context, "upload", [
    button("Download history", async () => {
      const result = await api.exportHistory();
      toast(result.message, result.ok ? "ok" : "warn");
    }),
  ]);
  if (!frame) return;
  const { body } = frame;

  const status = context.status;
  const [settings] = await Promise.all([api.settings(), useLocalDates()]);
  const log = [...settings.log].reverse();

  if (!status.logIntegrity.valid) {
    body.append(
      notice(
        "bad",
        `The upload log has been altered at entry ${status.logIntegrity.firstBrokenIndex + 1}. Report this to your AMR administrator before uploading anything further.`,
      ),
    );
  }

  const gate = status.gate;
  const waiting = status.pending?.total ?? 0;
  const previewHost = el("div");
  const resultHost = el("div");
  const progressHost = el("div");
  liveProgressHost = progressHost;
  drawProgress();

  const drawOutcome = (): void => {
    if (!lastOutcome) {
      resultHost.replaceChildren();
      return;
    }
    resultHost.replaceChildren(notice(lastOutcome.tone, lastOutcome.message));
    if (lastOutcome.findings.length > 0) {
      const list = el("ul", { className: "small" });
      for (const line of lastOutcome.findings) list.append(el("li", { text: line }));
      resultHost.append(list);
    }
  };

  const send = async (trigger: HTMLButtonElement): Promise<void> => {
    trigger.disabled = true;
    const label = trigger.textContent;
    trigger.textContent = "Uploading…";
    try {
      const result = await api.sendUpload();
      lastOutcome = {
        tone: result.ok ? (result.batchStatus === "qc_hold" ? "warn" : "ok") : "bad",
        message: result.message,
        findings: (result.findings ?? []).map((finding) => `${finding.code}: ${finding.message}`),
      };
    } catch (error) {
      // The last thing a laboratory sees before it assumes the data is in. It
      // must never fall silent here.
      lastOutcome = {
        tone: "bad",
        message: `The upload could not be completed: ${
          error instanceof Error ? error.message : String(error)
        }. Nothing was sent. Try again.`,
        findings: [],
      };
    } finally {
      trigger.disabled = false;
      trigger.textContent = label;
      drawOutcome();
      await context.refresh();
    }
  };

  const uploadNow: HTMLButtonElement = button("Upload now", () => send(uploadNow), "primary", {
    disabled: !gate.allowed || waiting === 0,
    title: gate.allowed ? "" : (gate.reason ?? ""),
  });

  /** What would go, before it goes. Local work only: nothing is transmitted
   * by previewing. */
  const preview: HTMLButtonElement = button("Preview batch", async () => {
    preview.disabled = true;
    previewHost.replaceChildren(el("div", { className: "empty", text: "Preparing…" }));
    let prepared;
    try {
      prepared = await api.prepareUpload();
    } finally {
      preview.disabled = false;
    }
    if (!prepared.ok || !prepared.summary) {
      previewHost.replaceChildren(notice("warn", prepared.message ?? "There is nothing new to send."));
      return;
    }
    const summary = prepared.summary;
    const sendThis: HTMLButtonElement = button("Upload this batch", () => send(sendThis), "primary", {
      disabled: !prepared.gate.allowed,
      title: prepared.gate.allowed ? "" : (prepared.gate.reason ?? ""),
    });
    previewHost.replaceChildren(
      el("div", {
        className: "preview",
        children: [
          definitionList([
            ["Results", count(summary.isolateCount)],
            ...(summary.amendedCount > 0
              ? ([["Corrections to results already sent", count(summary.amendedCount)]] as Array<[string, string]>)
              : []),
            ["Already on the platform, skipped", count(summary.skippedAsAlreadySent)],
            ...(summary.skippedBeforeHistoryStart > 0
              ? ([["Before your history start", count(summary.skippedBeforeHistoryStart)]] as Array<[string, string]>)
              : []),
            ["Period", formatPeriod(summary.coverageStart, summary.coverageEnd)],
            ["Organisms", count(summary.organismCount)],
            ["Susceptibility results", count(summary.resultCount)],
            ["Size", bytes(summary.compressedBytes)],
          ]),
          notice(
            "info",
            "No names, hospital numbers, dates of birth, wards or comments leave this computer. Each patient is represented by an irreversible key.",
          ),
          prepared.gate.allowed ? null : notice("warn", prepared.gate.reason ?? "Not ready to send."),
          el("div", { className: "toolbar", children: [sendThis, gateAction(prepared.gate, context)] }),
        ],
      }),
    );
  });

  // --- Where things stand ---------------------------------------------------
  const verdict =
    waiting === 0 ? "Everything is on the platform" : `${tally(waiting, "record")} waiting to upload`;
  const standing = status.platformStanding;
  body.append(
    el("div", {
      className: "work-status",
      children: [
        el("div", {
          children: [
            el("h3", { className: `work-headline${waiting === 0 ? " ok" : ""}`, text: verdict }),
            el("div", { className: "small muted", text: status.schedule.description }),
          ],
        }),
        el("div", { className: "page-actions", children: [preview, uploadNow] }),
      ],
    }),
    el("div", {
      className: "db-summary work-chips",
      children: [
        figure(count(waiting), "waiting", {
          tone: "waiting",
          onClick: waiting > 0 ? () => openDatabaseFiltered(context, "waiting", { returnTo: BACK }) : undefined,
          title: "See them in the WHONET database",
        }),
        figure(standing ? count(standing.inFigures) : "—", "on the platform", { tone: "uploaded" }),
        figure(status.lastSyncAt ? relativeTime(status.lastSyncAt) : "not yet", "last upload"),
        figure(status.facility.code ?? "—", "facility"),
      ],
    }),
    gate.allowed || gate.code === "nothing_to_send"
      ? el("span")
      : el("div", {
          className: "notice warn db-banner-action",
          children: [el("span", { text: gate.reason ?? "Not ready to send." }), gateAction(gate, context)],
        }),
    progressHost,
    resultHost,
    previewHost,
  );
  drawOutcome();

  const ledger = reconciliation(status, context);
  if (ledger) body.append(ledger);

  // --- What has gone -----------------------------------------------------
  body.append(el("h3", { className: "work-section", text: "History" }));
  if (log.length === 0) {
    body.append(el("div", { className: "work-empty", text: "Nothing has been uploaded from this computer yet." }));
    return;
  }
  const head = el("tr", {
    children: ["Sent", "Records", "Period", "Outcome", "How", "Detail"].map((label) =>
      el("th", { className: label === "Records" ? "num" : "", text: label }),
    ),
  });
  const rows = log.map((entry: UploadLogEntry) => {
    const now = entry.batchId ? settings.batchOutcomes?.[entry.batchId] : undefined;
    const detail = now && now !== entry.status ? `${LATER[now] ?? ""} ${entry.message}`.trim() : entry.message;
    return el("tr", {
      children: [
        el("td", { text: formatMoment(entry.timestamp), title: dateTime(entry.timestamp) }),
        el("td", { className: "num", text: count(entry.recordCount) }),
        el("td", { text: formatPeriod(entry.coverageStart, entry.coverageEnd) }),
        el("td", { children: [outcomeBadge(now || entry.status)] }),
        el("td", { text: entry.trigger === "automatic" ? "Automatic" : "Manual" }),
        el("td", { className: "wrap", text: detail, title: detail }),
      ],
    });
  });
  body.append(
    el("div", {
      className: "work-scroll short",
      children: [el("table", { className: "work-table", children: [el("thead", { children: [head] }), el("tbody", { children: rows })] })],
    }),
  );
}

/**
 * How the rows in WHONET become the platform's figure, line by line.
 *
 * Every subtraction is named, and each subtotal is the sum of the lines under
 * it, so a laboratory comparing this computer with the website can see where
 * every result is. Where the platform's count and this computer's do not
 * agree, the difference is stated, not hidden.
 */
function reconciliation(status: Status, context: ViewContext): HTMLElement | null {
  const isolates = status.workspace.isolates;
  const pending = status.pending;
  if (!isolates || !pending) return null;
  const standing = status.platformStanding;

  /** Where a line's records can be seen: a view of the WHONET database, or
   * the checks that keep them back. */
  type Target = Filter | "checks";
  type Line = { label: string; value: number; sign?: "−"; tone?: "total" | "sub"; open?: Target };
  const lines: Line[] = [{ label: "Rows in WHONET", value: isolates.rows, open: "all" }];
  if (isolates.repeatedRows > 0) {
    lines.push({ label: "Repeated rows, counted once", value: isolates.repeatedRows, sign: "−", open: "not-counted" });
  }
  lines.push({ label: "Isolates", value: isolates.isolates, tone: "total" });
  if (isolates.keptHere > 0) {
    lines.push({ label: "Kept here until fixed", value: isolates.keptHere, sign: "−", open: "checks" });
  }
  if (pending.beforeHistoryStart > 0) {
    lines.push({ label: "Before the history start date", value: pending.beforeHistoryStart, sign: "−", open: "not-counted" });
  }
  const outgoing = pending.alreadySent + pending.total;
  lines.push({ label: "For the platform", value: outgoing, tone: "total" });
  // Three parts that sum to the total: a record is up to date on the
  // platform, uploaded and since corrected, or not uploaded at all.
  lines.push({ label: "Up to date on the platform", value: pending.alreadySent, tone: "sub", open: "uploaded" });
  if (pending.amended + pending.regrouped > 0) {
    lines.push({ label: "Corrected since, waiting", value: pending.amended + pending.regrouped, tone: "sub", open: "waiting" });
  }
  lines.push({ label: "New, waiting to upload", value: pending.fresh, tone: "sub", open: "waiting" });

  const go = (target: Target) => {
    if (target === "checks") context.navigate("validation");
    else openDatabaseFiltered(context, target, { returnTo: BACK });
  };
  const rows = lines.map((line) =>
    el("div", {
      className: `ledger-row${line.tone ? ` ${line.tone}` : ""}`,
      children: [
        line.open && line.value > 0
          ? button(line.label, () => go(line.open!), "link", {
              small: true,
              title: line.open === "checks" ? "See what keeps them back" : "See these records in the WHONET database",
            })
          : el("span", { className: "ledger-label", text: line.label }),
        el("span", { className: "ledger-value", text: `${line.sign ? `${line.sign} ` : ""}${count(line.value)}` }),
      ],
    }),
  );

  const platformRows: HTMLElement[] = [];
  let difference: HTMLElement | null = null;
  if (standing) {
    const held = standing.heldNew + standing.heldCorrections;
    const platformLines: Line[] = [{ label: "In the platform's figures", value: standing.inFigures, tone: "total" }];
    if (held > 0) platformLines.push({ label: "Held for review", value: held, tone: "sub" });
    for (const line of platformLines) {
      platformRows.push(
        el("div", {
          className: `ledger-row${line.tone ? ` ${line.tone}` : ""}`,
          children: [
            el("span", { className: "ledger-label", text: line.label }),
            el("span", { className: "ledger-value", text: count(line.value) }),
          ],
        }),
      );
    }
    const uploaded = pending.alreadySent + pending.amended + pending.regrouped;
    const holds = standing.inFigures + standing.heldNew;
    if (holds !== uploaded) {
      const gap = Math.abs(holds - uploaded);
      difference = notice(
        "warn",
        holds > uploaded
          ? `The platform holds ${tally(gap, "record")} more than these WHONET files have uploaded: results uploaded earlier and since removed from WHONET, or sent from another computer.`
          : `The platform holds ${tally(gap, "record")} fewer than these WHONET files have uploaded: a batch was rejected or retracted on the platform. Ask your Regional AMR administrator.`,
      );
    }
  }

  return el("section", {
    className: "work-ledger",
    children: [
      el("h3", { className: "work-section", text: "How the numbers add up" }),
      el("div", {
        className: "ledger",
        children: [
          el("div", { className: "ledger-col", children: [el("div", { className: "ledger-head", text: "This computer" }), ...rows] }),
          el("div", {
            className: "ledger-col",
            children: [
              el("div", { className: "ledger-head", text: "AMRSS platform" }),
              ...(standing
                ? [...platformRows, el("div", { className: "ledger-note", text: `Read ${relativeTime(standing.readAt)}` })]
                : [el("div", { className: "ledger-note", text: "Not read yet. It is read when this computer is online." })]),
            ],
          }),
        ],
      }),
      difference,
    ],
  });
}

function outcomeBadge(status: string): HTMLElement {
  if (status === "failed") return badge("bad", "Not sent");
  if (status === "qc_hold") return badge("warn", "Held for review");
  if (status === "staged") return badge("warn", "Being checked");
  if (status === "quarantined") return badge("warn", "Quarantined");
  if (status === "rejected") return badge("bad", "Rejected");
  if (status === "retracted") return badge("bad", "Retracted");
  return badge("ok", status === "accepted" ? "Accepted" : status.replaceAll("_", " "));
}

/** What a reviewer did after the upload was logged, said before the message
 * the platform gave at the time. */
const LATER: Record<string, string> = {
  accepted: "Accepted on review.",
  rejected: "Rejected on review.",
  retracted: "Retracted on the platform.",
  quarantined: "Quarantined on the platform.",
};

/**
 * The way out of a refusal.
 *
 * Both reasons this screen refuses most often are dealt with on one other
 * screen, and a message that names a screen without offering to open it leaves
 * the reader hunting through a menu for it.
 */
function gateAction(
  gate: { allowed: boolean; code: string },
  context: ViewContext,
): HTMLElement | null {
  if (gate.allowed) return null;
  if (gate.code !== "blocking_findings" && gate.code !== "not_approved") return null;
  return button(
    gate.code === "blocking_findings" ? "Fix records" : "Review and approve",
    () => context.navigate("validation"),
    "primary",
  );
}
