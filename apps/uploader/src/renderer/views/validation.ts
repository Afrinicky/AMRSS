/**
 * Checks — what is wrong with which record, and the way to it.
 *
 * The findings are split in two, and the split is the point. *Must fix* means
 * the record cannot be interpreted at all — no site of collection, no date, an
 * organism code nothing recognises — and those records stay on this computer
 * until somebody deals with them. *Advisory* means the record is poorer but
 * real: an age nobody wrote down is a genuine gap in a genuine laboratory, and
 * refusing the batch over it would teach people to invent ages.
 *
 * Nothing is corrected on this screen. A finding names its file and record —
 * the record number is the one WHONET's View database shows — and opens that
 * record in the WHONET database at the field it is about, with any suggested
 * value filled in. Saving there writes the correction into the WHONET file and
 * comes back here, where the screen says whether the record is now clear.
 *
 * Whether outstanding findings hold back the whole upload is the facility's
 * decision, made once in Settings. This screen reports it.
 */

import { api, type FlaggedRecord, type ValidationIssue, type ValidationReport } from "../api.js";
import type { ViewContext } from "../app.js";
import { button, count, el, notice, select, tally, textInput, toast } from "../ui.js";
import { formatDate, openDatabaseAt, useLocalDates } from "./database.js";
import { figure, fileName, fileOfKey, workFrame } from "./work.js";

interface QueueFilter {
  severity: "blocking" | "advisory" | "all";
  code: string;
  file: string;
  search: string;
}

const filter: QueueFilter = { severity: "blocking", code: "", file: "", search: "" };

/** The finding last opened in the database, to say on return what came of it. */
let opened: { key: string; code: string; rowIndex: number; file: string | null } | null = null;
let scrollTop = 0;

const SHOWN = 500;

export async function renderValidation(host: HTMLElement, context: ViewContext): Promise<void> {
  const frame = workFrame(host, context, "validation", [
    button("Download findings", async () => {
      const result = await api.exportValidation();
      toast(result.message, result.ok ? "ok" : "warn");
    }),
    button("Check again", async () => {
      await api.reload();
      await context.refresh();
      toast("Checked against the current WHONET files.");
    }),
  ]);
  if (!frame) return;
  const { body } = frame;

  const [report] = await Promise.all([api.validationReport(), useLocalDates()]);
  if (!report) {
    body.append(notice("warn", context.status.workspace.problem ?? "No WHONET file is set up yet. Choose one in Settings."));
    return;
  }

  const status = context.status;
  const files = status.workspace.sources.filter((source) => source.problem === null);
  const several = files.length > 1;
  const flagged = new Map(report.flagged.map((record) => [record.rowKey, record]));
  const fixCount = report.blockedRowKeys.length;

  // --- Where things stand, in one line ---------------------------------------
  const isolates = status.workspace.isolates;
  body.append(
    el("div", {
      className: "db-file",
      children: [
        el("span", {
          className: `work-verdict ${fixCount > 0 ? "bad" : "ok"}`,
          text:
            fixCount > 0
              ? `${tally(fixCount, "record")} cannot upload until fixed in WHONET.`
              : "Every record can upload. Advisory findings go as recorded.",
        }),
        el("span", {
          className: "db-total",
          text: [
            `${count(report.recordsExamined)} rows checked${several ? ` in ${files.length} files` : ""}`,
            isolates && isolates.repeatedRows > 0 ? `${count(isolates.isolates)} isolates` : null,
          ]
            .filter(Boolean)
            .join(", "),
        }),
      ],
    }),
  );

  // --- What came of the record just opened --------------------------------
  if (opened) {
    const was = opened;
    opened = null;
    const still = report.issues.find((issue) => issue.rowKey === was.key && issue.code === was.code);
    const where = `Record ${count(was.rowIndex)}${several && was.file ? ` of ${fileName(was.file)}` : ""}`;
    body.append(
      still
        ? el("div", {
            className: "notice warn db-banner-action",
            children: [
              el("span", { text: `${where} still has this finding: ${still.message}` }),
              button("Open it again", () => openIssue(still, context), "default", { small: true }),
            ],
          })
        : notice("ok", `${where} is fixed.`),
    );
  }

  if (status.schedule.requireValidatedSignOff) body.append(approval(report, context));

  // --- Filters ------------------------------------------------------------
  const list = el("div", { className: "work-list" });
  const chips = el("div", { className: "db-summary work-chips" });
  const drawChips = () => {
    chips.replaceChildren(
      figure(count(report.blocking), "must fix", {
        tone: "fix",
        active: filter.severity === "blocking",
        onClick: () => setSeverity("blocking"),
        title: "Findings that keep a record on this computer",
      }),
      figure(count(report.advisory), "advisory", {
        tone: "advisory",
        active: filter.severity === "advisory",
        onClick: () => setSeverity("advisory"),
        title: "Findings that upload as recorded",
      }),
      figure(count(report.issues.length), "in all", {
        active: filter.severity === "all",
        onClick: () => setSeverity("all"),
      }),
    );
  };
  const setSeverity = (severity: QueueFilter["severity"]) => {
    filter.severity = severity;
    filter.code = "";
    codeChoice.replaceWith((codeChoice = codeSelect()));
    drawChips();
    drawList();
  };

  const codeSelect = (): HTMLSelectElement => {
    const codes = report.byCode.filter((row) => filter.severity === "all" || row.severity === filter.severity);
    if (filter.code && !codes.some((row) => row.code === filter.code)) filter.code = "";
    const node = select(
      [
        { value: "", label: "Every finding" },
        ...codes.map((row) => ({ value: row.code, label: `${humanise(row.code)} (${count(row.count)})` })),
      ],
      filter.code,
      (value) => {
        filter.code = value;
        drawList();
      },
    );
    node.setAttribute("aria-label", "Finding");
    return node;
  };
  let codeChoice = codeSelect();

  const fileChoice = several
    ? select(
        [{ value: "", label: "Every file" }, ...files.map((file) => ({ value: file.label, label: fileName(file.label) }))],
        filter.file,
        (value) => {
          filter.file = value;
          drawList();
        },
      )
    : null;
  fileChoice?.setAttribute("aria-label", "File");

  const search = textInput(filter.search, {
    type: "search",
    placeholder: "Find a specimen, patient or organism",
    onInput: (value) => {
      filter.search = value;
      drawList();
    },
  });
  search.classList.add("work-search");
  search.setAttribute("aria-label", "Find a record");

  drawChips();
  body.append(
    el("div", {
      className: "db-toolbar work-toolbar",
      children: [chips, el("div", { className: "db-view", children: [search, codeChoice, fileChoice] })],
    }),
    list,
  );

  // --- The list ------------------------------------------------------------
  function drawList(): void {
    const needle = filter.search.trim().toLowerCase();
    const issues = report!.issues.filter((issue) => {
      if (filter.severity !== "all" && issue.severity !== filter.severity) return false;
      if (filter.code && issue.code !== filter.code) return false;
      if (filter.file && fileOfKey(status, issue.rowKey) !== filter.file) return false;
      return !needle || matches(issue, flagged.get(issue.rowKey), needle);
    });

    if (issues.length === 0) {
      list.replaceChildren(el("div", { className: "work-empty", text: emptyMessage() }));
      return;
    }

    const head = el("tr", {
      children: [
        several ? el("th", { text: "File" }) : null,
        el("th", { className: "num", text: "Record", title: "The record number WHONET's View database shows" }),
        el("th", { text: "Specimen number" }),
        el("th", { text: "Identification number" }),
        el("th", { text: "Specimen date" }),
        el("th", { text: "Organism" }),
        el("th", { text: "Finding" }),
        el("th", { text: "" }),
      ],
    });
    const rows = issues.slice(0, SHOWN).map((issue) => {
      const record = flagged.get(issue.rowKey);
      const file = fileOfKey(status, issue.rowKey);
      const action = button(
        issue.suggestion
          ? `Use ${/^\d{4}-\d{2}-\d{2}$/.test(issue.suggestion.value) ? formatDate(issue.suggestion.value) : issue.suggestion.value}`
          : "Fix in WHONET",
        () => openIssue(issue, context),
        issue.suggestion ? "primary" : "default",
        {
          small: true,
          title: issue.suggestion
            ? `Suggested: ${issue.suggestion.rationale}. Opens the record with this filled in, for you to save.`
            : "Open this record in the WHONET database at this field",
        },
      );
      const tr = el("tr", {
        className: `sev-${issue.severity}`,
        attrs: { tabindex: "0", title: "Open this record in the WHONET database" },
        children: [
          several ? el("td", { className: "muted", text: fileName(file) }) : null,
          el("td", { className: "num strong", text: count(issue.rowIndex) }),
          el("td", { text: record?.specimenNumber ?? "" }),
          el("td", { text: record?.patientIdentifier ?? "" }),
          el("td", { text: formatDate(record?.specimenDate ?? null) }),
          el("td", { text: record?.organismCode ?? "" }),
          el("td", {
            className: "finding",
            title: issue.currentValue ? `WHONET holds: ${issue.currentValue}` : "",
            children: [
              el("div", {
                className: "finding-title",
                children: [el("span", { className: "db-dot" }), document.createTextNode(humanise(issue.code))],
              }),
              el("div", { className: "finding-detail", text: issue.message }),
            ],
          }),
          el("td", { className: "action", children: [action] }),
        ],
      });
      tr.addEventListener("click", (event) => {
        if ((event.target as HTMLElement).closest("button")) return;
        openIssue(issue, context);
      });
      tr.addEventListener("keydown", (event) => {
        if (event.key === "Enter") openIssue(issue, context);
      });
      return tr;
    });

    const scroller = el("div", {
      className: "work-scroll",
      children: [
        el("table", { className: "work-table", children: [el("thead", { children: [head] }), el("tbody", { children: rows })] }),
      ],
    });
    scroller.addEventListener("scroll", () => {
      scrollTop = scroller.scrollTop;
    });
    list.replaceChildren(scroller);
    if (issues.length > SHOWN) {
      list.append(
        el("p", {
          className: "small muted work-more",
          text: `Showing the first ${count(SHOWN)} of ${count(issues.length)}. Narrow the list above, or download the findings for all of them.`,
        }),
      );
    }
    requestAnimationFrame(() => {
      scroller.scrollTop = scrollTop;
    });
  }

  function emptyMessage(): string {
    if (filter.search.trim()) return "No finding matches that search.";
    if (filter.code || filter.file) return "No findings of that kind here.";
    if (filter.severity === "blocking") return "Nothing is keeping a record back.";
    return "No findings.";
  }

  drawList();
}

/** A finding, at its record and field in the WHONET database, and back here
 * afterwards. */
function openIssue(issue: ValidationIssue, context: ViewContext): void {
  opened = {
    key: issue.rowKey,
    code: issue.code,
    rowIndex: issue.rowIndex,
    file: fileOfKey(context.status, issue.rowKey),
  };
  openDatabaseAt(context, issue.rowKey, {
    column: issue.readingColumn,
    code: issue.code,
    suggestion: issue.suggestion,
    returnTo: { route: "validation", label: "Checks" },
  });
}

function matches(issue: ValidationIssue, record: FlaggedRecord | undefined, needle: string): boolean {
  return [
    String(issue.rowIndex),
    issue.currentValue ?? "",
    issue.message,
    record?.specimenNumber ?? "",
    record?.patientIdentifier ?? "",
    record?.specimenDate ?? "",
    formatDate(record?.specimenDate ?? null),
    record?.organismCode ?? "",
    record?.specimenTypeCode ?? "",
  ]
    .join(" ")
    .toLowerCase()
    .includes(needle);
}

/**
 * Approval, where this laboratory asked to approve before anything is sent.
 *
 * Whether outstanding findings stop the whole upload is the facility's
 * decision, taken once in Settings, and this reports that decision rather
 * than taking one of its own. It used to refuse approval whenever any finding
 * remained, whatever the facility had chosen — which deadlocked a laboratory
 * that had turned the requirement off: the send button then asked for an
 * approval this would not give, and 509 clean records sat on a bench machine
 * for want of a button that would enable.
 */
function approval(report: ValidationReport, context: ViewContext): HTMLElement {
  const status = context.status;
  const enforced = status.schedule.requireValidation;
  const heldBack = report.blockedRowKeys.length;
  const waiting = count(status.pending?.total ?? null);
  let tone: "ok" | "warn" | "bad" = "warn";
  let text: string;

  if (report.blocking > 0 && enforced) {
    tone = "bad";
    text = `Approval waits until every must-fix finding is fixed: this facility never sends while one is outstanding. To send the ${waiting} that are ready now, turn off "Never send while any record has a must-fix finding" in Settings, Uploads.`;
  } else if (report.blocking > 0) {
    text = `${tally(heldBack, "record")} ${heldBack === 1 ? "stays" : "stay"} here until fixed. Approving sends the ${waiting} that are ready; the rest go on a later upload once fixed.`;
  } else if (status.approvalCurrent && status.approval) {
    tone = "ok";
    text = `Approved by ${status.approval.approvedBy ?? "a user of this computer"} on ${new Date(
      status.approval.approvedAt,
    ).toLocaleString()}, covering ${tally(status.approval.recordCount, "record")}. The approval lapses when WHONET writes another result.`;
  } else {
    text = status.approval
      ? "The data has changed since it was approved. Review it and approve again."
      : "Nothing is keeping the upload back. Approve the data to release it.";
  }

  return el("div", {
    className: `notice ${tone} db-banner-action`,
    children: [
      el("span", { text }),
      button(
        report.blocking > 0 && !enforced ? `Approve ${waiting} for upload` : "Approve for upload",
        async () => {
          const result = await api.approve();
          toast(result.message, result.ok ? "ok" : "warn");
          await context.refresh();
        },
        "primary",
        // Exactly the condition the main process applies, so the button cannot
        // promise what the handler will refuse, or refuse what it would allow.
        { small: true, disabled: (enforced && report.blocking > 0) || status.approvalCurrent },
      ),
    ],
  });
}

function humanise(code: string): string {
  return code.replaceAll("_", " ").replace(/^./, (character) => character.toUpperCase());
}
