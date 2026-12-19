/**
 * WHONET database — each WHONET file as WHONET's View database shows it.
 *
 * One tab per file, never mixed. Every record in the file, in WHONET's order,
 * numbered as WHONET counts them, so record 20 here is record 20 there. The
 * columns are WHONET's, headed as WHONET heads them, and the values are what
 * the file holds, dates written the way this computer writes dates.
 *
 * It is also the one place a record is changed, with WHONET's own mechanics:
 * Edit isolate opens the record, Edit table edits cells in place, Delete
 * removes a record, Find and Replace work across the file. Every change is
 * written into the WHONET file itself, after a copy of the file is made.
 *
 * What AMRSS adds is one column: whether the record is on the platform, waiting
 * to upload, or held back, and why.
 */

import {
  api,
  type CellEdit,
  type DatabaseColumn,
  type DatabaseFile,
  type DatabaseRow,
  type RowState,
} from "../api.js";
import type { ViewContext } from "../app.js";
import { button, checkbox, el, empty, modal, notice, select, tally, textInput, toast } from "../ui.js";
import { openRecordForm, type FieldSuggestion } from "./record-form.js";

/** Where an edit opened from another screen returns to. */
export interface ReturnTo {
  route: string;
  label: string;
}

/** A value the checks propose for one field, filled in for the person to save. */
export interface Suggestion {
  value: string;
  rationale: string;
}

interface Focus {
  key: string;
  /** The WHONET column to put the cursor in. */
  column: string | null;
  /** Or the finding whose column it is. */
  code: string | null;
  suggestion: Suggestion | null;
}

export type Filter = "all" | "fix" | "waiting" | "uploaded" | "not-counted" | "amrss";

interface ViewState {
  label: string | null;
  selected: Record<string, number>;
  scroll: Record<string, { top: number; left: number }>;
  filter: Filter;
  find: string;
  showSir: boolean;
  editTable: boolean;
  /** Changes made in Edit table, not yet saved, per file: `${id}|${column}`. */
  staged: Record<string, Map<string, CellEdit>>;
  /** A record another screen asked to open. */
  focus: Focus | null;
  returnTo: ReturnTo | null;
  /** Open on the first file that has records in the current view. */
  seek: boolean;
  /** The column each file is sorted by, as a click on its heading sets it. */
  sort: Record<string, { column: string; descending: boolean }>;
}

const state: ViewState = {
  label: null,
  selected: {},
  scroll: {},
  filter: "all",
  find: "",
  showSir: false,
  editTable: false,
  staged: {},
  focus: null,
  returnTo: null,
  seek: false,
  sort: {},
};

let dayFirst = true;
let resizeHandler: (() => void) | null = null;

/** Open the database at one record — from a finding in Checks, a repeat, a
 * held-back row — and come back afterwards. */
export function openDatabaseAt(
  context: ViewContext,
  key: string,
  options: {
    column?: string | null;
    code?: string | null;
    suggestion?: Suggestion | null;
    returnTo?: ReturnTo | null;
  } = {},
): void {
  state.focus = {
    key,
    column: options.column ?? null,
    code: options.code ?? null,
    suggestion: options.suggestion ?? null,
  };
  state.returnTo = options.returnTo ?? null;
  state.filter = "all";
  context.navigate("database");
}

/** Open the database showing one kind of record — those waiting, those kept
 * back — in one file or the first that has any. */
export function openDatabaseFiltered(
  context: ViewContext,
  filter: Filter,
  options: { label?: string | null; returnTo?: ReturnTo | null } = {},
): void {
  state.filter = filter;
  state.focus = null;
  if (options.label) state.label = options.label;
  state.seek = !options.label && filter !== "all";
  state.returnTo = options.returnTo ?? null;
  context.navigate("database");
}

export const STATE_TEXT: Record<RowState, string> = {
  uploaded: "On platform",
  waiting: "Waiting",
  corrected: "Corrected",
  fix: "Needs fixing",
  repeat: "Repeat",
  "not-surveillance": "Not counted",
  before: "Before start",
  "held-out": "Held out",
};

const FILTERS: Array<{ value: Filter; label: string; states: RowState[] | null }> = [
  { value: "all", label: "All records", states: null },
  { value: "fix", label: "Needs fixing", states: ["fix"] },
  { value: "waiting", label: "Waiting to upload", states: ["waiting", "corrected"] },
  { value: "uploaded", label: "On the platform", states: ["uploaded"] },
  { value: "not-counted", label: "Not counted", states: ["repeat", "not-surveillance", "before", "held-out"] },
  { value: "amrss", label: "Corrected in AMRSS only", states: null },
];

/* --- Dates, as this computer writes them ------------------------------- */

/** Learn how this computer writes dates, for screens that show the database's
 * dates without opening it. */
export async function useLocalDates(): Promise<void> {
  dayFirst = await api.databaseDayFirst();
}

export function formatDate(value: string | null): string {
  if (!value) return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return value;
  const [, year, month, day] = match;
  return dayFirst ? `${Number(day)}/${Number(month)}/${year}` : `${Number(month)}/${Number(day)}/${year}`;
}

/** A moment with its time of day, in the database's date order. */
export function formatMoment(value: string | null | undefined): string {
  if (!value) return "";
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return value;
  const pad = (part: number) => String(part).padStart(2, "0");
  const day = formatDate(`${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`);
  return `${day} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** The specimen dates a batch covers: one date when it is a single day. */
export function formatPeriod(start: string | null | undefined, end: string | null | undefined): string {
  const from = formatDate(start ?? null);
  const to = formatDate(end ?? null);
  if (!from || !to) return from || to || "";
  return from === to ? from : `${from} – ${to}`;
}

/** A typed date as YYYY-MM-DD; null for empty; undefined for not a date. */
export function parseDate(text: string): string | null | undefined {
  const value = text.trim();
  if (!value) return null;
  let year: number;
  let month: number;
  let day: number;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value);
  const local = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(value);
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
  } else if (local) {
    const first = Number(local[1]);
    const second = Number(local[2]);
    year = Number(local[3]);
    if (local[3]!.length === 2) year += year <= new Date().getFullYear() % 100 ? 2000 : 1900;
    day = dayFirst ? first : second;
    month = dayFirst ? second : first;
  } else {
    return undefined;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return undefined;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function dateHint(): string {
  return dayFirst ? "day/month/year" : "month/day/year";
}

/** What a cell shows: the file's value, a date in this computer's format. */
export function shown(column: DatabaseColumn, value: string | null): string {
  if (value === null) return "";
  return column.kind === "date" ? formatDate(value) : value;
}

/* --- The screen ------------------------------------------------------ */

export async function renderDatabase(host: HTMLElement, context: ViewContext): Promise<void> {
  host.classList.add("db-page");
  dayFirst = await api.databaseDayFirst();

  const back = state.returnTo
    ? button(`Back to ${state.returnTo.label}`, () => {
        const target = state.returnTo!;
        state.returnTo = null;
        context.navigate(target.route);
      })
    : null;

  host.replaceChildren(
    el("div", {
      className: "page-head",
      children: [
        el("h2", { text: "WHONET database" }),
        el("div", {
          className: "page-actions",
          children: [
            back,
            button("Reload", async () => {
              await api.reload();
              await context.refresh();
            }),
          ],
        }),
      ],
    }),
  );

  if (!context.status.workspace.loaded) {
    host.append(
      notice(
        "warn",
        context.status.workspace.problem ?? "No WHONET file is set up yet. Choose one in Settings.",
      ),
    );
    return;
  }

  const files = await api.databaseFiles();
  if (files.length === 0) {
    host.append(empty("No WHONET file is set up yet."));
    return;
  }

  // A record asked for from another screen decides the tab.
  if (state.focus) {
    const where = await api.databaseLocate(state.focus.key);
    if (where) state.label = where.label;
  }
  if (!state.label || !files.some((file) => file.label === state.label)) {
    state.label = files.find((file) => !file.problem)?.label ?? files[0]!.label;
  }
  // Sent here to see one kind of record: open on a file that has some.
  if (state.seek) {
    state.seek = false;
    for (const file of files.filter((candidate) => !candidate.problem)) {
      const answer = await api.databaseFile(file.label);
      if (answer.ok && filterRows(answer.file.rows).length > 0) {
        state.label = file.label;
        break;
      }
    }
  }

  const tabs = el("div", { className: "db-tabs", attrs: { role: "tablist" } });
  for (const file of files) {
    const active = file.label === state.label;
    tabs.append(
      el("button", {
        className: `db-tab${active ? " active" : ""}${file.problem ? " broken" : ""}`,
        attrs: { role: "tab", "aria-selected": String(active), title: file.path },
        onClick: () => {
          if (file.label === state.label) return;
          if (stagedCount(state.label) > 0) {
            toast("Save or discard the changes in this file first.", "warn");
            return;
          }
          state.label = file.label;
          void renderDatabase(host, context);
        },
        children: [
          el("span", { className: "db-tab-name", text: file.label.replace(/\.[^.]+$/, "") }),
          el("span", { className: "db-tab-count", text: file.problem ? "!" : file.records.toLocaleString() }),
        ],
      }),
    );
  }
  host.append(tabs);

  const body = el("div", { className: "db-body" });
  host.append(body);
  await drawFile(body, context);
}

function stagedCount(label: string | null): number {
  return label ? (state.staged[label]?.size ?? 0) : 0;
}

async function drawFile(host: HTMLElement, context: ViewContext): Promise<void> {
  const label = state.label!;
  host.replaceChildren(el("div", { className: "empty", text: "Reading the file…" }));
  const answer = await api.databaseFile(label);
  if (!answer.ok) {
    host.replaceChildren(notice("bad", answer.message));
    return;
  }
  const file = answer.file;
  reconcileStaged(file);
  // The tab above says how many records the file holds; a delete changes it.
  const tabCount = host.parentElement?.querySelector(".db-tab.active .db-tab-count");
  if (tabCount) tabCount.textContent = file.rows.length.toLocaleString();

  // A save from a dialog can land after the screen under it was redrawn.
  const redraw = () => {
    if (host.isConnected) void drawFile(host, context);
    else context.navigate("database");
  };

  // --- What the file is -------------------------------------------------
  const head = el("div", {
    className: "db-file",
    children: [
      el("span", { className: "db-path", text: file.path }),
      el("span", { className: "db-total", text: `Number of records = ${file.rows.length.toLocaleString()}` }),
    ],
  });

  const banners = el("div", { className: "db-banners" });
  if (!file.writable) {
    banners.append(
      notice("warn", "This file is read-only on this computer. Records can be read here but not changed."),
    );
  }
  const pendingRows = file.rows.filter((row) => Object.keys(row.pending).length > 0);
  if (pendingRows.length > 0 && file.writable) {
    banners.append(
      el("div", {
        className: "notice warn db-banner-action",
        children: [
          el("span", {
            text: `${tally(pendingRows.length, "record")} in this file carry corrections made in AMRSS that WHONET does not have yet.`,
          }),
          button("Write them into WHONET", async () => {
            const result = await api.databaseApplyCorrections();
            toast(result.message, result.ok ? "ok" : "warn");
            redraw();
          }, "primary", { small: true }),
        ],
      }),
    );
  }

  // --- Toolbar: WHONET's own actions -------------------------------------
  const visible = (): DatabaseRow[] => sortRows(file, filterRows(file.rows));
  let rows = visible();
  const grid = mountGrid(file, () => rows, context, redraw, () => {
    rows = visible();
    grid.refresh();
    const row = selectedRow();
    if (row) grid.reveal(row);
  });

  const selectedRow = (): DatabaseRow | null =>
    file.rows.find((row) => row.id === state.selected[label]) ?? null;

  const requireSelection = (): DatabaseRow | null => {
    const row = selectedRow();
    if (!row) toast("Select a record first: click its row.", "warn");
    return row;
  };

  const editIsolate = button("Edit isolate", () => {
    const row = requireSelection();
    if (row) grid.openForm(row, null);
  });
  const editTable = button(state.editTable ? "Editing table" : "Edit table", () => {
    if (state.editTable && stagedCount(label) > 0) {
      toast("Save or discard the changes first.", "warn");
      return;
    }
    state.editTable = !state.editTable;
    redraw();
  });
  editTable.classList.toggle("pressed", state.editTable);
  editTable.setAttribute("aria-pressed", String(state.editTable));
  const remove = button("Delete", () => {
    const row = requireSelection();
    if (row) confirmDelete(file, row, redraw);
  });
  for (const node of [editIsolate, editTable, remove]) node.disabled = !file.writable && node !== editIsolate;

  const findInput = textInput(state.find, { placeholder: "Find" });
  findInput.type = "search";
  const findCount = el("span", { className: "db-find-count" });
  const updateFind = () => {
    const total = grid.find(state.find);
    findCount.textContent = state.find ? (total === 0 ? "No match" : grid.findPosition()) : "";
  };
  findInput.addEventListener("input", () => {
    state.find = findInput.value;
    updateFind();
  });
  findInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      grid.findNext(event.shiftKey ? -1 : 1);
      findCount.textContent = grid.findPosition();
    }
  });
  const findBox = el("div", {
    className: "db-find",
    children: [
      findInput,
      findCount,
      button("‹", () => {
        grid.findNext(-1);
        findCount.textContent = grid.findPosition();
      }, "default", { small: true, title: "Previous match" }),
      button("›", () => {
        grid.findNext(1);
        findCount.textContent = grid.findPosition();
      }, "default", { small: true, title: "Next match" }),
    ],
  });

  const replace = button("Replace", () => openReplace(file, redraw));
  replace.disabled = !file.writable;

  const filterOptions = FILTERS.filter((option) => option.value !== "amrss" || pendingRows.length > 0);
  const show = select(
    filterOptions.map((option) => ({ value: option.value, label: option.label })),
    state.filter,
    (value) => {
      state.filter = value as Filter;
      rows = visible();
      grid.refresh();
      updateFind();
      summary.replaceChildren(...summaryChips());
    },
  );
  show.setAttribute("aria-label", "Show");

  const sir = checkbox("S / I / R", state.showSir, (checked) => {
    state.showSir = checked;
    grid.refresh();
  });
  sir.title = "Show what each result means instead of what was recorded";

  const download = button("Download", async () => {
    const result = await api.databaseDownload(label);
    toast(result.message, result.ok ? "ok" : "warn");
  });

  const toolbar = el("div", {
    className: "db-toolbar",
    children: [
      el("div", { className: "db-actions", children: [editIsolate, editTable, remove, replace] }),
      findBox,
      el("div", { className: "db-view", children: [show, sir, download] }),
    ],
  });

  // --- Where each record stands --------------------------------------------
  const summary = el("div", { className: "db-summary" });
  const summaryChips = (): HTMLElement[] => {
    const chips: HTMLElement[] = [];
    const groups: Array<{ filter: Filter; label: string; count: number; tone: string }> = [
      { filter: "uploaded", label: "on the platform", count: file.counts.uploaded, tone: "uploaded" },
      { filter: "waiting", label: "waiting to upload", count: file.counts.waiting + file.counts.corrected, tone: "waiting" },
      { filter: "fix", label: "need fixing", count: file.counts.fix, tone: "fix" },
      {
        filter: "not-counted",
        label: "not counted",
        count: file.counts.repeat + file.counts["not-surveillance"] + file.counts.before + file.counts["held-out"],
        tone: "other",
      },
    ];
    for (const group of groups) {
      if (group.count === 0) continue;
      const active = state.filter === group.filter;
      chips.push(
        el("button", {
          className: `db-chip tone-${group.tone}${active ? " active" : ""}`,
          attrs: { "aria-pressed": String(active) },
          onClick: () => {
            state.filter = active ? "all" : group.filter;
            show.value = state.filter;
            rows = visible();
            grid.refresh();
            updateFind();
            summary.replaceChildren(...summaryChips());
          },
          children: [
            el("span", { className: "db-dot" }),
            el("strong", { text: group.count.toLocaleString() }),
            document.createTextNode(` ${group.label}`),
          ],
        }),
      );
    }
    return chips;
  };
  summary.replaceChildren(...summaryChips());

  // --- Unsaved changes in Edit table -------------------------------------
  // Built once and only its count updated: a cell editor that loses focus to
  // the Save button stages its last change on the way, and a bar redrawn at
  // that moment would swallow the click.
  const pendingText = el("span");
  const saveBar = el("div", {
    className: "db-savebar",
    children: [
      pendingText,
      button("Discard", () => {
        state.staged[label]?.clear();
        grid.refresh();
        drawSaveBar();
      }),
      button("Save to WHONET", async () => {
        const edits = [...(state.staged[label]?.values() ?? [])];
        if (edits.length === 0) return;
        const result = await api.databaseSave({ label, edits });
        toast(result.message, result.ok ? "ok" : "bad");
        // After a conflict nothing was written; the redraw drops the changes
        // WHONET overtook and keeps the rest for another try.
        if (result.ok) state.staged[label]?.clear();
        redraw();
      }, "primary"),
    ],
  });
  const drawSaveBar = () => {
    const pending = stagedCount(label);
    const shown = pending > 0;
    pendingText.textContent = `${tally(pending, "change")} not saved`;
    if (saveBar.hidden === shown) {
      saveBar.hidden = !shown;
      if (saveBar.isConnected) grid.fit();
    }
  };
  grid.onStagedChange(drawSaveBar);
  drawSaveBar();

  host.replaceChildren(head, banners, toolbar, summary, grid.node, saveBar);
  grid.mounted();
  updateFind();

  // A record another screen asked for: select it, show it, open it.
  if (state.focus) {
    const focus = state.focus;
    state.focus = null;
    const row = file.rows.find((candidate) => candidate.key === focus.key);
    if (row) {
      const column =
        focus.column ??
        row.findings.find((finding) => finding.code === focus.code)?.column ??
        row.findings.find((finding) => finding.column !== null)?.column ??
        null;
      state.selected[label] = row.id;
      grid.reveal(row);
      grid.openForm(row, column, column && focus.suggestion ? { column, ...focus.suggestion } : null);
    } else {
      toast("That record is no longer in the WHONET file.", "warn");
    }
  }
}

function filterRows(rows: DatabaseRow[]): DatabaseRow[] {
  if (state.filter === "all") return rows;
  if (state.filter === "amrss") return rows.filter((row) => Object.keys(row.pending).length > 0);
  const states = FILTERS.find((option) => option.value === state.filter)?.states ?? null;
  return states ? rows.filter((row) => states.includes(row.state)) : rows;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/**
 * The rows in the order of the heading last clicked, as WHONET's View
 * database sorts. A record keeps its number, the position WHONET gives it in
 * the file, whatever order the screen shows. Empty cells go last either way,
 * and equal values keep the file's order.
 */
function sortRows(file: DatabaseFile, rows: DatabaseRow[]): DatabaseRow[] {
  const order = state.sort[file.label];
  if (!order) return rows;
  const i = file.columns.findIndex((column) => column.name === order.column);
  if (i < 0) return rows;
  const column = file.columns[i]!;
  const sign = order.descending ? -1 : 1;
  const measure = (value: string) => Number.parseFloat(value.replace(/^[<>=≤≥]+/, ""));
  return [...rows].sort((a, b) => {
    const x = a.values[i] ?? "";
    const y = b.values[i] ?? "";
    if (!x || !y) return x === y ? a.n - b.n : x ? -1 : 1;
    let compared = 0;
    if (column.kind === "result") {
      const mx = measure(x);
      const my = measure(y);
      if (!Number.isNaN(mx) && !Number.isNaN(my)) compared = mx - my;
    }
    if (compared === 0) compared = collator.compare(x, y);
    return compared === 0 ? a.n - b.n : sign * compared;
  });
}

/** Keep staged changes whose cell still holds what they were made against. */
function reconcileStaged(file: DatabaseFile): void {
  const staged = state.staged[file.label];
  if (!staged || staged.size === 0) return;
  const byId = new Map(file.rows.map((row) => [row.id, row]));
  const at = new Map(file.columns.map((column, i) => [column.name, i]));
  let dropped = 0;
  for (const [key, edit] of staged) {
    const row = byId.get(edit.id);
    const i = at.get(edit.column);
    if (!row || i === undefined || (row.values[i] ?? null) !== edit.before) {
      staged.delete(key);
      dropped += 1;
    }
  }
  if (dropped > 0) {
    toast(`${tally(dropped, "unsaved change")} dropped: WHONET changed those cells.`, "warn");
  }
}

/* --- The grid -------------------------------------------------------- *
 *
 * Drawn a screenful at a time: a year's file is thousands of records by sixty
 * columns, and only the rows in view are in the page. Every row is the same
 * height, so where row n sits is arithmetic.
 */

const ROW_H = 30;

function widthOf(column: DatabaseColumn): number {
  const name = column.name.toUpperCase();
  if (column.kind === "result") return 82;
  if (column.kind === "date") return 108;
  if (name === "PATIENT_ID") return 176;
  if (name === "SPEC_NUM") return 150;
  if (name === "SPEC_TYPE" || name === "SPEC_REAS") return 118;
  if (name === "SPEC_CODE" || name === "DATE_DATA") return 160;
  if (name === "FIRST_NAME" || name === "LAST_NAME") return 132;
  if (name === "COMMENT" || name === "DIAGNOSIS") return 220;
  if (/^(SEX|AGE|ORIGIN|SPEC_CODE|ORG_TYPE|BETA_LACT|ESBL)$/.test(name)) return 72;
  return 104;
}

interface Grid {
  node: HTMLElement;
  mounted(): void;
  /** Size the grid to the window, less what sits under it. */
  fit(): void;
  refresh(): void;
  reveal(row: DatabaseRow): void;
  openForm(row: DatabaseRow, column: string | null, suggestion?: FieldSuggestion | null): void;
  find(text: string): number;
  findNext(step: number): void;
  findPosition(): string;
  onStagedChange(listener: () => void): void;
}

/** The columns WHONET keeps in view while the rest of the record scrolls. */
const FROZEN = new Set(["PATIENT_ID", "SPEC_NUM"]);

function mountGrid(
  file: DatabaseFile,
  rows: () => DatabaseRow[],
  context: ViewContext,
  redraw: () => void,
  onSort: () => void,
): Grid {
  const label = file.label;
  const staged = (state.staged[label] ??= new Map());
  let stagedListener: () => void = () => undefined;
  let editing: { id: number; column: number; initial: string | null } | null = null;
  /** The column of the cell cursor in Edit table. */
  let cursorColumn = 0;
  let matches: Array<{ row: number; column: number }> = [];
  let matchAt = -1;
  let start = -1;
  let end = -1;

  const scroller = el("div", {
    className: `db-grid${state.editTable ? " editing" : ""}`,
    attrs: { tabindex: "0", role: "grid", "aria-label": `Records in ${label}`, "aria-rowcount": String(file.rows.length) },
  });
  const table = el("table", { className: "db-table" });
  const colgroup = el("colgroup");
  const fixed = [56, 108];
  let width = fixed[0]! + fixed[1]!;
  colgroup.append(el("col", { attrs: { style: `width:${fixed[0]}px` } }), el("col", { attrs: { style: `width:${fixed[1]}px` } }));
  for (const column of file.columns) {
    const w = widthOf(column);
    width += w;
    colgroup.append(el("col", { attrs: { style: `width:${w}px` } }));
  }
  table.style.width = `${width}px`;

  // The identification and specimen numbers stay in view, as in WHONET.
  const frozenAt: number[] = [];
  let edge = fixed[0]! + fixed[1]!;
  for (const column of file.columns) {
    if (frozenAt.length === 2 || !FROZEN.has(column.name.toUpperCase())) break;
    frozenAt.push(edge);
    edge += widthOf(column);
  }
  const freeze = (node: HTMLElement, i: number): void => {
    if (i >= frozenAt.length) return;
    node.classList.add("db-freeze");
    if (i === frozenAt.length - 1) node.classList.add("db-freeze-edge");
    node.style.left = `${frozenAt[i]}px`;
  };

  // A click on a heading sorts by that column, again reverses it, and a third
  // time, or a click on #, puts the file's own order back.
  const headings = new Map<string, HTMLElement>();
  const numberHeading = el("th", {
    className: "db-n",
    text: "#",
    title: "Record number, counted as WHONET's View database counts them. Click to show the file's order.",
  });
  numberHeading.addEventListener("click", () => sortBy(null));
  const markSort = (): void => {
    const order = state.sort[label];
    numberHeading.setAttribute("aria-sort", order ? "none" : "ascending");
    for (const [name, th] of headings) {
      const on = order?.column === name;
      th.classList.toggle("sorted", on);
      th.classList.toggle("descending", on && order.descending);
      th.setAttribute("aria-sort", on ? (order.descending ? "descending" : "ascending") : "none");
    }
  };
  function sortBy(name: string | null): void {
    if (editing) return;
    const order = state.sort[label];
    if (name === null || (order?.column === name && order.descending)) delete state.sort[label];
    else state.sort[label] = { column: name, descending: order?.column === name };
    markSort();
    onSort();
  }

  const headRow = el("tr", {
    children: [
      numberHeading,
      el("th", { className: "db-state", text: "AMRSS", title: "Where the record stands in AMRSS" }),
      ...file.columns.map((column, i) => {
        const th = el("th", {
          text: column.label,
          title: `${column.label === column.name ? column.name : `${column.label} (${column.name})`}. Click to sort.`,
          className: column.kind === "result" ? "db-result" : "",
        });
        freeze(th, i);
        th.addEventListener("click", () => sortBy(column.name));
        headings.set(column.name, th);
        return th;
      }),
    ],
  });
  markSort();
  const tbody = el("tbody");
  table.append(colgroup, el("thead", { children: [headRow] }), tbody);
  scroller.append(table);

  const findingFor = (row: DatabaseRow, column: DatabaseColumn) =>
    row.findings.find((finding) => finding.column === column.name) ?? null;

  function cell(row: DatabaseRow, i: number): HTMLTableCellElement {
    const column = file.columns[i]!;
    const key = `${row.id}|${column.name}`;
    const change = staged.get(key);
    const value = change ? change.after : (row.values[i] ?? null);
    const td = el("td");
    td.dataset.c = String(i);
    const classes: string[] = [];
    if (column.kind === "result") classes.push("db-result");
    const finding = findingFor(row, column);
    const titles: string[] = [];
    if (finding) {
      classes.push(finding.severity === "blocking" ? "flag-bad" : "flag-warn");
      titles.push(finding.message);
    }
    if (column.name in row.pending) {
      classes.push("pending");
      titles.push(
        `Corrected in AMRSS to "${shown(column, row.pending[column.name] ?? null) || "empty"}". WHONET still holds this.`,
      );
    }
    if (change) {
      classes.push("staged");
      titles.push(`Not saved yet. WHONET holds "${shown(column, change.before) || "empty"}".`);
    }

    if (state.editTable && state.selected[label] === row.id && i === cursorColumn) classes.push("cursor");
    if (editing && editing.id === row.id && editing.column === i) {
      td.append(cellEditor(row, i, value, editing.initial));
      classes.push("editing-cell");
    } else if (state.showSir && column.kind === "result" && row.sir[column.name] && !change) {
      const category = row.sir[column.name]!;
      td.append(el("span", { className: `sir sir-${category}`, text: category }));
      titles.push(`${value ?? ""} as recorded`);
    } else {
      td.textContent = shown(column, value);
    }
    if (classes.length) td.className = classes.join(" ");
    if (titles.length) td.title = titles.join("\n");
    freeze(td, i);
    return td;
  }

  function rowNode(row: DatabaseRow, position: number): HTMLTableRowElement {
    const selected = state.selected[label] === row.id;
    const tr = el("tr", {
      className: `state-${row.state}${selected ? " selected" : ""}`,
      attrs: { "aria-rowindex": String(row.n), "aria-selected": String(selected) },
    });
    tr.dataset.p = String(position);
    tr.append(
      el("td", { className: "db-n", text: row.n.toLocaleString() }),
      el("td", {
        className: "db-state",
        title: row.note ?? "",
        children: [el("span", { className: "db-dot" }), document.createTextNode(STATE_TEXT[row.state])],
      }),
    );
    for (let i = 0; i < file.columns.length; i += 1) tr.append(cell(row, i));
    return tr;
  }

  function draw(force = false): void {
    const list = rows();
    const top = scroller.scrollTop;
    const height = scroller.clientHeight || 600;
    const first = Math.max(0, Math.floor(top / ROW_H) - 12);
    const last = Math.min(list.length, Math.ceil((top + height) / ROW_H) + 12);
    if (!force && first === start && last === end) return;
    start = first;
    end = last;
    const nodes: HTMLElement[] = [];
    if (first > 0) nodes.push(spacer(first * ROW_H));
    for (let p = first; p < last; p += 1) nodes.push(rowNode(list[p]!, p));
    if (last < list.length) nodes.push(spacer((list.length - last) * ROW_H));
    if (list.length === 0) {
      nodes.push(
        el("tr", {
          children: [
            el("td", {
              className: "db-empty",
              attrs: { colspan: String(file.columns.length + 2) },
              text: state.filter === "all" ? "This file has no records." : "No records match this view.",
            }),
          ],
        }),
      );
    }
    tbody.replaceChildren(...nodes);
    markMatches();
    const input = tbody.querySelector<HTMLInputElement>("td.editing-cell input");
    if (input && document.activeElement !== input) input.focus();
  }

  function spacer(height: number): HTMLElement {
    const tr = el("tr", { className: "db-spacer" });
    tr.append(el("td", { attrs: { colspan: String(file.columns.length + 2), style: `height:${height}px` } }));
    return tr;
  }

  let frame = 0;
  scroller.addEventListener("scroll", () => {
    state.scroll[label] = { top: scroller.scrollTop, left: scroller.scrollLeft };
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      draw();
    });
  });

  function positionOf(id: number): number {
    return rows().findIndex((row) => row.id === id);
  }

  function select(id: number): void {
    state.selected[label] = id;
    for (const tr of tbody.querySelectorAll("tr.selected")) {
      tr.classList.remove("selected");
      tr.setAttribute("aria-selected", "false");
    }
    const p = positionOf(id);
    const tr = tbody.querySelector<HTMLElement>(`tr[data-p="${p}"]`);
    tr?.classList.add("selected");
    tr?.setAttribute("aria-selected", "true");
  }

  function revealPosition(p: number): void {
    const top = p * ROW_H;
    const header = 34;
    if (top < scroller.scrollTop) scroller.scrollTop = Math.max(0, top - 4);
    else if (top + ROW_H > scroller.scrollTop + scroller.clientHeight - header) {
      scroller.scrollTop = top - scroller.clientHeight + header + ROW_H + 4;
    }
    draw();
  }

  function revealColumn(i: number): void {
    const left = 56 + 108 + file.columns.slice(0, i).reduce((sum, column) => sum + widthOf(column), 0);
    const w = widthOf(file.columns[i]!);
    if (i < frozenAt.length) return;
    const frozen = edge;
    if (left - frozen < scroller.scrollLeft) scroller.scrollLeft = Math.max(0, left - frozen - 8);
    else if (left + w > scroller.scrollLeft + scroller.clientWidth) {
      scroller.scrollLeft = left + w - scroller.clientWidth + 8;
    }
  }

  function openForm(row: DatabaseRow, column: string | null, suggestion: FieldSuggestion | null = null): void {
    openRecordForm({
      file,
      row,
      focusColumn: column,
      suggestion,
      rows: rows(),
      returnTo: state.returnTo,
      context,
      onNavigate: (next) => {
        select(next.id);
        revealPosition(positionOf(next.id));
      },
      onSaved: (goBack) => {
        if (goBack && state.returnTo) {
          const target = state.returnTo;
          state.returnTo = null;
          context.navigate(target.route);
          return;
        }
        redraw();
      },
    });
  }

  /* Edit table: a cell edited where it is. */
  function cellEditor(row: DatabaseRow, i: number, value: string | null, initial: string | null): HTMLInputElement {
    const column = file.columns[i]!;
    const input = el("input", { className: "db-cell-input" });
    input.setAttribute("aria-label", `${column.label}, record ${row.n}`);
    input.value = initial ?? shown(column, value);
    if (column.kind === "date") input.placeholder = dateHint();
    const commit = (move: "down" | "right" | "left" | null): void => {
      const text = input.value.trim();
      let after: string | null = text === "" ? null : text;
      if (column.kind === "date") {
        const parsed = parseDate(text);
        if (parsed === undefined) {
          toast(`${column.label} needs a date, written ${dateHint()}.`, "warn");
          input.focus();
          return;
        }
        after = parsed;
      }
      const before = row.values[i] ?? null;
      const key = `${row.id}|${column.name}`;
      if (after === before) staged.delete(key);
      else staged.set(key, { id: row.id, column: column.name, before, after });
      editing = null;
      stagedListener();
      setTimeout(() => document.dispatchEvent(new Event("amrss:editing-done")), 0);
      // As a spreadsheet does: Enter and Tab move the cursor on, and typing
      // there starts the next edit.
      if (move) step(move);
      draw(true);
      if (move) scroller.focus();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commit("down");
      } else if (event.key === "Tab") {
        event.preventDefault();
        commit(event.shiftKey ? "left" : "right");
      } else if (event.key === "Escape") {
        event.preventDefault();
        editing = null;
        draw(true);
        scroller.focus();
        document.dispatchEvent(new Event("amrss:editing-done"));
      }
      event.stopPropagation();
    });
    input.addEventListener("blur", () => {
      if (editing && editing.id === row.id && editing.column === i) commit(null);
    });
    return input;
  }

  function markCursor(): void {
    for (const td of tbody.querySelectorAll("td.cursor")) td.classList.remove("cursor");
    if (!state.editTable) return;
    const p = positionOf(state.selected[label] ?? -1);
    tbody.querySelector(`tr[data-p="${p}"] td[data-c="${cursorColumn}"]`)?.classList.add("cursor");
  }

  function step(move: "down" | "up" | "right" | "left"): void {
    const list = rows();
    const p = positionOf(state.selected[label] ?? -1);
    if (move === "down" || move === "up") {
      const next = Math.min(list.length - 1, Math.max(0, (p === -1 ? -1 : p) + (move === "down" ? 1 : -1)));
      const row = list[next];
      if (row) {
        select(row.id);
        revealPosition(next);
      }
    } else {
      cursorColumn = Math.min(file.columns.length - 1, Math.max(0, cursorColumn + (move === "right" ? 1 : -1)));
      revealColumn(cursorColumn);
    }
    markCursor();
  }

  function startEdit(initial: string | null = null): void {
    if (!state.editTable || !file.writable) return;
    const id = state.selected[label];
    if (id === undefined) return;
    editing = { id, column: cursorColumn, initial };
    revealColumn(cursorColumn);
    draw(true);
  }

  tbody.addEventListener("click", (event) => {
    const tr = (event.target as HTMLElement).closest<HTMLElement>("tr[data-p]");
    if (!tr) return;
    const row = rows()[Number(tr.dataset.p)];
    if (!row) return;
    const td = (event.target as HTMLElement).closest<HTMLElement>("td[data-c]");
    if (td) cursorColumn = Number(td.dataset.c);
    if (editing && !(editing.id === row.id && editing.column === cursorColumn)) {
      editing = null;
      draw(true);
    }
    select(row.id);
    markCursor();
  });

  tbody.addEventListener("dblclick", (event) => {
    const tr = (event.target as HTMLElement).closest<HTMLElement>("tr[data-p]");
    const row = tr ? rows()[Number(tr.dataset.p)] : undefined;
    if (!row) return;
    const td = (event.target as HTMLElement).closest<HTMLElement>("td[data-c]");
    if (state.editTable && td && file.writable) {
      cursorColumn = Number(td.dataset.c);
      select(row.id);
      startEdit();
    } else {
      openForm(row, td ? (file.columns[Number(td.dataset.c)]?.name ?? null) : null);
    }
  });

  scroller.addEventListener("keydown", (event) => {
    if ((event.target as HTMLElement).tagName === "INPUT") return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      step(event.key === "ArrowDown" ? "down" : "up");
    } else if (state.editTable && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      step(event.key === "ArrowRight" ? "right" : "left");
    } else if (event.key === "Enter" || event.key === "F2") {
      event.preventDefault();
      const row = file.rows.find((candidate) => candidate.id === state.selected[label]);
      if (!row) return;
      if (state.editTable) startEdit();
      else openForm(row, null);
    } else if (event.key === "Delete" && !state.editTable && file.writable) {
      const row = file.rows.find((candidate) => candidate.id === state.selected[label]);
      if (row) confirmDelete(file, row, redraw);
    } else if (event.key === "Tab" && state.editTable) {
      event.preventDefault();
      step(event.shiftKey ? "left" : "right");
    } else if (
      state.editTable &&
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      state.selected[label] !== undefined
    ) {
      // Typing over the cell under the cursor, as in WHONET's Edit table.
      event.preventDefault();
      startEdit(event.key);
    }
  });

  /* Find: every cell that holds the text, and a current one. */
  function computeMatches(text: string): void {
    matches = [];
    matchAt = -1;
    const needle = text.trim().toLowerCase();
    if (!needle) return;
    rows().forEach((row, p) => {
      row.values.forEach((value, i) => {
        if (shown(file.columns[i]!, value).toLowerCase().includes(needle)) matches.push({ row: p, column: i });
      });
      if (String(row.n) === needle) matches.push({ row: p, column: -1 });
    });
  }

  function markMatches(): void {
    for (const td of tbody.querySelectorAll("td.found, td.found-current")) td.classList.remove("found", "found-current");
    if (matches.length === 0) return;
    const current = matches[matchAt];
    for (const match of matches) {
      if (match.row < start || match.row >= end) continue;
      const tr = tbody.querySelector(`tr[data-p="${match.row}"]`);
      const td =
        match.column === -1
          ? tr?.querySelector("td.db-n")
          : tr?.querySelector(`td[data-c="${match.column}"]`);
      td?.classList.add(match === current ? "found-current" : "found");
    }
  }

  const fit = () => {
    const top = scroller.getBoundingClientRect().top;
    const below = scroller.nextElementSibling as HTMLElement | null;
    const reserved = below && !below.hidden ? below.offsetHeight : 0;
    scroller.style.height = `${Math.max(280, window.innerHeight - top - 22 - reserved)}px`;
    draw(true);
  };

  return {
    node: scroller,
    fit,
    mounted() {
      fit();
      if (resizeHandler) window.removeEventListener("resize", resizeHandler);
      resizeHandler = fit;
      window.addEventListener("resize", fit);
      const remembered = state.scroll[label];
      if (remembered) {
        scroller.scrollTop = remembered.top;
        scroller.scrollLeft = remembered.left;
      }
      draw(true);
    },
    refresh() {
      computeMatches(state.find);
      draw(true);
    },
    reveal(row) {
      const p = positionOf(row.id);
      if (p >= 0) revealPosition(p);
    },
    openForm,
    find(text) {
      computeMatches(text);
      draw(true);
      return matches.length;
    },
    findNext(step) {
      if (matches.length === 0) return;
      matchAt = (matchAt + step + matches.length) % matches.length;
      const match = matches[matchAt]!;
      const row = rows()[match.row]!;
      select(row.id);
      if (match.column >= 0) {
        cursorColumn = match.column;
        revealColumn(match.column);
      }
      revealPosition(match.row);
      markMatches();
    },
    findPosition() {
      if (matches.length === 0) return state.find ? "No match" : "";
      return matchAt === -1
        ? `${matches.length.toLocaleString()} found`
        : `${(matchAt + 1).toLocaleString()} of ${matches.length.toLocaleString()}`;
    },
    onStagedChange(listener) {
      stagedListener = listener;
    },
  };
}

/* --- Delete and Replace ---------------------------------------------- */

export function confirmDelete(file: DatabaseFile, row: DatabaseRow, done: () => void): void {
  const identity = describeRow(file, row);
  const close = modal(
    `Delete record ${row.n.toLocaleString()}?`,
    el("div", {
      children: [
        el("p", { text: identity }),
        el("p", {
          className: "small muted",
          text: `It is removed from ${file.label}, as WHONET's Delete does, and records after it move up one. A copy of the file is made first.`,
        }),
      ],
    }),
    [
      button("Cancel", () => close()),
      button("Delete record", async () => {
        const expected = Object.fromEntries(file.columns.map((column, i) => [column.name, row.values[i] ?? null]));
        const result = await api.databaseDelete({ label: file.label, rows: [{ id: row.id, expected }] });
        close();
        toast(result.message, result.ok ? "ok" : "bad");
        done();
      }, "danger"),
    ],
  );
}

export function describeRow(file: DatabaseFile, row: DatabaseRow): string {
  const value = (name: string): string | null => {
    const i = file.columns.findIndex((column) => column.name.toUpperCase() === name);
    return i === -1 ? null : (row.values[i] ?? null);
  };
  const date = value("SPEC_DATE");
  return [
    value("PATIENT_ID") ? `Patient ${value("PATIENT_ID")}` : "No patient identifier",
    value("SPEC_NUM") ? `specimen ${value("SPEC_NUM")}` : null,
    date ? formatDate(date) : null,
    value("ORGANISM"),
  ]
    .filter(Boolean)
    .join(", ");
}

function openReplace(file: DatabaseFile, done: () => void): void {
  const editable = file.columns
    .map((column, i) => ({ column, i }))
    .filter(({ column }) => column.kind !== "date");
  let which = "all";
  let whole = false;
  const find = textInput("", { placeholder: "Find what" });
  const replaceWith = textInput("", { placeholder: "Replace with" });
  const preview = el("p", { className: "small muted", text: "Type what to find." });

  const plan = (): CellEdit[] => {
    const needle = find.value;
    if (!needle) return [];
    const edits: CellEdit[] = [];
    for (const row of filterRows(file.rows)) {
      for (const { column, i } of editable) {
        if (which !== "all" && which !== column.name) continue;
        const value = row.values[i] ?? null;
        if (value === null) continue;
        const after = whole
          ? value.toLowerCase() === needle.toLowerCase()
            ? replaceWith.value
            : value
          : value.split(needle).join(replaceWith.value);
        if (after !== value) edits.push({ id: row.id, column: column.name, before: value, after: after === "" ? null : after });
      }
    }
    return edits;
  };

  const update = () => {
    const edits = plan();
    const records = new Set(edits.map((edit) => edit.id)).size;
    preview.textContent = find.value
      ? edits.length === 0
        ? "Nothing matches."
        : `${tally(edits.length, "cell")} in ${tally(records, "record")} will change.`
      : "Type what to find.";
  };
  find.addEventListener("input", update);
  replaceWith.addEventListener("input", update);

  const columnChoice = select(
    [{ value: "all", label: "Every column" }, ...editable.map(({ column }) => ({ value: column.name, label: column.label }))],
    which,
    (value) => {
      which = value;
      update();
    },
  );

  const close = modal(
    `Replace in ${file.label}`,
    el("div", {
      className: "db-replace",
      children: [
        el("label", { className: "field", children: [el("span", { text: "Look in" }), columnChoice] }),
        el("label", { className: "field", children: [el("span", { text: "Find what" }), find] }),
        el("label", { className: "field", children: [el("span", { text: "Replace with" }), replaceWith] }),
        checkbox("Whole cell only", whole, (checked) => {
          whole = checked;
          update();
        }),
        preview,
        el("p", {
          className: "small muted",
          text:
            state.filter === "all"
              ? "Dates are changed one record at a time."
              : "Only the records in the current view are changed. Dates are changed one record at a time.",
        }),
      ],
    }),
    [
      button("Cancel", () => close()),
      button("Replace all", async () => {
        const edits = plan();
        if (edits.length === 0) {
          toast("Nothing matches.", "warn");
          return;
        }
        const result = await api.databaseSave({ label: file.label, edits });
        close();
        toast(result.message, result.ok ? "ok" : "bad");
        done();
      }, "primary"),
    ],
  );
  setTimeout(() => find.focus(), 0);
}
