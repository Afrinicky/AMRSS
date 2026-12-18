/**
 * Correcting one record.
 *
 * The gap the validation queue found is fixed here, next to the row it belongs
 * to, by the person who has the request form in front of them. Two properties
 * matter and are stated on the panel itself:
 *
 * - **The WHONET file is not modified.** WHONET owns it, may be writing to it at
 *   this moment, and a surveillance client editing a laboratory's primary record
 *   is not a thing this software will do. The correction is stored beside the
 *   file and applied on every read.
 * - **The original is kept.** Every correction shows what the file said, so the
 *   change is reviewable and can be undone.
 */

import { api, type RecordDetail, type RecordReading } from "../api.js";
import type { ViewContext } from "../app.js";
import {
  badge,
  button,
  el,
  linkLabel,
  modal,
  notice,
  select,
  tally,
  textInput,
  toast,
} from "../ui.js";

const FIELD_LABELS: Record<string, string> = {
  specimenDate: "Specimen date",
  specimenTypeCode: "Specimen type",
  organismCode: "Organism",
  sex: "Sex",
  ageYears: "Age (years)",
  careSettingRaw: "Ward type / care setting",
  patientIdentifier: "Identification number",
  specimenNumber: "Specimen number",
};

export async function openRowEditor(rowKey: string, context: ViewContext): Promise<void> {
  const detail = await api.record(rowKey);
  if (!detail) {
    toast("That row is no longer in the file.", "warn");
    return;
  }

  const body = el("div");
  const record = detail.record;

  // What someone needs to find this row again in WHONET: the file it is in,
  // the specimen number written on the plate, and the patient identifier —
  // never the ordinal alone, which is not what anybody searches by.
  const trail = [
    record.sourceLabel ? `File ${record.sourceLabel}` : null,
    `Row ${record.rowIndex}`,
    record.values.specimenNumber ? `Specimen ${record.values.specimenNumber}` : null,
    record.values.patientIdentifier ? `Patient ${record.values.patientIdentifier}` : null,
    record.values.specimenDate || null,
    record.organismName ?? record.organismCode ?? "no organism",
    record.specimenName ?? record.specimenTypeCode ?? "no specimen type",
  ].filter(Boolean);

  body.append(el("p", { className: "small muted", text: trail.join(" · ") }));

  if (detail.issues.length > 0) {
    for (const issue of detail.issues) {
      body.append(notice(issue.severity === "blocking" ? "bad" : "warn", issue.message));
    }
  } else {
    body.append(notice("ok", "This record has no outstanding findings."));
  }

  const edits = new Map<string, string | null>();

  for (const field of Object.keys(FIELD_LABELS)) {
    const current = (record.values[field] ?? "") as string;
    const correction = detail.corrections[field];
    const suggestion = detail.issues.find(
      (issue) => issue.field === field && issue.suggestion,
    )?.suggestion;

    let input: HTMLElement;
    if (field === "sex") {
      input = select(
        [
          { value: "", label: "not recorded" },
          { value: "f", label: "female" },
          { value: "m", label: "male" },
        ],
        current,
        (value) => edits.set(field, value || null),
      );
    } else if (field === "careSettingRaw") {
      input = select(
        [
          { value: "", label: "not recorded" },
          { value: "in", label: "inpatient" },
          { value: "out", label: "outpatient" },
        ],
        current,
        (value) => edits.set(field, value || null),
      );
    } else if (field === "specimenTypeCode") {
      input = select(
        [
          { value: "", label: "not recorded" },
          // A code the dictionary does not hold is still what was typed, and
          // the person fixing it needs to see it rather than a blank.
          ...(current && !detail.specimenOptions.some((option) => option.code === current)
            ? [{ value: current, label: `${current} (not in the dictionary)` }]
            : []),
          ...detail.specimenOptions.map((option) => ({
            value: option.code,
            label: `${option.name} (${option.code})`,
          })),
        ],
        current,
        (value) => edits.set(field, value || null),
      );
    } else if (field === "organismCode") {
      input = select(
        [
          { value: "", label: "not recorded" },
          // A code the dictionary does not hold is still what was typed, and
          // the person fixing it needs to see it rather than a blank.
          ...(current && !detail.organismOptions.some((option) => option.code === current)
            ? [{ value: current, label: `${current} (not in the dictionary)` }]
            : []),
          ...detail.organismOptions.map((option) => ({
            value: option.code,
            label: `${option.name} (${option.code})`,
          })),
        ],
        current,
        (value) => edits.set(field, value || null),
      );
    } else {
      input = textInput(current, {
        type: field === "specimenDate" ? "date" : field === "ageYears" ? "number" : "text",
        onInput: (value) => edits.set(field, value.trim() === "" ? null : value.trim()),
      });
    }

    const help: string[] = [];
    if (correction) {
      help.push(
        `Corrected here on ${new Date(correction.at).toLocaleDateString()}${
          correction.by ? ` by ${correction.by}` : ""
        }. The file says "${correction.originalValue ?? "(blank)"}".`,
      );
    }
    if (suggestion) help.push(`Suggested: ${suggestion.value} — ${suggestion.rationale}.`);

    // The field a finding names is marked, so a record with eight fields and
    // one gap does not have to be read through to find the gap.
    const flagged = detail.issues.some((issue) => issue.field === field);
    const label = el("label", { text: FIELD_LABELS[field]! }) as HTMLLabelElement;
    linkLabel(label, input);
    const wrapper = el("div", {
      className: flagged ? "field flagged" : "field",
      children: [
        label,
        input,
        help.length > 0 ? el("div", { className: "help", text: help.join(" ") }) : null,
      ],
    });

    if (suggestion) {
      wrapper.append(
        button(
          `Use ${suggestion.value}`,
          async () => {
            await api.correct({ rowKey, field, value: suggestion.value });
            toast("Correction saved. The WHONET file is unchanged.");
            close();
            await context.refresh();
          },
          "ghost",
          { small: true },
        ),
      );
    }
    if (correction) {
      wrapper.append(
        button(
          "Undo correction",
          async () => {
            await api.clearCorrection({ rowKey, field });
            toast("Correction removed.");
            close();
            await context.refresh();
          },
          "ghost",
          { small: true },
        ),
      );
    }

    body.append(wrapper);
  }

  const readingEdits = new Map<string, string | null>();
  body.append(resultsSection(detail, readingEdits, rowKey, context, () => close()));

  if (record.custom.length > 0) body.append(customSection(record.custom));

  body.append(
    el("p", {
      className: "small muted",
      text: "Corrections stay on this computer. Your WHONET file is never changed.",
    }),
  );

  const close = modal(`Record ${record.rowIndex}`, body, [
    button(
      detail.excluded ? "Put back in the upload" : "Hold out of the upload",
      async () => {
        if (detail.excluded) await api.restoreRow({ rowKey });
        else {
          await api.excludeRow({
            rowKey,
            reason: "Excluded by the facility from the uploader",
          });
        }
        close();
        await context.refresh();
        toast(detail.excluded ? "Row restored." : "Row held out of the upload.");
      },
      "danger",
    ),
    button("Close", () => close()),
    button(
      "Save corrections",
      async () => {
        // Fields and results are saved by the same button. Two save buttons on
        // one panel is how an edit gets silently thrown away.
        if (edits.size === 0 && readingEdits.size === 0) {
          close();
          return;
        }
        for (const [field, value] of edits) {
          await api.correct({ rowKey, field, value });
        }
        for (const [column, value] of readingEdits) {
          await api.correctReading({ rowKey, column, value });
        }
        close();
        await context.refresh();
        toast(
          `${tally(edits.size + readingEdits.size, "correction")} saved. The WHONET file is unchanged.`,
        );
      },
      "primary",
    ),
  ]);
}

/**
 * The susceptibility results, editable one cell at a time.
 *
 * A zone of 350 mm is a transposed digit in one cell, and until this existed
 * the only remedy the uploader offered was holding the whole isolate back —
 * throwing away every other agent tested on the plate to deal with one. So the
 * cell is editable here, and a result nobody can stand behind can be withdrawn
 * instead of corrected, which is the honest answer when the plate is gone.
 *
 * Whatever is typed goes back through the reader the file itself goes through,
 * so "18" means a zone exactly as "18" in WHONET would, and "R" means a
 * category the laboratory recorded. Nothing about what a cell means is decided
 * in two places.
 */
function resultsSection(
  detail: RecordDetail,
  edits: Map<string, string | null>,
  rowKey: string,
  context: ViewContext,
  close: () => void,
): HTMLElement {
  const readings = detail.record.readings;
  const flaggedColumns = new Set(
    detail.issues
      .map((issue) => issue.readingColumn)
      .filter((column): column is string => Boolean(column)),
  );

  const section = el("div", {
    children: [
      el("h4", { text: "Susceptibility results" }),
      el("p", {
        className: "small muted",
        text:
          readings.length === 0
            ? "No antimicrobial was tested on this isolate."
            : "Type a zone in millimetres, an MIC, or a category (S, I, R), then save below. Clear a box to withdraw a result the laboratory cannot stand behind — the isolate still uploads, without that agent.",
      }),
    ],
  });

  if (readings.length === 0) return section;

  // Flagged results first. A plate with thirty agents and one bad cell should
  // not need scrolling to find the cell.
  const ordered = [...readings].sort((a, b) => {
    const left = flaggedColumns.has(a.column) ? 0 : 1;
    const right = flaggedColumns.has(b.column) ? 0 : 1;
    return left === right ? a.name.localeCompare(b.name) : left - right;
  });

  for (const reading of ordered) {
    section.append(
      readingField(reading, flaggedColumns.has(reading.column), edits, rowKey, context, close),
    );
  }

  return section;
}

function readingField(
  reading: RecordReading,
  flagged: boolean,
  edits: Map<string, string | null>,
  rowKey: string,
  context: ViewContext,
  close: () => void,
): HTMLElement {
  const input = textInput(reading.raw, {
    placeholder: "cleared — not tested",
    onInput: (value) => edits.set(reading.column, value.trim() === "" ? null : value.trim()),
  });

  const label = el("label", {
    children: [
      el("span", { text: `${reading.name} · ${reading.column}` }),
      flagged ? badge("bad", "finding") : null,
      reading.corrected ? badge("", "corrected") : null,
    ].filter(Boolean) as Node[],
  });

  return el("div", {
    className: flagged ? "field flagged" : "field",
    children: [
      label,
      input,
      reading.corrected
        ? el("div", {
            className: "help",
            text: `Corrected here. The file says "${reading.originalValue ?? "(blank)"}".`,
          })
        : null,
      reading.corrected
        ? button(
            "Undo this correction",
            async () => {
              const result = await api.clearReadingCorrection({
                rowKey,
                column: reading.column,
              });
              toast(result.message, result.ok ? "ok" : "warn");
              close();
              await context.refresh();
            },
            "link",
            { small: true },
          )
        : null,
    ],
  });
}

/**
 * The programme-defined headers, as this row holds them.
 *
 * Read-only: these are the facility's own columns, shown so the laboratory can
 * see what was read and which of it is transmitted. A correction belongs in
 * WHONET, where the field is configured.
 */
function customSection(
  rows: Array<{ key: string; label: string; value: string; transmitted: boolean }>,
): HTMLElement {
  const body = el("tbody", {
    children: rows.map((row) =>
      el("tr", {
        children: [
          el("td", { text: row.label }),
          el("td", { text: row.value || "—" }),
          el("td", {
            children: [row.transmitted ? badge("ok", "Transmitted") : badge("", "Local")],
          }),
        ],
      }),
    ),
  });

  return el("div", {
    children: [
      el("h4", { text: "Additional headers" }),
      el("div", { className: "table-wrap", children: [el("table", { children: [body] })] }),
    ],
  });
}
