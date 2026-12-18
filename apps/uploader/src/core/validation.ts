/**
 * The gate every batch passes through before it can be sent.
 *
 * A surveillance record with no site of collection is not a record with a gap —
 * it is a record that cannot enter an antibiogram, be attributed to a syndrome,
 * or be compared with anything. Sending it and discovering that at the regional
 * end means a correction round trip through people who never saw the specimen.
 * So the check happens here, at the bench, while the person who ran the culture
 * is still the one looking at it.
 *
 * Findings come in two strengths, and the distinction is the whole design:
 *
 * - **Blocking** — the record cannot be interpreted without this. The upload
 *   does not proceed while any remain. Fix it in the uploader (a correction),
 *   fix it in WHONET, or exclude the row deliberately.
 * - **Advisory** — the record is usable but poorer. Counted, shown, never a
 *   barrier. An age nobody recorded is a real gap in a real laboratory, and
 *   refusing the whole batch over it would teach people to invent ages.
 *
 * Every blocking finding names a field a facility can actually change, and
 * carries a suggested value wherever the file itself supplies one.
 */

import {
  lookupAntibiotic,
  lookupOrganism,
  lookupSpecimen,
  isNoOrganism,
} from "./dictionary";
import type { AppliedDataset, AppliedRecord, CorrectableField } from "./corrections";
import { collapseRepeats, newestCopyFirst, sourceOfKey } from "./identity";
import {
  BreakpointIndex,
  MAX_PLAUSIBLE_ZONE_MM,
  MIN_PLAUSIBLE_ZONE_MM,
  interpretReading,
} from "./interpret";

export type Severity = "blocking" | "advisory";

export interface ValidationIssue {
  rowKey: string;
  rowIndex: number;
  severity: Severity;
  code: IssueCode;
  /** The field to correct, where the finding names one. */
  field: CorrectableField | null;
  message: string;
  /** The WHONET column a result-level finding is about, so the queue can point
   * at the cell rather than at the isolate. Null for row-level findings. */
  readingColumn: string | null;
  /** What the file holds now, for the queue's before/after. */
  currentValue: string | null;
  /** A value the file itself justifies — never an invented one. */
  suggestion: { value: string; rationale: string } | null;
}

/**
 * Enough of a flagged row to find it again.
 *
 * A finding that says only "row 103" is a finding nobody can act on: WHONET's
 * row ordinal is not what a laboratory searches by, and with several year files
 * open it is not even unique on its own. These are the facts someone takes back
 * to the request form — the specimen number first, because that is what is
 * written on the plate.
 */
export interface FlaggedRecord {
  rowKey: string;
  rowIndex: number;
  patientIdentifier: string | null;
  specimenNumber: string | null;
  specimenDate: string | null;
  organismCode: string | null;
  specimenTypeCode: string | null;
  blocking: number;
  advisory: number;
}

export type IssueCode =
  | "missing_patient_identifier"
  | "missing_specimen_date"
  | "specimen_date_in_future"
  | "specimen_date_implausible"
  | "specimen_date_from_entry_column"
  | "missing_specimen_type"
  | "unknown_specimen_type"
  | "missing_organism"
  | "unknown_organism"
  | "unknown_antibiotic"
  | "implausible_zone"
  | "unreadable_result"
  | "missing_sex"
  | "missing_age"
  | "missing_care_setting"
  | "duplicate_record"
  | "no_susceptibility_results"
  | "category_conflicts_with_breakpoints";

export interface ValidationOptions {
  /** Specimens dated before this are typing errors, not history. Defaults to
   * five years back — long enough for a genuine backlog entry, short enough to
   * catch a year typed as 1945, which both validation exports contained. */
  earliestPlausibleDate?: Date;
  now?: Date;
  /** Learned from the file: numeric specimen code to specimen type. */
  specimenCodeMap?: Record<string, string>;
  breakpoints?: BreakpointIndex;
}

export interface ValidationReport {
  issues: ValidationIssue[];
  blocking: number;
  advisory: number;
  /** Rows carrying at least one blocking finding. */
  blockedRowKeys: string[];
  /** Every row carrying any finding, with the facts that identify it. */
  flagged: FlaggedRecord[];
  recordsExamined: number;
  recordsReady: number;
  byCode: Array<{ code: IssueCode; severity: Severity; count: number; rows: number }>;
  /** True when nothing blocks the upload. Advisory findings may remain. */
  clearedToUpload: boolean;
  checkedAt: string;
}

const LABELS: Record<IssueCode, { severity: Severity; field: CorrectableField | null }> = {
  missing_patient_identifier: { severity: "blocking", field: "patientIdentifier" },
  missing_specimen_date: { severity: "blocking", field: "specimenDate" },
  specimen_date_in_future: { severity: "blocking", field: "specimenDate" },
  specimen_date_implausible: { severity: "blocking", field: "specimenDate" },
  specimen_date_from_entry_column: { severity: "advisory", field: "specimenDate" },
  missing_specimen_type: { severity: "blocking", field: "specimenTypeCode" },
  unknown_specimen_type: { severity: "blocking", field: "specimenTypeCode" },
  missing_organism: { severity: "blocking", field: "organismCode" },
  unknown_organism: { severity: "blocking", field: "organismCode" },
  unknown_antibiotic: { severity: "advisory", field: null },
  implausible_zone: { severity: "blocking", field: null },
  unreadable_result: { severity: "advisory", field: null },
  missing_sex: { severity: "advisory", field: "sex" },
  missing_age: { severity: "advisory", field: "ageYears" },
  missing_care_setting: { severity: "advisory", field: "careSettingRaw" },
  duplicate_record: { severity: "advisory", field: null },
  no_susceptibility_results: { severity: "advisory", field: null },
  category_conflicts_with_breakpoints: { severity: "advisory", field: null },
};

/** One-line explanations, shown in the queue. Written for a laboratory
 * scientist, not for a developer: each says what is wrong and what fixes it. */
export const ISSUE_TITLES: Record<IssueCode, string> = {
  missing_patient_identifier:
    "No patient identifier. Repeat isolates from this patient cannot be linked, so the isolate cannot be counted.",
  missing_specimen_date: "No specimen date in either the specimen or the data-entry column.",
  specimen_date_in_future: "The specimen date is in the future.",
  specimen_date_implausible: "The specimen date is far older than this surveillance period.",
  specimen_date_from_entry_column:
    "The specimen date is blank; the data-entry date was used instead.",
  missing_specimen_type: "No site of collection. The isolate cannot be attributed to a syndrome.",
  unknown_specimen_type: "The specimen code is not in the AMRSS dictionary.",
  missing_organism: "No organism recorded on a row that carries susceptibility results.",
  unknown_organism: "The organism code is not in the AMRSS dictionary.",
  unknown_antibiotic: "An antimicrobial column is not in the AMRSS dictionary.",
  implausible_zone: "A zone diameter is outside the range a disk test can produce.",
  unreadable_result: "A susceptibility cell holds neither a category nor a measurement.",
  missing_sex: "Sex not recorded. The isolate uploads as unknown.",
  missing_age: "Age not recorded. The isolate uploads in the unknown age band.",
  missing_care_setting: "Inpatient or outpatient not recorded. The isolate uploads as unknown.",
  duplicate_record: "Another row carries the same patient, specimen number, date and organism.",
  no_susceptibility_results: "The isolate has no susceptibility results.",
  category_conflicts_with_breakpoints:
    "The recorded category differs from what the breakpoint table gives for the measurement.",
};

/** How each check reports what it found. */
type AddIssue = (
  code: IssueCode,
  currentValue: string | null,
  suggestion?: ValidationIssue["suggestion"],
  message?: string,
  readingColumn?: string | null,
) => void;

export function validate(
  dataset: AppliedDataset,
  options: ValidationOptions = {},
): ValidationReport {
  const now = options.now ?? new Date();
  const earliest =
    options.earliestPlausibleDate ??
    new Date(Date.UTC(now.getUTCFullYear() - 5, now.getUTCMonth(), now.getUTCDate()));
  const specimenCodeMap = options.specimenCodeMap ?? dataset.specimenCodeMap;
  const breakpoints = options.breakpoints;

  const issues: ValidationIssue[] = [];
  const flagged = new Map<string, AppliedRecord>();

  for (const record of dataset.records) {
    const add = (
      code: IssueCode,
      currentValue: string | null,
      suggestion: ValidationIssue["suggestion"] = null,
      messageOverride?: string,
      readingColumn: string | null = null,
    ): void => {
      flagged.set(record.key, record);
      issues.push({
        rowKey: record.key,
        rowIndex: record.rowIndex,
        severity: LABELS[code].severity,
        code,
        field: LABELS[code].field,
        message: messageOverride ?? ISSUE_TITLES[code],
        readingColumn,
        currentValue,
        suggestion,
      });
    };

    if (!record.patientIdentifier) add("missing_patient_identifier", null);

    checkDate(record, now, earliest, add);
    checkSpecimen(record, specimenCodeMap, add);
    checkOrganism(record, add);
    checkDemographics(record, add);
    checkReadings(record, breakpoints, add);
  }

  // Repeats last, because which copy counts depends on the rest: a copy that
  // can upload is preferred to one held back, and among those the same rule
  // the upload applies (see identity.ts), so the row this names as counted is
  // the row that is sent.
  const blocked = new Set(
    issues.filter((issue) => issue.severity === "blocking").map((issue) => issue.rowKey),
  );
  const newest = newestCopyFirst<AppliedRecord>(dataset.sources);
  const { repeats } = collapseRepeats(dataset.records, (record) => [
    blocked.has(record.key) ? 0 : 1,
    ...newest(record),
  ]);
  for (const group of repeats) {
    const where = describeRow(group.kept, dataset.sources);
    for (const other of group.others) {
      flagged.set(other.key, other);
      issues.push({
        rowKey: other.key,
        rowIndex: other.rowIndex,
        severity: LABELS.duplicate_record.severity,
        code: "duplicate_record",
        field: LABELS.duplicate_record.field,
        message: group.differ
          ? `The same isolate as ${where}, with different results. Only ${where} is counted and uploaded. Correct or delete the copy that is wrong in WHONET.`
          : `The same isolate as ${where}. Counted once, from that row.`,
        readingColumn: null,
        currentValue: group.identity,
        suggestion: null,
      });
    }
  }

  return summarise(issues, dataset.records.length, flagged);
}

/** "row 12 of WHO-SECH-2026.sqlite", or just "row 12" with only one file. */
function describeRow(record: AppliedRecord, sources: AppliedDataset["sources"]): string {
  const readable = sources.filter((source) => source.problem === null);
  if (readable.length <= 1) return `row ${record.rowIndex}`;
  const source = sourceOfKey(record.key, sources);
  return source ? `row ${record.rowIndex} of ${source.label}` : `row ${record.rowIndex}`;
}

function checkDate(
  record: AppliedRecord,
  now: Date,
  earliest: Date,
  add: AddIssue,
): void {
  if (!record.specimenDate) {
    add(
      "missing_specimen_date",
      null,
      record.dateEntered
        ? {
            value: record.dateEntered.toISOString().slice(0, 10),
            rationale: "the data-entry date recorded on this row",
          }
        : null,
    );
    return;
  }

  const iso = record.specimenDate.toISOString().slice(0, 10);
  if (record.specimenDate.getTime() > now.getTime()) {
    add("specimen_date_in_future", iso, suggestFromEntryDate(record));
  } else if (record.specimenDate.getTime() < earliest.getTime()) {
    add("specimen_date_implausible", iso, suggestFromEntryDate(record));
  } else if (record.specimenDateSource === "entry") {
    add("specimen_date_from_entry_column", iso);
  }
}

/**
 * The repair a mistyped year usually needs.
 *
 * Both validation exports contained specimens dated a year earlier than every
 * other field on the row — a January habit, typing the old year. Where the
 * data-entry date is plausible and the specimen date is not, the entry date is
 * the honest candidate, and it is offered as a suggestion for a person to
 * accept, never applied on its own.
 */
function suggestFromEntryDate(record: AppliedRecord): ValidationIssue["suggestion"] {
  if (!record.dateEntered) return null;
  return {
    value: record.dateEntered.toISOString().slice(0, 10),
    rationale: "the data-entry date recorded on this row",
  };
}

function checkSpecimen(
  record: AppliedRecord,
  specimenCodeMap: Record<string, string>,
  add: AddIssue,
): void {
  const code = record.specimenTypeCode;
  if (!code) {
    const numeric = record.specimenNumericCode?.trim();
    const learned = numeric ? specimenCodeMap[numeric] : undefined;
    add(
      "missing_specimen_type",
      null,
      learned
        ? {
            value: learned,
            rationale: `every other row in this file with specimen code ${numeric} is ${learned}`,
          }
        : null,
    );
    return;
  }

  if (!lookupSpecimen(code)) {
    add(
      "unknown_specimen_type",
      code,
      null,
      `${ISSUE_TITLES.unknown_specimen_type} Map "${code}" to a dictionary specimen type in Settings → Code mapping, or correct the row.`,
    );
  }
}

function checkOrganism(
  record: AppliedRecord,
  add: AddIssue,
): void {
  const code = record.organismCode;
  if (!code || isNoOrganism(code)) {
    if (record.readings.length > 0) add("missing_organism", code);
    return;
  }
  if (!lookupOrganism(code)) {
    add(
      "unknown_organism",
      code,
      null,
      `${ISSUE_TITLES.unknown_organism} Map "${code}" to a dictionary organism in Settings → Code mapping, or correct the row.`,
    );
  }
  if (record.readings.length === 0) add("no_susceptibility_results", code);
}

function checkDemographics(
  record: AppliedRecord,
  add: AddIssue,
): void {
  if (!record.sex) add("missing_sex", null);
  if (record.ageYears === null && !record.dateOfBirth) add("missing_age", null);
  if (record.careSetting === "unknown") add("missing_care_setting", record.careSettingRaw);
}

function checkReadings(
  record: AppliedRecord,
  breakpoints: BreakpointIndex | undefined,
  add: AddIssue,
): void {
  for (const reading of record.readings) {
    if (!lookupAntibiotic(reading.canonicalCode)) {
      add(
        "unknown_antibiotic",
        reading.canonicalCode,
        null,
        `Column ${reading.column} names an antimicrobial (${reading.canonicalCode}) that is not in the AMRSS dictionary. Its results will not be counted until it is mapped.`,
        reading.column,
      );
      continue;
    }

    if (
      reading.method === "disk_diffusion" &&
      reading.zoneDiameterMm !== null &&
      (reading.zoneDiameterMm < MIN_PLAUSIBLE_ZONE_MM ||
        reading.zoneDiameterMm > MAX_PLAUSIBLE_ZONE_MM)
    ) {
      add(
        "implausible_zone",
        `${reading.column} = ${reading.raw}`,
        null,
        `${reading.column} holds a zone of ${reading.zoneDiameterMm} mm. A disk test reads between ${MIN_PLAUSIBLE_ZONE_MM} and ${MAX_PLAUSIBLE_ZONE_MM} mm. Correct or withdraw this result on the record.`,
        reading.column,
      );
    }

    if (reading.unreadable) {
      add(
        "unreadable_result",
        `${reading.column} = ${reading.raw}`,
        null,
        `${reading.column} holds "${reading.raw}", which is neither a category nor a measurement. It uploads as not interpretable.`,
        reading.column,
      );
    }

    if (breakpoints?.loaded) {
      const interpretation = interpretReading(
        reading,
        record.organismCode,
        record.specimenTypeCode,
        breakpoints,
      );
      if (interpretation.conflictsWithRecorded) {
        add(
          "category_conflicts_with_breakpoints",
          `${reading.column} = ${reading.raw}`,
          null,
          `${reading.column} was recorded as ${reading.recordedCategory}, and ${breakpoints.version ?? "the loaded breakpoint table"} gives a different category for that measurement. The recorded category is kept.`,
          reading.column,
        );
      }
    }
  }
}

function summarise(
  issues: ValidationIssue[],
  recordsExamined: number,
  records: Map<string, AppliedRecord>,
): ValidationReport {
  const blockedRowKeys = new Set<string>();
  const perRow = new Map<string, { blocking: number; advisory: number }>();
  const byCode = new Map<IssueCode, { severity: Severity; count: number; rows: Set<string> }>();
  let blocking = 0;
  let advisory = 0;

  for (const issue of issues) {
    const row = perRow.get(issue.rowKey) ?? { blocking: 0, advisory: 0 };
    if (issue.severity === "blocking") {
      blocking += 1;
      blockedRowKeys.add(issue.rowKey);
      row.blocking += 1;
    } else {
      advisory += 1;
      row.advisory += 1;
    }
    perRow.set(issue.rowKey, row);

    const entry = byCode.get(issue.code) ?? {
      severity: issue.severity,
      count: 0,
      rows: new Set<string>(),
    };
    entry.count += 1;
    entry.rows.add(issue.rowKey);
    byCode.set(issue.code, entry);
  }

  return {
    issues,
    blocking,
    advisory,
    blockedRowKeys: [...blockedRowKeys],
    flagged: [...perRow.entries()]
      .map(([rowKey, counts]) => {
        const record = records.get(rowKey);
        return {
          rowKey,
          rowIndex: record?.rowIndex ?? 0,
          patientIdentifier: record?.patientIdentifier ?? null,
          specimenNumber: record?.specimenNumber ?? null,
          specimenDate: record?.specimenDate
            ? record.specimenDate.toISOString().slice(0, 10)
            : null,
          organismCode: record?.organismCode ?? null,
          specimenTypeCode: record?.specimenTypeCode ?? null,
          blocking: counts.blocking,
          advisory: counts.advisory,
        };
      })
      // Blocking rows first: they are the ones holding records back, and a
      // queue that opens on advisory findings teaches people to scroll past it.
      .sort((a, b) =>
        a.blocking === b.blocking ? a.rowIndex - b.rowIndex : b.blocking - a.blocking,
      ),
    recordsExamined,
    recordsReady: recordsExamined - blockedRowKeys.size,
    byCode: [...byCode.entries()]
      .map(([code, entry]) => ({
        code,
        severity: entry.severity,
        count: entry.count,
        rows: entry.rows.size,
      }))
      .sort((a, b) =>
        a.severity === b.severity ? b.count - a.count : a.severity === "blocking" ? -1 : 1,
      ),
    clearedToUpload: blocking === 0,
    checkedAt: new Date().toISOString(),
  };
}

/** The records a batch may contain: everything not carrying a blocking finding.
 *
 * A blocked row is held back rather than dropped silently — the queue shows it,
 * the count reconciles, and it uploads on the next run once it is fixed. */
export function uploadableRecords(
  dataset: AppliedDataset,
  report: ValidationReport,
): AppliedRecord[] {
  const blocked = new Set(report.blockedRowKeys);
  return dataset.records.filter((record) => !blocked.has(record.key));
}

/**
 * What is counted and sent: the uploadable rows, one per isolate.
 *
 * Everything that counts or transmits reads through this — the waiting
 * figure, the batch, the laboratory's own analysis — so a repeated row is
 * counted once everywhere, and always the same copy of it.
 */
export function distinctUploadable(
  dataset: AppliedDataset,
  report: ValidationReport,
): AppliedRecord[] {
  return collapseRepeats(uploadableRecords(dataset, report), newestCopyFirst(dataset.sources))
    .kept;
}

/**
 * How the rows in WHONET become the isolates the platform counts.
 *
 * `rows` is every isolate row the files hold. Repeated copies of one isolate
 * collapse to `isolates`, which divide without remainder into those that can
 * go (`ready`, at least one copy clean) and those held here until a person
 * fixes them (`keptHere`). These are the figures a laboratory compares with
 * the platform's, and they add up by construction.
 */
export interface IsolateCounts {
  rows: number;
  /** Rows that are another copy of an isolate already counted. */
  repeatedRows: number;
  /** Of those isolates held more than once, how many copies disagree. */
  conflicting: number;
  isolates: number;
  ready: number;
  keptHere: number;
}

export function isolateCounts(dataset: AppliedDataset, report: ValidationReport): IsolateCounts {
  const blocked = new Set(report.blockedRowKeys);
  const { kept, repeats } = collapseRepeats(dataset.records, (record) => [
    blocked.has(record.key) ? 0 : 1,
  ]);
  // A group is ready if any copy is clean; the rank puts a clean copy first,
  // so the kept row is clean exactly when one exists.
  const keptHere = kept.filter((record) => blocked.has(record.key)).length;
  return {
    rows: dataset.records.length,
    repeatedRows: dataset.records.length - kept.length,
    conflicting: repeats.filter((group) => group.differ).length,
    isolates: kept.length,
    ready: kept.length - keptHere,
    keptHere,
  };
}
