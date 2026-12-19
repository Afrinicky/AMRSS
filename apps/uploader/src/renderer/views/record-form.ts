/**
 * Edit isolate — one WHONET record, every field, saved into the WHONET file.
 *
 * WHONET's own Edit isolate opens the record in its data-entry form. This is
 * the same thing for a person working in AMRSS: the record's fields grouped as
 * a request form groups them, what the checks found next to the field it is
 * about, and Save writing the change into the file. Only fields that changed
 * are written, and each only if WHONET has not changed it in the meantime.
 */

import { api, type CellEdit, type DatabaseFile, type DatabaseRow } from "../api.js";
import type { ViewContext } from "../app.js";
import { button, el, modal, toast } from "../ui.js";
import {
  STATE_TEXT,
  confirmDelete,
  dateHint,
  describeRow,
  parseDate,
  shown,
  type ReturnTo,
  type Suggestion,
} from "./database.js";

/** A value the checks propose, for the field it belongs in. */
export interface FieldSuggestion extends Suggestion {
  column: string;
}

interface FormOptions {
  file: DatabaseFile;
  row: DatabaseRow;
  /** The field a finding is about: focused and marked when the form opens. */
  focusColumn: string | null;
  /** Filled in, not saved: the person saves it, or changes it first. */
  suggestion?: FieldSuggestion | null;
  /** The records Previous and Next walk through: the grid's current view. */
  rows: DatabaseRow[];
  returnTo: ReturnTo | null;
  context: ViewContext;
  onNavigate: (row: DatabaseRow) => void;
  /** After a save or delete. `goBack` when the person chose to return. */
  onSaved: (goBack: boolean) => void;
}

/** Which part of the form a WHONET field belongs in. */
const SECTIONS: Array<{ title: string; fields: RegExp }> = [
  { title: "Patient", fields: /^(PATIENT_ID|LAST_NAME|FIRST_NAME|SEX|DATE_BIRTH|AGE|AGE_GRP|AGE_TYPE|ORIGIN|PAT_TYPE)$/ },
  {
    title: "Location",
    fields: /^(LABORATORY|INSTITUT\w*|LOCATION|LOC_TYPE|DEPARTMENT|WARD\w*|COUNTRY\w*|REGION|DISTRICT|DATE_ADMIS|NOSOCOMIAL|DIAGNOSIS)$/,
  },
  { title: "Specimen", fields: /^(SPEC_NUM|SPEC_DATE|SPEC_TYPE|SPEC_CODE|SPEC_REAS|DATE_DATA)$/ },
  {
    title: "Isolate",
    fields: /^(ORGANISM|ORG_TYPE|SEROTYPE|BETA_LACT|ESBL|CARBAPENEM|MRSA_SCRN|INDUC_CLI|COMMENT)$/,
  },
];

export function openRecordForm(options: FormOptions): void {
  const { file, row } = options;
  const inputs = new Map<number, HTMLInputElement>();
  const errors = new Map<number, HTMLElement>();
  const writable = file.writable;

  const sectionOf = (i: number): string => {
    const column = file.columns[i]!;
    if (column.kind === "result") return "Antimicrobials";
    const name = column.name.toUpperCase();
    return SECTIONS.find((section) => section.fields.test(name))?.title ?? "Other fields";
  };
  const order = [...SECTIONS.map((section) => section.title), "Antimicrobials", "Other fields"];

  const findingFor = (name: string) => row.findings.find((finding) => finding.column === name) ?? null;

  const field = (i: number): HTMLElement => {
    const column = file.columns[i]!;
    const value = row.values[i] ?? null;
    const input = el("input", { className: column.kind === "result" ? "result-input" : "" });
    input.value = shown(column, value);
    input.disabled = !writable;
    if (column.kind === "date") input.placeholder = dateHint();
    input.setAttribute("aria-label", column.label);
    inputs.set(i, input);

    const finding = findingFor(column.name);
    const error = el("span", { className: "form-error" });
    errors.set(i, error);
    const pending = column.name in row.pending ? row.pending[column.name] ?? null : undefined;

    const wrapper = el("label", {
      className: `record-field${finding ? (finding.severity === "blocking" ? " flag-bad" : " flag-warn") : ""}${
        column.kind === "result" ? " result" : ""
      }`,
      children: [
        el("span", {
          className: "record-label",
          text: column.label,
          title: column.label === column.name ? "" : column.name,
        }),
        input,
        column.kind === "result" && row.sir[column.name]
          ? el("span", { className: `sir sir-${row.sir[column.name]}`, text: row.sir[column.name]! })
          : null,
        finding ? el("span", { className: "record-finding", text: finding.message }) : null,
        pending !== undefined
          ? el("span", {
              className: "record-finding",
              text: `Corrected in AMRSS to "${shown(column, pending) || "empty"}". Save this field to put it into WHONET.`,
            })
          : null,
        error,
      ],
    });
    if (pending !== undefined && writable) {
      input.value = shown(column, pending);
      input.classList.add("changed");
    }
    const suggested = options.suggestion?.column === column.name ? options.suggestion : null;
    if (suggested && writable) {
      input.value = shown(column, suggested.value);
      input.classList.toggle("changed", input.value !== shown(column, value));
      wrapper.append(
        el("span", {
          className: "record-finding suggested",
          text: `Filled in from the checks (${suggested.rationale}). WHONET holds "${shown(column, value) || "nothing"}" until you save.`,
        }),
      );
    }
    input.addEventListener("input", () => {
      error.textContent = "";
      input.classList.toggle("changed", input.value !== shown(column, value));
      updateButtons();
    });
    return wrapper;
  };

  const body = el("div", { className: "record-form" });
  body.append(
    el("div", {
      className: "record-head",
      children: [
        el("span", { className: `db-state-pill state-${row.state}`, children: [el("span", { className: "db-dot" }), document.createTextNode(STATE_TEXT[row.state])] }),
        el("span", { className: "small muted", text: `${describeRow(file, row)}. ${row.note ?? ""}`.trim() }),
      ],
    }),
  );
  if (!writable) {
    body.append(el("p", { className: "notice warn", text: "This file is read-only on this computer." }));
  }

  for (const title of order) {
    const indexes = file.columns.map((_, i) => i).filter((i) => sectionOf(i) === title);
    if (indexes.length === 0) continue;
    body.append(
      el("section", {
        className: `record-section${title === "Antimicrobials" ? " results" : ""}`,
        children: [el("h4", { text: title }), el("div", { className: "record-grid", children: indexes.map(field) })],
      }),
    );
  }

  const edits = (): CellEdit[] | null => {
    const list: CellEdit[] = [];
    let valid = true;
    for (const [i, input] of inputs) {
      const column = file.columns[i]!;
      const before = row.values[i] ?? null;
      const text = input.value.trim();
      let after: string | null = text === "" ? null : text;
      if (column.kind === "date") {
        const parsed = parseDate(text);
        if (parsed === undefined) {
          errors.get(i)!.textContent = `Write the date as ${dateHint()}.`;
          valid = false;
          continue;
        }
        after = parsed;
      }
      if (after !== before) list.push({ id: row.id, column: column.name, before, after });
    }
    return valid ? list : null;
  };

  const save = async (goBack: boolean): Promise<void> => {
    const list = edits();
    if (list === null) {
      toast("Correct the fields marked in red.", "warn");
      return;
    }
    if (list.length === 0) {
      close();
      if (goBack) options.onSaved(true);
      return;
    }
    const result = await api.databaseSave({ label: file.label, edits: list });
    toast(result.message, result.ok ? "ok" : "bad");
    if (!result.ok && !result.conflict) return;
    close();
    options.onSaved(result.ok && goBack);
  };

  const position = options.rows.findIndex((candidate) => candidate.id === row.id);
  const neighbour = (step: number): DatabaseRow | null => options.rows[position + step] ?? null;
  const go = (step: number) => {
    const next = neighbour(step);
    if (!next) return;
    close();
    options.onNavigate(next);
    openRecordForm({ ...options, row: next, focusColumn: null });
  };

  const previous = button("Previous", () => go(-1), "default", { small: true });
  const next = button("Next", () => go(1), "default", { small: true });
  // Not a change to the data: whether this computer sends the record at all.
  const heldOut = row.state === "held-out";
  const holdOut = button(heldOut ? "Put back in uploads" : "Keep out of uploads", async () => {
    if (hasChanges()) {
      toast("Save or cancel the changes to this record first.", "warn");
      return;
    }
    const result = heldOut
      ? await api.restoreRow({ rowKey: row.key })
      : await api.excludeRow({ rowKey: row.key, reason: "Kept out of uploads by the laboratory" });
    toast(
      result.ok
        ? heldOut
          ? `Record ${row.n} goes with the next upload again.`
          : `Record ${row.n} stays in WHONET and is no longer uploaded.`
        : result.message,
      result.ok ? "ok" : "bad",
    );
    close();
    options.onSaved(false);
  }, "ghost");
  holdOut.title = heldOut
    ? "Upload this record again"
    : "Leave the record in WHONET but do not send it to the platform";
  holdOut.hidden = row.state === "not-surveillance";

  const remove = button("Delete record", () => {
    close();
    confirmDelete(file, row, () => options.onSaved(false));
  }, "danger");
  remove.disabled = !writable;
  const saveButton = button("Save to WHONET", () => save(false), options.returnTo ? "default" : "primary");
  const saveBack = options.returnTo
    ? button(`Save and back to ${options.returnTo.label}`, () => save(true), "primary")
    : null;

  function hasChanges(): boolean {
    return [...inputs.values()].some((input) => input.classList.contains("changed"));
  }

  function updateButtons(): void {
    const changed = hasChanges();
    previous.disabled = changed || !neighbour(-1);
    next.disabled = changed || !neighbour(1);
    const title = changed ? "Save or cancel this record first" : "";
    previous.title = title;
    next.title = title;
    saveButton.disabled = !writable;
    if (saveBack) saveBack.disabled = !writable;
  }
  updateButtons();

  const close = modal(
    `Record ${row.n.toLocaleString()} of ${file.rows.length.toLocaleString()}, ${file.label.replace(/\.[^.]+$/, "")}`,
    body,
    [
      el("div", { className: "modal-actions-start", children: [remove, holdOut, previous, next] }),
      button("Cancel", () => close()),
      saveButton,
      ...(saveBack ? [saveBack] : []),
    ],
    {
      wide: true,
      className: "record-modal",
      canDismiss: () => {
        if (!hasChanges()) return true;
        toast("This record has changes. Save them, or choose Cancel to leave them.", "warn");
        return false;
      },
    },
  );

  // The field a finding is about is where the person needs to be.
  setTimeout(() => {
    const target =
      options.focusColumn !== null
        ? file.columns.findIndex((column) => column.name === options.focusColumn)
        : -1;
    const input = target >= 0 ? inputs.get(target) : inputs.values().next().value;
    if (input) {
      input.focus();
      input.select();
      input.closest(".record-field")?.scrollIntoView({ block: "center" });
    }
  }, 0);
}
