/**
 * A WHONET data file, exactly as WHONET holds it, and the one way this
 * application writes to it.
 *
 * Reading is the database view's job: every row in the file, in WHONET's own
 * order, numbered the way WHONET's View database counts them, so row 20 here is
 * row 20 there. Nothing is filtered — a row with no organism is still a row the
 * laboratory entered and will see in WHONET.
 *
 * Writing replaces the earlier rule that the file is never touched. A
 * laboratory corrects a record where it keeps it, and a correction held only in
 * this application is a second version of the truth that WHONET, the reports
 * the laboratory prints from it and the next year's file never see. So an edit
 * goes into the file, under four guards:
 *
 * - **A copy first.** The file is copied, consistently, before the first change
 *   of each hour, and the last copies are kept. Any edit can be undone from one.
 * - **One transaction.** Every change of one save lands together or not at all,
 *   taken with an immediate lock so WHONET writing at the same moment makes this
 *   wait, then refuse, rather than interleave.
 * - **Nothing changed underneath.** Each cell is written only if it still holds
 *   what the screen showed. If WHONET changed it since, nothing is written and
 *   the person sees the file as it is now.
 * - **The file's own spelling.** A date is stored the way that column already
 *   stores dates; the schema, journal mode and every other cell are left alone.
 */

import Database from "better-sqlite3";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

export interface TableColumn {
  name: string;
  /** As SQLite declares it: TEXT, DATE, INTEGER… */
  declared: string;
}

export interface TableRow {
  /** ROW_IDX where the file has it — WHONET's autoincrement key — else rowid. */
  id: number;
  /** In the order of `TableRead.columns`. */
  values: Array<string | null>;
}

export interface TableRead {
  path: string;
  table: string;
  columns: TableColumn[];
  /** The column `id` comes from, or null where it is SQLite's rowid. */
  keyColumn: string | null;
  /** In WHONET's order: by its key, which is the order records were entered. */
  rows: TableRow[];
  fileModifiedMs: number;
  /** Whether this computer may write to the file at all. */
  writable: boolean;
}

export class WriteConflict extends Error {
  constructor(
    message: string,
    readonly id: number,
    readonly column: string | null,
  ) {
    super(message);
    this.name = "WriteConflict";
  }
}

const KEY_CANDIDATES = ["ROW_IDX"];

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Text as the grid shows it: what WHONET would show for the same cell. */
export function cellText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (Buffer.isBuffer(value)) return null;
  return String(value);
}

function describeColumns(db: Database.Database, table: string): TableColumn[] {
  return db
    .prepare<[string], { name: string; type: string }>(`SELECT name, type FROM pragma_table_info(?)`)
    .all(table)
    .map((row) => ({ name: row.name, declared: (row.type ?? "").toUpperCase() }));
}

function keyColumnOf(columns: TableColumn[]): string | null {
  const names = new Map(columns.map((column) => [column.name.toUpperCase(), column.name]));
  for (const candidate of KEY_CANDIDATES) {
    const found = names.get(candidate);
    if (found) return found;
  }
  return null;
}

/**
 * Whether this computer may write the file. Opening it cannot tell: SQLite
 * opens a read-only file read-only without saying so, and better-sqlite3's
 * `readonly` reports the mode asked for, not the mode given. So ask the file
 * system, for the file and for its folder, where SQLite writes its journal.
 */
function isWritable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    accessSync(dirname(path), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Every row of one table, in WHONET's order. */
export function readTable(path: string, table: string): TableRead {
  const stats = statSync(path);
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const columns = describeColumns(db, table);
    if (columns.length === 0) throw new Error(`The file has no table called ${table}.`);
    const keyColumn = keyColumnOf(columns);
    const order = keyColumn ? quote(keyColumn) : "rowid";
    const select = keyColumn ? "*" : "rowid AS __rowid__, *";
    const raw = db
      .prepare(`SELECT ${select} FROM ${quote(table)} ORDER BY ${order}`)
      .raw(true)
      .all() as unknown[][];
    const offset = keyColumn ? 0 : 1;
    const keyAt = keyColumn ? columns.findIndex((column) => column.name === keyColumn) : 0;
    const rows: TableRow[] = raw.map((values) => ({
      id: Number(values[keyAt]),
      values: values.slice(offset).map(cellText),
    }));
    return {
      path,
      table,
      columns,
      keyColumn,
      rows,
      fileModifiedMs: stats.mtimeMs,
      writable: isWritable(path),
    };
  } finally {
    db.close();
  }
}

/* --- Copies ----------------------------------------------------------- */

/** Hours between automatic copies of the same file. */
const BACKUP_INTERVAL_MS = 60 * 60 * 1000;
/** Copies kept per file. */
const BACKUPS_KEPT = 20;

function stem(path: string): string {
  return basename(path, extname(path));
}

function stamp(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export function backupsOf(path: string, directory: string): string[] {
  if (!existsSync(directory)) return [];
  const prefix = `${stem(path)}-`;
  return readdirSync(directory)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".sqlite"))
    .sort()
    .map((name) => join(directory, name));
}

/**
 * A consistent copy of the file, unless one was made in the last hour.
 *
 * VACUUM INTO reads the file inside a transaction, so the copy is a moment of
 * the file even if WHONET is writing to it, and a copy can be opened by WHONET
 * as it is. Returns the copy's path, made now or found.
 */
export function backupBeforeWrite(
  path: string,
  directory: string,
  now: Date = new Date(),
  force = false,
): string {
  mkdirSync(directory, { recursive: true });
  const existing = backupsOf(path, directory);
  const latest = existing.at(-1);
  if (!force && latest && now.getTime() - statSync(latest).mtimeMs < BACKUP_INTERVAL_MS) {
    return latest;
  }
  let target = join(directory, `${stem(path)}-${stamp(now)}.sqlite`);
  for (let n = 2; existsSync(target); n += 1) {
    target = join(directory, `${stem(path)}-${stamp(now)}-${n}.sqlite`);
  }
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    db.prepare("VACUUM INTO ?").run(target);
  } finally {
    db.close();
  }
  for (const old of backupsOf(path, directory).slice(0, -BACKUPS_KEPT)) {
    try {
      unlinkSync(old);
    } catch {
      // A copy that cannot be removed is a copy kept, which is harmless.
    }
  }
  return target;
}

/* --- Writing ---------------------------------------------------------- */

export interface CellEdit {
  id: number;
  column: string;
  /** What the screen showed. The cell is written only if it still holds this. */
  before: string | null;
  /** Null empties the cell. Dates arrive as YYYY-MM-DD. */
  after: string | null;
}

export interface WriteOptions {
  backupDirectory: string;
  /** Milliseconds to wait for WHONET to finish writing before refusing. */
  busyTimeoutMs?: number;
  now?: Date;
}

export interface WriteResult {
  changed: number;
  backupPath: string;
}

const DATE_SHAPES: Array<{ test: RegExp; suffix: (sample: string) => string }> = [
  { test: /^\d{4}-\d{2}-\d{2}$/, suffix: () => "" },
  { test: /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/, suffix: (sample) => sample.slice(10) },
];

/**
 * How this column already spells a date, applied to an ISO date.
 *
 * WHONET writes its dates one way and reads them back the same way, and the
 * way is a property of the file, not of this application. A column with no
 * dates in it yet gets plain YYYY-MM-DD, which is what WHONET's SQLite files
 * hold.
 */
function spellDate(db: Database.Database, table: string, column: string, iso: string): string {
  const samples = db
    .prepare(
      `SELECT ${quote(column)} AS v FROM ${quote(table)} WHERE ${quote(column)} IS NOT NULL AND ${quote(
        column,
      )} <> '' LIMIT 25`,
    )
    .all() as Array<{ v: unknown }>;
  for (const { v } of samples) {
    const sample = cellText(v);
    if (!sample) continue;
    for (const shape of DATE_SHAPES) {
      if (shape.test.test(sample)) return iso + shape.suffix(sample);
    }
  }
  return iso;
}

function isDateColumn(column: TableColumn): boolean {
  return column.declared.includes("DATE") || column.declared.includes("TIME");
}

function storedValue(
  db: Database.Database,
  table: string,
  column: TableColumn,
  value: string | null,
): string | number | null {
  if (value === null) return null;
  if (isDateColumn(column)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new Error(`${column.name} needs a date. "${value}" is not one.`);
    }
    return spellDate(db, table, column.name, value);
  }
  if (/INT/.test(column.declared) && /^-?\d+$/.test(value)) return Number(value);
  if (/REAL|FLOA|DOUB/.test(column.declared) && /^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

/** Two spellings of the same cell: a number read back as text, a date with a
 * time of midnight read back without one. */
function sameCell(current: string | null, shown: string | null): boolean {
  const a = current === "" ? null : current;
  const b = shown === "" ? null : shown;
  return a === b;
}

/** Refused before the backup copy, so a file that cannot be edited is left
 * as it was and no copy of it is made. */
function refuseReadOnly(path: string): void {
  if (!isWritable(path)) {
    throw new Error("This WHONET file is read-only on this computer, so it cannot be edited here.");
  }
}

function openForWrite(path: string, busyTimeoutMs: number): Database.Database {
  return new Database(path, { fileMustExist: true, timeout: busyTimeoutMs });
}

function explainBusy(error: unknown): never {
  const code = (error as { code?: string }).code ?? "";
  if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) {
    throw new Error(
      "WHONET is saving to this file right now. Nothing was changed. Try again in a moment.",
    );
  }
  throw error;
}

/** Write edits to cells, all of them or none. */
export function writeCells(
  path: string,
  table: string,
  edits: CellEdit[],
  options: WriteOptions,
): WriteResult {
  if (edits.length === 0) return { changed: 0, backupPath: "" };
  refuseReadOnly(path);
  const backupPath = backupBeforeWrite(path, options.backupDirectory, options.now);
  const db = openForWrite(path, options.busyTimeoutMs ?? 4000);
  try {
    const columns = describeColumns(db, table);
    const byName = new Map(columns.map((column) => [column.name, column]));
    const keyColumn = keyColumnOf(columns);
    const key = keyColumn ? quote(keyColumn) : "rowid";

    const apply = db.transaction((list: CellEdit[]) => {
      let changed = 0;
      for (const edit of list) {
        const column = byName.get(edit.column);
        if (!column) throw new Error(`The file has no column called ${edit.column}.`);
        if (column.name === keyColumn) throw new Error(`${column.name} is WHONET's own key.`);
        const found = db
          .prepare(`SELECT ${quote(column.name)} AS v FROM ${quote(table)} WHERE ${key} = ?`)
          .get(edit.id) as { v: unknown } | undefined;
        if (!found) {
          throw new WriteConflict(
            "This record is no longer in the WHONET file. It may have been deleted in WHONET.",
            edit.id,
            null,
          );
        }
        if (!sameCell(cellText(found.v), edit.before)) {
          throw new WriteConflict(
            `${column.name} was changed in WHONET since this screen read it. Nothing was saved.`,
            edit.id,
            column.name,
          );
        }
        if (sameCell(edit.before, edit.after)) continue;
        const result = db
          .prepare(`UPDATE ${quote(table)} SET ${quote(column.name)} = ? WHERE ${key} = ?`)
          .run(storedValue(db, table, column, edit.after), edit.id);
        changed += result.changes;
      }
      return changed;
    });

    try {
      return { changed: apply.immediate(edits), backupPath };
    } catch (error) {
      if (error instanceof WriteConflict) throw error;
      explainBusy(error);
    }
  } finally {
    db.close();
  }
}

/**
 * Delete whole records, only where each still holds what the screen showed.
 *
 * WHONET's Delete, with the same check every edit has: a record that changed in
 * WHONET since it was read is not deleted, because the person decided about
 * the record they saw.
 */
export function deleteRows(
  path: string,
  table: string,
  rows: Array<{ id: number; expected: Record<string, string | null> }>,
  options: WriteOptions,
): WriteResult {
  if (rows.length === 0) return { changed: 0, backupPath: "" };
  refuseReadOnly(path);
  const backupPath = backupBeforeWrite(path, options.backupDirectory, options.now, true);
  const db = openForWrite(path, options.busyTimeoutMs ?? 4000);
  try {
    const columns = describeColumns(db, table);
    const keyColumn = keyColumnOf(columns);
    const key = keyColumn ? quote(keyColumn) : "rowid";

    const apply = db.transaction((list: typeof rows) => {
      let changed = 0;
      for (const row of list) {
        const found = db.prepare(`SELECT * FROM ${quote(table)} WHERE ${key} = ?`).get(row.id) as
          | Record<string, unknown>
          | undefined;
        if (!found) continue;
        const differs = columns.some(
          (column) =>
            column.name !== keyColumn &&
            column.name in row.expected &&
            !sameCell(cellText(found[column.name]), row.expected[column.name] ?? null),
        );
        if (differs || columns.some((column) => column.name !== keyColumn && !(column.name in row.expected))) {
          throw new WriteConflict(
            "This record was changed in WHONET since this screen read it, so it was not deleted.",
            row.id,
            null,
          );
        }
        changed += db.prepare(`DELETE FROM ${quote(table)} WHERE ${key} = ?`).run(row.id).changes;
      }
      return changed;
    });

    try {
      return { changed: apply.immediate(rows), backupPath };
    } catch (error) {
      if (error instanceof WriteConflict) throw error;
      explainBusy(error);
    }
  } finally {
    db.close();
  }
}

/* --- Labels ----------------------------------------------------------- */

/**
 * WHONET's own names for its standard fields, as its View database heads them.
 *
 * A field WHONET does not name — one a laboratory added to its configuration,
 * such as WARD_TYPE — is headed by its code, exactly as WHONET heads it, and
 * so are the antimicrobial columns.
 */
export const WHONET_FIELD_LABELS: Record<string, string> = {
  PATIENT_ID: "Identification number",
  LAST_NAME: "Last name",
  FIRST_NAME: "First name",
  SEX: "Sex",
  DATE_BIRTH: "Date of birth",
  AGE: "Age",
  AGE_GRP: "Age category",
  ORIGIN: "Origin",
  LABORATORY: "Laboratory",
  DEPARTMENT: "Department",
  LOCATION: "Location",
  LOC_TYPE: "Location type",
  DATE_ADMIS: "Date of admission",
  NOSOCOMIAL: "Nosocomial",
  DIAGNOSIS: "Diagnosis",
  SPEC_NUM: "Specimen number",
  SPEC_DATE: "Specimen date",
  SPEC_TYPE: "Specimen type",
  SPEC_CODE: "Specimen type (Numeric)",
  SPEC_REAS: "Reason",
  DATE_DATA: "Date of data entry",
  ORGANISM: "Organism",
  ORG_TYPE: "Organism type",
  SEROTYPE: "Serotype",
  BETA_LACT: "Beta-lactamase",
  ESBL: "ESBL",
  CARBAPENEM: "Carbapenemase",
  MRSA_SCRN: "MRSA screening test",
  INDUC_CLI: "Inducible clindamycin resistance",
  COMMENT: "Comment",
};

/** WHONET's View database leads with these, then follows the file's order. */
const LEAD_FIELDS = ["PATIENT_ID", "SPEC_NUM", "ORGANISM", "SPEC_TYPE"];

/** Columns in the order WHONET's View database shows them. The key is left out:
 * WHONET does not show it either. */
export function viewOrder(columns: TableColumn[], keyColumn: string | null): number[] {
  const indexes = columns.map((_, i) => i).filter((i) => columns[i]!.name !== keyColumn);
  const lead: number[] = [];
  for (const field of LEAD_FIELDS) {
    const at = indexes.find((i) => columns[i]!.name.toUpperCase() === field);
    if (at !== undefined) lead.push(at);
  }
  return [...lead, ...indexes.filter((i) => !lead.includes(i))];
}
