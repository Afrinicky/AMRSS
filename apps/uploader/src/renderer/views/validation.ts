/**
 * Validation — the queue that has to be dealt with before data leaves the
 * building.
 *
 * The findings are split in two, and the split is the point. *Must fix* means
 * the record cannot be interpreted at all — no site of collection, no date, an
 * organism code nothing recognises — and those records are held back until
 * somebody deals with them. *Advisory* means the record is poorer but real: an
 * age nobody wrote down is a genuine gap in a genuine laboratory, and refusing
 * the batch over it would teach people to invent ages.
 *
 * Two things this screen owes the person reading it, learned the hard way from
 * a laboratory that could not get its first upload out:
 *
 * - **A finding has to name the specimen.** A row ordinal is not what anybody
 *   searches WHONET by, and with a file per year it is not even unique. Every
 *   finding here carries the specimen number, the patient identifier and the
 *   date, and opens the record for editing in one click.
 * - **Held-back records must not hold back the rest.** Whether outstanding
 *   findings block the whole upload is the facility's decision, made once in
 *   Settings. This screen reports that decision rather than imposing its own.
 */

import { api, type FlaggedRecord, type ValidationIssue, type ValidationReport } from "../api.js";
import type { ViewContext } from "../app.js";
import {
  badge,
  button,
  card,
  count,
  el,
  empty,
  notice,
  pageHead,
  segmented,
  stat,
  statRow,
  table,
  tally,
  textInput,
  toast,
} from "../ui.js";
import { openRowEditor } from "./row-editor.js";

interface QueueFilter {
  severity: "blocking" | "advisory" | "all";
  /** One finding type, chosen from the summary table above the queue. */
  code: string | null;
  /** Specimen number, patient identifier, organism or row number. */
  search: string;
}

const filter: QueueFilter = { severity: "blocking", code: null, search: "" };

export async function renderValidation(host: HTMLElement, context: ViewContext): Promise<void> {
  host.replaceChildren(
    pageHead(
      "Checks",
      button("Download findings", async () => {
        const result = await api.exportValidation();
        toast(result.message, result.ok ? "ok" : "warn");
      }),
      button("Check again", async () => {
        await api.reload();
        await context.refresh();
        toast("Checked against the current file.");
      }, "primary"),
    ),
  );

  const report = await api.validationReport();
  if (!report) {
    host.append(empty("No WHONET file connected yet."));
    return;
  }

  const isolates = context.status.workspace.isolates;
  host.append(
    statRow(
      stat(
        "Rows checked",
        count(report.recordsExamined),
        isolates && isolates.repeatedRows > 0
          ? `${count(isolates.isolates)} isolates · ${count(isolates.repeatedRows)} repeated`
          : undefined,
      ),
      stat(
        "Waiting to upload",
        count(context.status.pending?.total ?? null),
        context.status.pending
          ? `${count(context.status.pending.alreadySent)} up to date on the platform`
          : undefined,
      ),
      // Rows, as on Home and on the menu badge: the number a person works
      // down. One row can carry several findings, which is the detail.
      stat(
        "Must fix",
        count(report.blockedRowKeys.length),
        `${tally(report.blocking, "finding")}`,
      ),
      stat("Advisory", count(report.advisory), "uploads as recorded"),
    ),
  );

  // The record-by-record list leads with the records that cannot go; a
  // laboratory with none of those sees a plain all-clear instead.
  host.append(
    report.blocking > 0
      ? notice(
          "bad",
          `${tally(report.blockedRowKeys.length, "record")} cannot upload until fixed. Open each one below and correct it.`,
        )
      : notice("ok", "Every record can upload. Advisory findings go as recorded."),
  );

  // Sign-off only matters where this laboratory has asked for it.
  if (context.status.schedule.requireValidatedSignOff) {
    host.append(approvalCard(report, context));
  }

  const listHost = el("div");
  const queueCard = card(
    "Records to review",
    undefined,
    el("div", {
      className: "toolbar",
      children: [
        segmented(
          [
            { value: "blocking", label: `Must fix (${report.blocking})` },
            { value: "advisory", label: `Advisory (${report.advisory})` },
            { value: "all", label: "All" },
          ],
          filter.severity,
          (value) => {
            filter.severity = value as QueueFilter["severity"];
            renderList();
          },
        ),
        el("div", {
          className: "field",
          children: [
            textInput(filter.search, {
              type: "search",
              placeholder: "Search specimen, organism or row",
              onInput: (value) => {
                filter.search = value;
                renderList();
              },
            }),
          ],
        }),
      ],
    }),
    listHost,
  );

  host.append(
    card(
      "Findings by type",
      undefined,
      table(
        [
          {
            label: "Finding",
            value: (row) =>
              button(
                humanise(row.code),
                () => {
                  filter.code = filter.code === row.code ? null : row.code;
                  filter.severity = "all";
                  renderList();
                  queueCard.scrollIntoView({ behavior: "smooth", block: "start" });
                },
                "link",
                { small: true, title: "Show only these findings" },
              ),
          },
          {
            label: "Severity",
            value: (row) =>
              badge(
                row.severity === "blocking" ? "bad" : "warn",
                row.severity === "blocking" ? "Must fix" : "Advisory",
              ),
          },
          { label: "Findings", value: (row) => count(row.count), numeric: true },
          { label: "Records", value: (row) => count(row.rows), numeric: true },
        ],
        report.byCode,
        "Nothing to report — every record passed.",
      ),
    ),
  );

  host.append(queueCard);

  renderList();

  function renderList(): void {
    const flagged = new Map(report!.flagged.map((record) => [record.rowKey, record]));
    const needle = filter.search.trim().toLowerCase();

    const issues = report!.issues.filter((issue) => {
      if (filter.severity !== "all" && issue.severity !== filter.severity) return false;
      if (filter.code && issue.code !== filter.code) return false;
      if (!needle) return true;
      return matches(issue, flagged.get(issue.rowKey), needle);
    });

    const chips = el("div", { className: "toolbar" });
    if (filter.code) {
      chips.append(
        el("span", { className: "small muted", text: `Showing ${humanise(filter.code)} only.` }),
        button(
          "Show every finding",
          () => {
            filter.code = null;
            renderList();
          },
          "link",
          { small: true },
        ),
      );
    }

    listHost.replaceChildren(
      chips,
      table<ValidationIssue>(
        [
          {
            label: "Record",
            value: (issue) => recordCell(issue, flagged.get(issue.rowKey), context),
          },
          {
            label: "Finding",
            value: (issue) =>
              el("span", {
                children: [
                  badge(issue.severity === "blocking" ? "bad" : "warn", humanise(issue.code)),
                ],
              }),
          },
          { label: "What is wrong", value: (issue) => issue.message },
          { label: "Current value", value: (issue) => issue.currentValue },
          {
            label: "Fix",
            value: (issue) => {
              if (issue.suggestion && issue.field) {
                return button(
                  `Use ${issue.suggestion.value}`,
                  async () => {
                    await api.correct({
                      rowKey: issue.rowKey,
                      field: issue.field!,
                      value: issue.suggestion!.value,
                    });
                    toast(`Row ${issue.rowIndex} corrected. The WHONET file is unchanged.`);
                    await context.refresh();
                  },
                  "primary",
                  { small: true, title: issue.suggestion.rationale },
                );
              }
              return button(
                "Open record",
                () => openRowEditor(issue.rowKey, context),
                "default",
                { small: true, title: "Open this record and correct it" },
              );
            },
          },
        ],
        issues.slice(0, 400),
        emptyMessage(),
      ),
    );

    if (issues.length > 400) {
      listHost.append(
        el("p", {
          className: "small muted",
          text: `Showing the first 400 of ${count(issues.length)} findings. Search above to narrow this, or download the workbook for the full list.`,
        }),
      );
    }
  }

  function emptyMessage(): string {
    if (filter.search.trim()) return "No finding matches that search.";
    if (filter.code) return "No findings of that type.";
    if (filter.severity === "blocking") return "Nothing is blocking this upload.";
    return "No findings of this kind.";
  }
}

/**
 * The cell that makes a finding findable.
 *
 * The row ordinal is here because the grid uses it, but it leads with the
 * specimen number: that is what is written on the request form and on the
 * plate, and it is what somebody will search WHONET by. With more than one
 * year file open the ordinal alone identifies nothing.
 */
function recordCell(
  issue: ValidationIssue,
  record: FlaggedRecord | undefined,
  context: ViewContext,
): HTMLElement {
  const detail = [
    record?.specimenNumber ? `Specimen ${record.specimenNumber}` : null,
    record?.patientIdentifier ? `Patient ${record.patientIdentifier}` : null,
    record?.specimenDate ?? null,
    record?.organismCode ?? null,
  ].filter(Boolean);

  return el("div", {
    children: [
      button(
        `Row ${issue.rowIndex}`,
        () => openRowEditor(issue.rowKey, context),
        "link",
        { small: true, title: "Open this record and correct it" },
      ),
      detail.length > 0
        ? el("div", { className: "small muted", text: detail.join(" · ") })
        : el("div", {
            className: "small muted",
            text: "nothing recorded that identifies this row",
          }),
    ],
  });
}

function matches(
  issue: ValidationIssue,
  record: FlaggedRecord | undefined,
  needle: string,
): boolean {
  const haystack = [
    String(issue.rowIndex),
    issue.currentValue ?? "",
    record?.specimenNumber ?? "",
    record?.patientIdentifier ?? "",
    record?.specimenDate ?? "",
    record?.organismCode ?? "",
    record?.specimenTypeCode ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

/**
 * Approval.
 *
 * Whether outstanding findings stop the whole upload is the facility's
 * decision, taken once in Settings, and this card reports that decision rather
 * than taking one of its own. It used to refuse approval whenever any finding
 * remained, whatever the facility had chosen — which deadlocked a laboratory
 * that had turned the requirement off: the send button then asked for an
 * approval this card would not give, and 509 clean records sat on a bench
 * machine for want of a button that would enable.
 */
function approvalCard(report: ValidationReport, context: ViewContext): HTMLElement {
  const status = context.status;
  const enforced = status.schedule.requireValidation;
  const heldBack = report.blockedRowKeys.length;
  const body = el("div");

  if (report.blocking > 0 && enforced) {
    body.append(
      notice(
        "bad",
        `${tally(report.blocking, "finding")} must be fixed before the data can be approved, because this facility has asked never to send while any record has a must-fix finding. ${tally(
          heldBack,
          "record",
        )} ${heldBack === 1 ? "is" : "are"} held back and ${count(
          status.pending?.total ?? null,
        )} would be sent. To send those now and fix the rest later, turn off "Never send while any record has a must-fix finding" under Settings → Uploads.`,
      ),
    );
  } else if (report.blocking > 0) {
    body.append(
      notice(
        "warn",
        `${tally(report.blocking, "finding")} still outstanding. ${tally(
          heldBack,
          "record",
        )} ${heldBack === 1 ? "stays" : "stay"} at the laboratory until fixed; approving sends the ${count(
          status.pending?.total ?? null,
        )} waiting now, and the held-back records upload on a later run once they are corrected.`,
      ),
    );
  } else if (status.approvalCurrent && status.approval) {
    body.append(
      notice(
        "ok",
        `Approved by ${status.approval.approvedBy ?? "a user of this computer"} on ${new Date(
          status.approval.approvedAt,
        ).toLocaleString()}, covering ${tally(status.approval.recordCount, "record")}. This approval lapses automatically as soon as WHONET writes another result.`,
      ),
    );
  } else {
    body.append(
      notice(
        "warn",
        status.approval
          ? "The data has changed since it was last approved. Review it and approve again."
          : "Nothing is blocking the upload. Approve the data to release it for sending.",
      ),
    );
  }

  body.append(
    button(
      report.blocking > 0 && !enforced
        ? `Approve ${count(status.pending?.total ?? null)} records for upload`
        : "Approve this data for upload",
      async () => {
        const result = await api.approve();
        toast(result.message, result.ok ? "ok" : "warn");
        await context.refresh();
      },
      "primary",
      // Exactly the condition the main process applies, so the button cannot
      // promise what the handler will refuse, or refuse what it would allow.
      { disabled: (enforced && report.blocking > 0) || status.approvalCurrent },
    ),
  );

  return card("Approval", undefined, body);
}

function humanise(code: string): string {
  return code.replaceAll("_", " ").replace(/^./, (character) => character.toUpperCase());
}
