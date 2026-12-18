/**
 * The WHONET database view: one file at a time, every row, WHONET's order.
 *
 * Built from two readings of the same file. The table read (whonet-table.ts) is
 * the file exactly as WHONET holds it, and it decides what is on screen and in
 * what order. The workspace's reading is what AMRSS made of each row — whether
 * it uploads, what its checks found, what its results mean — and it only
 * annotates. So a row the uploader does not count is still on screen, at the
 * number WHONET gives it, saying why it is not counted.
 */

import type { ColumnProfile, WhonetSource } from "../core/whonet";
import type { AppliedDataset } from "../core/corrections";
import type { CorrectionBook, CorrectableField } from "../core/corrections";
import { BreakpointIndex, interpretReading } from "../core/interpret";
import type { ValidationReport } from "../core/validation";
import type { WaitingState } from "../core/payload";
import { WHONET_FIELD_LABELS, readTable, viewOrder, type TableRead } from "../core/whonet-table";

export type RowState =
  /** On the platform exactly as it is here. */
  | "uploaded"
  /** Never sent; goes with the next upload. */
  | "waiting"
  /** Changed since it was sent; the correction goes with the next upload. */
  | "corrected"
  /** Has a finding that keeps it on this computer until fixed. */
  | "fix"
  /** Another copy of an isolate counted from a different row. */
  | "repeat"
  /** No organism, or no results: WHONET keeps it, surveillance does not use it. */
  | "not-surveillance"
  /** Dated before the history this laboratory contributes. */
  | "before"
  /** Kept out of uploads by the laboratory. */
  | "held-out";

export interface DatabaseColumn {
  /** The WHONET column. */
  name: string;
  /** As WHONET's View database heads it. */
  label: string;
  kind: "text" | "date" | "result";
}

export interface DatabaseFinding {
  code: string;
  severity: "blocking" | "advisory";
  message: string;
  /** The WHONET column to correct, where the finding names one. */
  column: string | null;
}

export interface DatabaseRow {
  /** WHONET's own key for the row. */
  id: number;
  /** Position in WHONET's View database: what WHONET counts as row n. */
  n: number;
  /** The workspace's key for the same row, which Checks links by. */
  key: string;
  /** In `columns` order. */
  values: Array<string | null>;
  state: RowState;
  note: string | null;
  findings: DatabaseFinding[];
  /** S, I, R… for the result columns that have one, by column name. */
  sir: Record<string, string>;
  /** Corrections made in AMRSS before edits went into the file, by column:
   * what this computer uploads in place of the cell. */
  pending: Record<string, string | null>;
}

export interface DatabaseFile {
  label: string;
  path: string;
  table: string;
  writable: boolean;
  fileModifiedMs: number;
  columns: DatabaseColumn[];
  rows: DatabaseRow[];
  counts: Record<RowState, number>;
}

/** Workspace field → the profile entry that names its column. */
const FIELD_COLUMN: Record<CorrectableField, keyof ColumnProfile> = {
  patientIdentifier: "patientIdentifier",
  specimenNumber: "specimenNumber",
  specimenDate: "specimenDate",
  sex: "sex",
  ageYears: "ageYears",
  careSettingRaw: "careSetting",
  organismCode: "organism",
  specimenTypeCode: "specimenType",
};

export function columnForField(profile: ColumnProfile, field: CorrectableField): string | null {
  const named = profile[FIELD_COLUMN[field]];
  if (typeof named === "string" && named) return named;
  if (field === "careSettingRaw" && profile.patientType) return profile.patientType;
  return null;
}

/** The row-key prefix the workspace gives a file's rows: none for the first
 * file that opened, the file's name and a hash for every other. */
export function keyPrefix(sources: WhonetSource[], label: string): string {
  const primary = sources.find((source) => source.problem === null);
  return primary?.label === label ? "" : `${label}#`;
}

export interface DatabaseContext {
  profile: ColumnProfile;
  sources: WhonetSource[];
  dataset: AppliedDataset | null;
  validation: ValidationReport | null;
  index: BreakpointIndex;
  corrections: CorrectionBook;
  /** By workspace key, for rows that can upload. */
  states: ReadonlyMap<string, WaitingState>;
}

const NOT_SURVEILLANCE: Record<string, string> = {
  no_organism: "No organism. WHONET keeps this row; surveillance does not count it.",
  no_results: "No susceptibility results, so surveillance does not count it.",
};

export function buildDatabaseFile(label: string, context: DatabaseContext, read?: TableRead): DatabaseFile {
  const source = context.sources.find((candidate) => candidate.label === label);
  if (!source) throw new Error(`${label} is not one of this laboratory's WHONET files.`);
  if (source.problem) throw new Error(`${label} could not be opened: ${source.problem}`);
  const table = read ?? readTable(source.path, context.profile.table);

  const order = viewOrder(table.columns, table.keyColumn);
  const resultColumns = new Set((context.dataset?.agentColumns ?? []).map((agent) => agent.column));
  const columns: DatabaseColumn[] = order.map((i) => {
    const column = table.columns[i]!;
    return {
      name: column.name,
      label: WHONET_FIELD_LABELS[column.name.toUpperCase()] ?? column.name,
      kind: resultColumns.has(column.name)
        ? "result"
        : column.declared.includes("DATE")
          ? "date"
          : "text",
    };
  });

  const prefix = keyPrefix(context.sources, label);
  const records = new Map((context.dataset?.records ?? []).map((record) => [record.key, record]));
  const excluded = new Map((context.dataset?.excluded ?? []).map((entry) => [entry.key, entry]));
  const findings = new Map<string, DatabaseFinding[]>();
  for (const issue of context.validation?.issues ?? []) {
    if (prefix ? !issue.rowKey.startsWith(prefix) : issue.rowKey.includes("#")) continue;
    const list = findings.get(issue.rowKey) ?? [];
    list.push({
      code: issue.code,
      severity: issue.severity,
      message: issue.message,
      column: issue.readingColumn ?? (issue.field ? columnForField(context.profile, issue.field) : null),
    });
    findings.set(issue.rowKey, list);
  }
  const blocked = new Set(context.validation?.blockedRowKeys ?? []);

  const counts: Record<RowState, number> = {
    uploaded: 0, waiting: 0, corrected: 0, fix: 0, repeat: 0, "not-surveillance": 0, before: 0, "held-out": 0,
  };

  const rows: DatabaseRow[] = table.rows.map((row, at) => {
    const key = `${prefix}${row.id}`;
    const record = records.get(key);
    const rowFindings = findings.get(key) ?? [];
    const correction = context.corrections.rows[key];

    let state: RowState;
    let note: string | null = null;
    if (correction?.excluded) {
      state = "held-out";
      note = `Kept out of uploads: ${correction.excluded.reason}`;
    } else if (!record) {
      state = "not-surveillance";
      note = NOT_SURVEILLANCE[excluded.get(key)?.reason ?? ""] ?? "Not read as an isolate.";
    } else if (blocked.has(key)) {
      state = "fix";
      note = "Kept on this computer until fixed.";
    } else {
      const waiting = context.states.get(key);
      const repeat = rowFindings.find((finding) => finding.code === "duplicate_record");
      if (waiting === undefined && repeat) {
        state = "repeat";
        note = repeat.message;
      } else if (waiting === "before") {
        state = "before";
        note = "Dated before this laboratory's history start, so not uploaded.";
      } else if (waiting === "sent") {
        state = "uploaded";
        note = "On the platform as it is here.";
      } else if (waiting === "amended" || waiting === "regrouped") {
        state = "corrected";
        note = "Changed since it was uploaded. The correction goes with the next upload.";
      } else {
        state = "waiting";
        note = "Goes with the next upload.";
      }
    }
    counts[state] += 1;

    const sir: Record<string, string> = {};
    for (const reading of record?.readings ?? []) {
      const interpretation = interpretReading(reading, record!.organismCode, record!.specimenTypeCode, context.index);
      sir[reading.column] = interpretation.category;
    }

    const pending: Record<string, string | null> = {};
    for (const [field, change] of Object.entries(correction?.fields ?? {})) {
      const column = columnForField(context.profile, field as CorrectableField);
      if (column && change) pending[column] = change.value;
    }
    for (const [column, change] of Object.entries(correction?.readings ?? {})) pending[column] = change.value;

    return {
      id: row.id,
      n: at + 1,
      key,
      values: order.map((i) => row.values[i] ?? null),
      state,
      note,
      findings: rowFindings,
      sir,
      pending,
    };
  });

  return {
    label,
    path: source.path,
    table: context.profile.table,
    writable: table.writable,
    fileModifiedMs: table.fileModifiedMs,
    columns,
    rows,
    counts,
  };
}

/** Which file a workspace key belongs to, and WHONET's key within it. */
export function locateKey(
  sources: WhonetSource[],
  key: string,
): { label: string; id: number } | null {
  const hash = key.indexOf("#");
  const label = hash === -1 ? sources.find((source) => source.problem === null)?.label : key.slice(0, hash);
  const id = Number(hash === -1 ? key : key.slice(hash + 1));
  if (!label || !Number.isFinite(id)) return null;
  return { label, id };
}
