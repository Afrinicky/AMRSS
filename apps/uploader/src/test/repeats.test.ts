/**
 * An isolate WHONET holds twice, and what the uploader counts and sends.
 *
 * Reproduces what a laboratory with two WHONET files saw: the same three
 * results uploaded on every run, "uploaded today" climbing past what WHONET
 * holds, and the platform's count below both. The cause was an isolate held
 * in both files with different readings. Every copy was sent, the sent ledger
 * kept whichever went last, and the next run took the other copy for a
 * correction — for ever.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import Database from "better-sqlite3";

import { applyCorrections, emptyCorrections } from "../core/corrections";
import { deriveLinkageKeys } from "../core/deidentify";
import { batchIdentifiers, buildBatch, countWaiting } from "../core/payload";
import {
  distinctUploadable,
  isolateCounts,
  uploadableRecords,
  validate,
} from "../core/validation";
import { detectProfile, readDatasets, toSourceIsolates } from "../core/whonet";

const workspace = mkdtempSync(join(tmpdir(), "amrss-repeats-"));
after(() => rmSync(workspace, { recursive: true, force: true }));

const NOW = new Date("2026-12-18T12:00:00Z");
const SALT = Buffer.alloc(32, 7);

type Row = Record<string, string | null>;

function file(name: string, rows: Row[], modified: Date): string {
  const path = join(workspace, name);
  const db = new Database(path);
  db.exec(`
    CREATE TABLE Isolates (
      ROW_IDX INTEGER PRIMARY KEY AUTOINCREMENT,
      PATIENT_ID TEXT, LAST_NAME TEXT, FIRST_NAME TEXT, SEX TEXT, AGE TEXT,
      WARD TEXT, WARD_TYPE TEXT, DEPARTMENT TEXT,
      SPEC_NUM TEXT, SPEC_DATE TEXT, DATE_DATA TEXT, SPEC_TYPE TEXT, SPEC_CODE TEXT,
      ORGANISM TEXT, ORG_TYPE TEXT, CIP_ND5 TEXT, GEN_ND10 TEXT
    )
  `);
  const insert = db.prepare(`
    INSERT INTO Isolates (PATIENT_ID, LAST_NAME, FIRST_NAME, SEX, AGE, WARD, WARD_TYPE,
      DEPARTMENT, SPEC_NUM, SPEC_DATE, DATE_DATA, SPEC_TYPE, SPEC_CODE, ORGANISM, ORG_TYPE,
      CIP_ND5, GEN_ND10)
    VALUES (@PATIENT_ID, 'PATIENT', 'A', 'f', '34', '4e', 'out', 'opd', @SPEC_NUM, @SPEC_DATE,
      @SPEC_DATE, 'ur', '11', @ORGANISM, '-', @CIP_ND5, @GEN_ND10)
  `);
  for (const row of rows) {
    insert.run({ PATIENT_ID: null, SPEC_NUM: null, SPEC_DATE: null, ORGANISM: "eco", CIP_ND5: null, GEN_ND10: null, ...row });
  }
  db.close();
  utimesSync(path, modified, modified);
  return path;
}

// The older file holds two isolates; the newer one repeats both — one exactly,
// one with a different reading — and adds one of its own.
const older = file(
  "WHO-LAB-2025.sqlite",
  [
    { PATIENT_ID: "AAG2725", SPEC_NUM: "2504001753", SPEC_DATE: "2025-04-15", CIP_ND5: "30" },
    { PATIENT_ID: "AAL9893", SPEC_NUM: "2512002866", SPEC_DATE: "2025-12-06", CIP_ND5: "12", GEN_ND10: "20" },
  ],
  new Date("2026-01-02T00:00:00Z"),
);
const newer = file(
  "WHO-LAB-2026.sqlite",
  [
    { PATIENT_ID: "AAL9893", SPEC_NUM: "2512002866", SPEC_DATE: "2025-12-06", CIP_ND5: "12", GEN_ND10: "20" },
    { PATIENT_ID: "AAG2725", SPEC_NUM: "2504001753", SPEC_DATE: "2025-04-15", CIP_ND5: "14" },
    { PATIENT_ID: "AAM0260", SPEC_NUM: "2601000416", SPEC_DATE: "2026-01-05", CIP_ND5: "25" },
  ],
  new Date("2026-12-18T09:00:00Z"),
);

function read() {
  const profile = detectProfile(older).profile!;
  const applied = applyCorrections(readDatasets([older, newer], profile), emptyCorrections());
  const report = validate(applied, { now: NOW });
  return { applied, report, profile };
}

/** Upload the way the main process does, against a ledger kept between runs. */
async function run(
  sources: ReturnType<typeof toSourceIsolates>,
  ledger: Map<string, string>,
): Promise<number> {
  const linkageKeys = await deriveLinkageKeys(batchIdentifiers(sources), SALT);
  try {
    const batch = buildBatch("LAB", sources, {
      salt: SALT,
      facilityCode: "LAB",
      fungalOrganismCodes: new Set(),
      linkageKeys,
      alreadySent: new Set(ledger.keys()),
      sentContent: ledger,
    });
    // Last line wins, exactly as `readSentContent` reads the ledger file.
    for (const record of batch.records) ledger.set(record.hash, record.content);
    return batch.summary.isolateCount;
  } catch (error) {
    if (/Nothing new to send/.test((error as Error).message)) return 0;
    throw error;
  }
}

test("five rows in two files are three isolates", () => {
  const { applied, report } = read();
  const counts = isolateCounts(applied, report);
  assert.equal(counts.rows, 5);
  assert.equal(counts.isolates, 3);
  assert.equal(counts.repeatedRows, 2);
  assert.equal(counts.conflicting, 1);
  assert.equal(counts.ready + counts.keptHere, counts.isolates);
});

test("each isolate is sent once, and nothing is sent again", async () => {
  const { applied, report, profile } = read();
  const sources = toSourceIsolates(distinctUploadable(applied, report), profile);
  const ledger = new Map<string, string>();

  assert.equal(await run(sources, ledger), 3);
  for (let again = 0; again < 5; again += 1) {
    assert.equal(await run(sources, ledger), 0, `run ${again + 2} sent something`);
  }
});

test("the copy sent is the one in the file with the most current data", async () => {
  const { applied, report } = read();
  const kept = distinctUploadable(applied, report).find(
    (record) => record.patientIdentifier === "AAG2725",
  )!;
  assert.match(kept.key, /^WHO-LAB-2026\.sqlite#/);
  assert.equal(kept.readings.find((reading) => reading.column === "CIP_ND5")?.raw, "14");
});

test("even handed every copy, a batch settles instead of alternating", async () => {
  // The guarantee behind the collapse: before it existed, this sent one of
  // the two disagreeing copies on every run.
  const { applied, report, profile } = read();
  const sources = toSourceIsolates(uploadableRecords(applied, report), profile);
  const ledger = new Map<string, string>();

  assert.equal(await run(sources, ledger), 3);
  for (let again = 0; again < 5; again += 1) {
    assert.equal(await run(sources, ledger), 0, `run ${again + 2} sent something`);
  }
});

test("the waiting figure agrees with what is sent", async () => {
  const { applied, report, profile } = read();
  const sources = toSourceIsolates(distinctUploadable(applied, report), profile);
  const ledger = new Map<string, string>();
  const linkageKeys = await deriveLinkageKeys(batchIdentifiers(sources), SALT);
  const options = {
    known: linkageKeys,
    deidentification: { salt: Buffer.alloc(0), facilityCode: "LAB", fungalOrganismCodes: new Set<string>() },
  };

  assert.equal(countWaiting(sources, { ...options, sent: new Set(), sentContent: ledger }).total, 3);
  await run(sources, ledger);
  const after = countWaiting(sources, { ...options, sent: new Set(ledger.keys()), sentContent: ledger });
  assert.equal(after.total, 0);
  assert.equal(after.alreadySent, 3);
});

test("the repeat is flagged on the copy that is not counted, naming the one that is", () => {
  const { report } = read();
  const repeats = report.issues.filter((issue) => issue.code === "duplicate_record");
  assert.equal(repeats.length, 2);
  for (const issue of repeats) {
    assert.ok(!issue.rowKey.startsWith("WHO-LAB-2026.sqlite#"), "the newer file's copy is the one counted");
    assert.match(issue.message, /of WHO-LAB-2026\.sqlite/);
  }
  const conflicting = repeats.find((issue) => /different results/.test(issue.message));
  assert.ok(conflicting, "the disagreeing pair is called out");
});

test("editing last year's file does not change which copy is counted", async () => {
  // The database view writes into whichever file a record is in. A fix to one
  // row of the older file makes it the file written last; the isolates both
  // files hold must still be counted from the newer file's copies, or every
  // one whose copies differ goes up again as a correction.
  const { applied, report, profile } = read();
  const sources = toSourceIsolates(distinctUploadable(applied, report), profile);
  const ledger = new Map<string, string>();
  await run(sources, ledger);

  const later = new Date("2026-12-18T11:00:00Z");
  utimesSync(older, later, later);
  try {
    const again = read();
    const kept = distinctUploadable(again.applied, again.report).find(
      (record) => record.patientIdentifier === "AAG2725",
    )!;
    assert.match(kept.key, /^WHO-LAB-2026\.sqlite#/);
    const resend = toSourceIsolates(distinctUploadable(again.applied, again.report), again.profile);
    assert.equal(await run(resend, ledger), 0, "nothing goes up again");
  } finally {
    const before = new Date("2026-01-02T00:00:00Z");
    utimesSync(older, before, before);
  }
});
