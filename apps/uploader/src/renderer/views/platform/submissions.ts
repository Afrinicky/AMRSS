/**
 * What laboratories have sent, and what is waiting on a decision.
 *
 * A data steward's day is mostly this screen: batches that arrived, quality
 * findings that held some of them, and facility codes nobody has yet mapped
 * into the canonical dictionary. All three are queues, and a queue is only
 * useful if it says what is blocked and on whom.
 *
 * The two halves are kept apart deliberately. A batch decision is about one
 * laboratory's submission; a mapping decision is about the dictionary every
 * laboratory shares, and approving one silently changes what the aggregates
 * mean for everybody. Reviewing them in the same list would blur that.
 */

import { api, type PlatformBatch } from "../../api.js";
import type { ViewContext } from "../../app.js";
import {
  badge,
  button,
  count,
  definitionList,
  el,
  field,
  modal,
  notice,
  relativeTime,
  select,
  tally,
  textInput,
  toast,
} from "../../ui.js";
import { formatMoment, formatPeriod, useLocalDates } from "../database.js";
import { figure, noteHeld, workFrame } from "../work.js";

let batchFilter = "";

export async function renderSubmissions(host: HTMLElement, context: ViewContext): Promise<void> {
  const redraw = (): void => void renderSubmissions(host, context);
  const frame = workFrame(host, context, "submissions");
  if (!frame) return;
  frame.body.append(el("div", { className: "work-empty", text: "Reading the platform…" }));
  await useLocalDates();
  // Code mapping proposals are reviewed on the one Code mapping screen
  // (Settings), beside the dictionary they change.
  await drawBatches(frame.body, host.querySelector(".work-tabs"), redraw);
}

/* --- Batches -------------------------------------------------------------- */

const BATCH_STATES = [
  { value: "", label: "Every batch" },
  { value: "qc_hold", label: "Held for review" },
  { value: "staged", label: "Staged" },
  { value: "accepted", label: "Accepted" },
  { value: "quarantined", label: "Quarantined" },
  { value: "retracted", label: "Retracted" },
  { value: "rejected", label: "Rejected" },
];

const STATE_LABEL: Record<string, string> = {
  qc_hold: "Held for review",
  staged: "Being checked",
  accepted: "Accepted",
  quarantined: "Quarantined",
  retracted: "Retracted",
  rejected: "Rejected",
};

/** A decision named for what it does to the batch. */
const DECISION_LABEL: Record<string, string> = {
  accepted: "Accept: include in the platform's figures",
  quarantined: "Quarantine: keep it out until resolved",
  rejected: "Reject",
  retracted: "Retract: take it out of the figures",
  qc_hold: "Hold for review",
  staged: "Check it again",
};

/** A platform code as words: RECORD_AMENDED reads "Record amended". */
function words(code: string): string {
  const text = code.replaceAll("_", " ").toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

async function drawBatches(host: HTMLElement, strip: Element | null, redraw: () => void): Promise<void> {
  const result = await api.platformBatches({ status: batchFilter || null });
  host.replaceChildren();

  if (!result.ok) {
    host.append(notice("bad", result.message));
    return;
  }

  const batches = result.data ?? [];
  const held = batches.filter((batch) => batch.status === "qc_hold").length;
  if (batchFilter === "" || batchFilter === "qc_hold") noteHeld(strip, held);

  const choice = select(BATCH_STATES, batchFilter, (value) => {
    batchFilter = value;
    redraw();
  });
  choice.setAttribute("aria-label", "Show");

  host.append(
    el("div", {
      className: "db-file",
      children: [
        el("span", {
          className: `work-verdict ${held > 0 ? "warn" : "ok"}`,
          text:
            held > 0
              ? `${held} batch${held === 1 ? "" : "es"} waiting on a review decision.`
              : batchFilter === "" || batchFilter === "qc_hold"
                ? "Nothing is waiting on a decision."
                : `${count(batches.length)} ${(STATE_LABEL[batchFilter] ?? batchFilter).toLowerCase()}.`,
        }),
        el("span", { className: "db-total", text: `${count(batches.length)} shown` }),
      ],
    }),
    el("div", {
      className: "db-toolbar work-toolbar",
      children: [
        el("div", {
          className: "db-summary work-chips",
          children: [
            figure(count(held), "held for review", {
              tone: "advisory",
              active: batchFilter === "qc_hold",
              onClick: () => {
                batchFilter = batchFilter === "qc_hold" ? "" : "qc_hold";
                redraw();
              },
            }),
          ],
        }),
        el("div", { className: "db-view", children: [choice] }),
      ],
    }),
  );

  if (batches.length === 0) {
    host.append(el("div", { className: "work-empty", text: "No batches match that." }));
    return;
  }

  const head = el("tr", {
    children: [
      el("th", { text: "Facility" }),
      el("th", { text: "Received" }),
      el("th", { text: "Status" }),
      el("th", { className: "num", text: "Records" }),
      el("th", { text: "Covering" }),
      el("th", { className: "num", text: "Findings" }),
      el("th", { text: "" }),
    ],
  });
  const rows = batches.map((batch) => {
    const decide = transitionsFor(batch).length > 0;
    const tr = el("tr", {
      className: batch.status === "qc_hold" ? "sev-advisory" : "",
      children: [
        el("td", { className: "strong", text: batch.facilityCode, title: batch.facilityName }),
        el("td", { text: relativeTime(batch.uploadedAt), title: formatMoment(batch.uploadedAt) }),
        el("td", {
          children: [
            badge(
              batch.status === "accepted"
                ? "ok"
                : batch.status === "qc_hold" || batch.status === "staged" || batch.status === "quarantined"
                  ? "warn"
                  : "bad",
              STATE_LABEL[batch.status] ?? batch.status.replaceAll("_", " "),
            ),
          ],
        }),
        el("td", {
          className: "num",
          text:
            batch.status === "accepted" && batch.acceptedIsolateCount !== batch.recordCount
              ? `${count(batch.acceptedIsolateCount)} of ${count(batch.recordCount)}`
              : count(batch.recordCount),
        }),
        el("td", {
          text: formatPeriod(batch.coverageStart, batch.coverageEnd) || "—",
        }),
        el("td", { className: "num", text: batch.findingCount > 0 ? count(batch.findingCount) : "—" }),
        el("td", {
          className: "action",
          children: [
            decide
              ? button("Review", () => openBatchDecision(batch, redraw), batch.status === "qc_hold" ? "primary" : "default", {
                  small: true,
                })
              : el("span", { className: "small muted", text: "Settled" }),
          ],
        }),
      ],
    });
    if (decide) {
      tr.setAttribute("tabindex", "0");
      tr.addEventListener("click", (event) => {
        if ((event.target as HTMLElement).closest("button")) return;
        openBatchDecision(batch, redraw);
      });
    }
    return tr;
  });

  host.append(
    el("div", {
      className: "work-scroll",
      children: [el("table", { className: "work-table", children: [el("thead", { children: [head] }), el("tbody", { children: rows })] })],
    }),
  );
}

/**
 * The decisions the platform says this account may record on this batch.
 *
 * Read through a helper, and never indexed into directly, because the field is
 * absent from a platform older than the build that added it — and the screen
 * that read `batch.availableTransitions.length` straight threw while drawing
 * the row, so the queue rendered its heading, said a batch was waiting, and
 * then showed an empty page with no error anywhere.
 */
function transitionsFor(batch: PlatformBatch): string[] {
  return batch.availableTransitions ?? [];
}

function openBatchDecision(batch: PlatformBatch, redraw: () => void): void {
  const transitions = transitionsFor(batch);
  let target = transitions[0] ?? "";
  const reason = textInput("", { placeholder: "What you checked, and what you concluded" });
  const problems = el("div");

  // What the quality checks actually said, fetched when the dialogue opens.
  // Accepting a held batch is what puts its isolates into the regional
  // antibiogram, so the reasons it was held belong in front of the person
  // deciding — not in a sentence telling them to go and look somewhere else.
  const findingsHost = el("div", {
    className: "small muted",
    text: "Reading the quality findings…",
  });
  if (batch.findingCount > 0) void drawFindings(findingsHost, batch);

  const close = modal(
    `Batch from ${batch.facilityCode}`,
    el("div", {
      className: "batch-review",
      children: [
        definitionList([
          ["Facility", batch.facilityName ? `${batch.facilityName} (${batch.facilityCode})` : batch.facilityCode],
          ["Received", `${formatMoment(batch.uploadedAt)}, ${relativeTime(batch.uploadedAt)}`],
          ["Status", STATE_LABEL[batch.status] ?? words(batch.status)],
          ["Records", tally(batch.recordCount, "record")],
          ["Covering", formatPeriod(batch.coverageStart, batch.coverageEnd) || "—"],
        ]),
        batch.findingCount > 0 ? findingsHost : null,
        field(
          "Decision",
          select(
            transitions.map((value) => ({ value, label: DECISION_LABEL[value] ?? words(value) })),
            target,
            (value) => {
              target = value;
            },
          ),
        ),
        field("Reason", reason, "Recorded against the batch, with your name."),
        problems,
      ].filter(Boolean) as Node[],
    }),
    [
      button("Cancel", () => close(), "ghost"),
      button(
        "Record the decision",
        async () => {
          problems.replaceChildren();
          const result = await api.platformTransitionBatch({
            batchId: batch.id,
            target,
            reason: reason.value.trim(),
          });
          if (!result.ok) {
            problems.replaceChildren(notice("bad", result.message));
            return;
          }
          close();
          toast(result.message, "ok");
          redraw();
        },
        "primary",
      ),
    ],
  );
}

async function drawFindings(host: HTMLElement, batch: PlatformBatch): Promise<void> {
  const result = await api.platformBatch({ batchId: batch.id });
  host.className = "";
  if (!result.ok || !result.data) {
    host.replaceChildren(
      notice(
        "warn",
        `${batch.findingCount} quality finding${batch.findingCount === 1 ? "" : "s"} held this `
          + "batch, and they could not be read just now. Accepting without reading them puts "
          + `these isolates into the regional antibiogram. ${result.message}`,
      ),
    );
    return;
  }

  const findings = result.data.findings;
  host.replaceChildren(
    el("div", {
      className: "batch-findings",
      children: findings.map((finding) =>
        notice(
          finding.severity === "error" ? "bad" : "warn",
          `${words(finding.code)}: ${finding.message}`
            + (finding.affectedRecordCount > 0
              ? ` (${count(finding.affectedRecordCount)} record${finding.affectedRecordCount === 1 ? "" : "s"})`
              : ""),
        ),
      ),
    }),
  );
}
