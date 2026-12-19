/**
 * The database view's file access: every row in WHONET's order, and edits that
 * reach the file only when it is safe to write them.
 */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import Database from "better-sqlite3";

import {
  WriteConflict,
  backupBeforeWrite,
  backupsOf,
  deleteRows,
  readTable,
  viewOrder,
  writeCells,
} from "../core/whonet-table";

const workspace = mkdtempSync(join(tmpdir(), "amrss-table-"));
after(() => rmSync(workspace, { recursive: true, force: true }));

let serial = 0;

/** A file shaped like WHONET's: its schema, its key, its date columns. */
function whonetFile(rows: Array<Record<string, string | null>>): string {
  serial += 1;
  const path = join(workspace, `WHO-TEST-${serial}.sqlite`);
  const db = new Database(path);
  db.exec(`
    CREATE TABLE [Isolates] ([ROW_IDX] INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT UNIQUE,
      [PATIENT_ID] TEXT NULL, [SPEC_NUM] TEXT NULL, [SPEC_TYPE] TEXT NULL,
      [FIRST_NAME] TEXT NULL, [SEX] TEXT NULL, [AGE] TEXT NULL, [SPEC_DATE] DATE NULL,
      [DATE_DATA] DATE NULL, [ORGANISM] TEXT NULL, [CIP_ND5] TEXT NULL)
  `);
  const insert = db.prepare(`INSERT INTO Isolates (PATIENT_ID, SPEC_NUM, SPEC_TYPE, FIRST_NAME,
    SEX, AGE, SPEC_DATE, DATE_DATA, ORGANISM, CIP_ND5) VALUES (@PATIENT_ID, @SPEC_NUM, @SPEC_TYPE,
    @FIRST_NAME, @SEX, @AGE, @SPEC_DATE, @DATE_DATA, @ORGANISM, @CIP_ND5)`);
  for (const row of rows) {
    insert.run({
      PATIENT_ID: null, SPEC_NUM: null, SPEC_TYPE: "ur", FIRST_NAME: null, SEX: "f", AGE: "30",
      SPEC_DATE: "2026-01-05", DATE_DATA: "2026-01-06", ORGANISM: "eco", CIP_ND5: "20", ...row,
    });
  }
  db.close();
  return path;
}

const backups = () => join(workspace, `backups-${serial}`);

test("every row is read, in WHONET's order, including rows with no organism", () => {
  const path = whonetFile([
    { PATIENT_ID: "A1" },
    { PATIENT_ID: "A2", ORGANISM: "xxx", CIP_ND5: null },
    { PATIENT_ID: null, ORGANISM: null },
    { PATIENT_ID: "A4" },
  ]);
  // Delete and re-add, as WHONET does: the key has a gap and the order is
  // still the order of the key.
  const db = new Database(path);
  db.prepare("DELETE FROM Isolates WHERE ROW_IDX = 2").run();
  db.prepare("INSERT INTO Isolates (PATIENT_ID) VALUES ('A5')").run();
  db.close();

  const read = readTable(path, "Isolates");
  assert.equal(read.keyColumn, "ROW_IDX");
  assert.deepEqual(read.rows.map((row) => row.id), [1, 3, 4, 5]);
  const patient = read.columns.findIndex((column) => column.name === "PATIENT_ID");
  assert.deepEqual(read.rows.map((row) => row.values[patient]), ["A1", null, "A4", "A5"]);
  assert.equal(read.writable, true);
});

test("WHONET's column order: identification, specimen, organism, specimen type first", () => {
  const read = readTable(whonetFile([{}]), "Isolates");
  const names = viewOrder(read.columns, read.keyColumn).map((i) => read.columns[i]!.name);
  assert.deepEqual(names.slice(0, 4), ["PATIENT_ID", "SPEC_NUM", "ORGANISM", "SPEC_TYPE"]);
  assert.ok(!names.includes("ROW_IDX"));
  assert.equal(names.length, read.columns.length - 1);
});

test("an edit reaches the file, after a copy of the file is made", () => {
  const path = whonetFile([{ PATIENT_ID: "A1", CIP_ND5: "20" }]);
  const result = writeCells(
    path,
    "Isolates",
    [{ id: 1, column: "CIP_ND5", before: "20", after: "25" }],
    { backupDirectory: backups() },
  );
  assert.equal(result.changed, 1);
  assert.ok(existsSync(result.backupPath));
  const copy = new Database(result.backupPath, { readonly: true });
  assert.equal((copy.prepare("SELECT CIP_ND5 FROM Isolates").get() as { CIP_ND5: string }).CIP_ND5, "20");
  copy.close();
  const read = readTable(path, "Isolates");
  const at = read.columns.findIndex((column) => column.name === "CIP_ND5");
  assert.equal(read.rows[0]!.values[at], "25");
});

test("a cell changed in WHONET since it was read is not overwritten, and nothing else is", () => {
  const path = whonetFile([{ PATIENT_ID: "A1", CIP_ND5: "20", AGE: "30" }]);
  const other = new Database(path);
  other.prepare("UPDATE Isolates SET CIP_ND5 = '18' WHERE ROW_IDX = 1").run();
  other.close();
  assert.throws(
    () =>
      writeCells(
        path,
        "Isolates",
        [
          { id: 1, column: "AGE", before: "30", after: "31" },
          { id: 1, column: "CIP_ND5", before: "20", after: "25" },
        ],
        { backupDirectory: backups() },
      ),
    WriteConflict,
  );
  const db = new Database(path, { readonly: true });
  const row = db.prepare("SELECT AGE, CIP_ND5 FROM Isolates").get() as { AGE: string; CIP_ND5: string };
  db.close();
  assert.deepEqual(row, { AGE: "30", CIP_ND5: "18" });
});

test("while WHONET holds the write lock, nothing is written and the reason is given", () => {
  const path = whonetFile([{ PATIENT_ID: "A1" }]);
  const whonet = new Database(path);
  whonet.prepare("BEGIN IMMEDIATE").run();
  try {
    assert.throws(
      () =>
        writeCells(path, "Isolates", [{ id: 1, column: "SEX", before: "f", after: "m" }], {
          backupDirectory: backups(),
          busyTimeoutMs: 50,
        }),
      /WHONET is saving to this file/,
    );
  } finally {
    whonet.prepare("ROLLBACK").run();
    whonet.close();
  }
  const read = readTable(path, "Isolates");
  assert.equal(read.rows[0]!.values[read.columns.findIndex((c) => c.name === "SEX")], "f");
});

test("a reader holding the file open, as WHONET's grid does, does not stop an edit", () => {
  const path = whonetFile([{ PATIENT_ID: "A1" }]);
  const whonet = new Database(path, { readonly: true });
  whonet.prepare("SELECT * FROM Isolates").all();
  try {
    const result = writeCells(path, "Isolates", [{ id: 1, column: "SEX", before: "f", after: "m" }], {
      backupDirectory: backups(),
    });
    assert.equal(result.changed, 1);
    assert.equal((whonet.prepare("SELECT SEX FROM Isolates").get() as { SEX: string }).SEX, "m");
  } finally {
    whonet.close();
  }
});

test("a date is stored the way the column already spells dates", () => {
  const path = whonetFile([
    { PATIENT_ID: "A1", SPEC_DATE: "2026-01-05 00:00:00" },
    { PATIENT_ID: "A2", SPEC_DATE: "1945-09-13 00:00:00" },
  ]);
  writeCells(path, "Isolates", [{ id: 2, column: "SPEC_DATE", before: "1945-09-13 00:00:00", after: "2025-09-13" }], {
    backupDirectory: backups(),
  });
  const db = new Database(path, { readonly: true });
  const value = (db.prepare("SELECT SPEC_DATE FROM Isolates WHERE ROW_IDX = 2").get() as { SPEC_DATE: string })
    .SPEC_DATE;
  db.close();
  assert.equal(value, "2025-09-13 00:00:00");

  assert.throws(
    () =>
      writeCells(path, "Isolates", [{ id: 1, column: "SPEC_DATE", before: "2026-01-05 00:00:00", after: "13/9/2025" }], {
        backupDirectory: backups(),
      }),
    /needs a date/,
  );
});

test("the key cannot be edited, and an unknown column is refused", () => {
  const path = whonetFile([{ PATIENT_ID: "A1" }]);
  assert.throws(
    () => writeCells(path, "Isolates", [{ id: 1, column: "ROW_IDX", before: "1", after: "9" }], { backupDirectory: backups() }),
    /WHONET's own key/,
  );
  assert.throws(
    () => writeCells(path, "Isolates", [{ id: 1, column: "NOPE", before: null, after: "x" }], { backupDirectory: backups() }),
    /no column called NOPE/,
  );
});

test("delete removes only a record that still holds what was shown", () => {
  const path = whonetFile([{ PATIENT_ID: "A1" }, { PATIENT_ID: "A2" }]);
  const read = readTable(path, "Isolates");
  const [first, second] = read.rows;
  const other = new Database(path);
  other.prepare("UPDATE Isolates SET AGE = '44' WHERE ROW_IDX = 2").run();
  other.close();

  const expect = (row: typeof first) => ({
    id: row!.id,
    expected: Object.fromEntries(read.columns.map((column, i) => [column.name, row!.values[i] ?? null])),
  });
  assert.throws(() => deleteRows(path, "Isolates", [expect(second)], { backupDirectory: backups() }), WriteConflict);
  const result = deleteRows(path, "Isolates", [expect(first)], { backupDirectory: backups() });
  assert.equal(result.changed, 1);
  assert.deepEqual(readTable(path, "Isolates").rows.map((row) => row.id), [2]);
});

test("copies: one an hour unless forced, and only the latest twenty kept", () => {
  const path = whonetFile([{ PATIENT_ID: "A1" }]);
  const directory = backups();
  const start = new Date("2026-12-18T08:00:00");
  const first = backupBeforeWrite(path, directory, start);
  assert.equal(backupBeforeWrite(path, directory, new Date(start.getTime() + 60_000)), first);
  for (let i = 1; i <= 24; i += 1) {
    backupBeforeWrite(path, directory, new Date(start.getTime() + i * 1000), true);
  }
  assert.equal(backupsOf(path, directory).length, 20);
});

test("a read-only file is reported as such and is not written", { skip: process.getuid?.() === 0 }, () => {
  const path = whonetFile([{ PATIENT_ID: "A1" }]);
  chmodSync(path, 0o444);
  try {
    assert.equal(readTable(path, "Isolates").writable, false);
    const directory = backups();
    assert.throws(
      () => writeCells(path, "Isolates", [{ id: 1, column: "SEX", before: "f", after: "m" }], { backupDirectory: directory }),
      /read-only/,
    );
    assert.throws(() => deleteRows(path, "Isolates", [{ id: 1, expected: { SEX: "f" } }], { backupDirectory: directory }), /read-only/);
    assert.deepEqual(existsSync(directory) ? readdirSync(directory) : [], [], "no copy is made of a file that cannot be edited");
  } finally {
    chmodSync(path, 0o644);
  }
});
