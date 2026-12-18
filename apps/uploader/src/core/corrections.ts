/**
 * Corrections a facility makes here, without touching its WHONET file.
 *
 * The validation queue finds gaps — a specimen with no site of collection, a
 * date typed as 2025 when the whole batch is 2026, an organism code the
 * dictionary does not know — and they have to be fixed *before* the data is
 * uploaded, not argued about afterwards. Fixing them means writing something
 * down somewhere, and there are only two places it can go.
 *
 * It does not go into the WHONET database. WHONET owns that file, is often
 * writing to it at the same moment, and a laboratory's primary record must not
 * be edited by a surveillance client — the file is opened read-only everywhere
 * in this application, and that is a property worth keeping absolute.
 *
 * So corrections live here, keyed by the row they correct, as an overlay
 * applied on every read. Three consequences, all deliberate:
 *
 * - The laboratory's original value is never lost; the overlay records both.
 * - Re-reading the file after WHONET updates it re-applies the same overlay.
 * - If the laboratory later fixes the row in WHONET itself, the overlay agrees
 *   with it and simply stops mattering.
 */

import type { WhonetDataset, WhonetReading, WhonetRecord } from "./whonet";
import { asDate, readReading } from "./whonet";
import { canonicalOrganismCode, canonicalSpecimenCode, careSettingOf } from "./dictionary";

/** Fields a facility may correct. Deliberately short: these are the fields
 * surveillance depends on, and the ones the validation queue raises. Free-text
 * clinical content is not correctable here — it is the laboratory's record. */
export const CORRECTABLE_FIELDS = [
  "specimenDate",
  "specimenTypeCode",
  "organismCode",
  "sex",
  "ageYears",
  "careSettingRaw",
  "patientIdentifier",
  "specimenNumber",
] as const;

export type CorrectableField = (typeof CORRECTABLE_FIELDS)[number];

export interface FieldCorrection {
  field: CorrectableField;
  /** The corrected value, as text. Null clears a value back to absent. */
  value: string | null;
  /** What the file said, kept so the change is reviewable and reversible. */
  originalValue: string | null;
  note: string | null;
  at: string;
  by: string | null;
}

/**
 * One susceptibility cell, corrected.
 *
 * Kept apart from the field corrections above because a reading is not a
 * property of the isolate but of one antimicrobial tested against it, and the
 * laboratory identifies it by the column it was typed into. A zone of 350 mm is
 * a transposed digit, not a finding about the patient, and until this existed
 * the only remedy the uploader offered for one was holding the whole isolate
 * back — losing every other agent on the row to fix one cell.
 *
 * `value` null withdraws the result: the cell is treated as never tested, which
 * is the honest reading of a measurement nobody can stand behind.
 */
export interface ReadingCorrection {
  /** The WHONET column, e.g. "AMP_ND10". Identifies the cell on re-read. */
  column: string;
  value: string | null;
  originalValue: string | null;
  note: string | null;
  at: string;
  by: string | null;
}

export interface RowCorrection {
  fields: Partial<Record<CorrectableField, FieldCorrection>>;
  /** Susceptibility cells corrected on this row, keyed by WHONET column. */
  readings?: Record<string, ReadingCorrection>;
  /** A row the facility has decided is not surveillance data — a duplicate
   * entry, a test record. Held out of the upload with the reason recorded. */
  excluded?: { reason: string; at: string; by: string | null };
}

/**
 * Local codes mapped onto canonical ones.
 *
 * Separate from row corrections because they are a statement about the
 * laboratory's configuration rather than about one specimen: mapping `bx` to
 * tissue once fixes every biopsy in the file, and every biopsy entered next
 * month.
 */
export interface CodeMappings {
  organism: Record<string, string>;
  specimen: Record<string, string>;
  antibiotic: Record<string, string>;
}

/**
 * What this laboratory's own values mean, for the coded fields that are not
 * dictionary codes: a WHONET configuration that records sex as "U" or the
 * care setting as "WARD-3" says so once, here.
 */
export interface ValueMaps {
  sex: Record<string, "male" | "female" | "unknown">;
  careSetting: Record<string, "IPD" | "OPD" | "unknown">;
}

/** Who decided a mapping: the uploader on its own, or a person. */
export type MappingOrigin = "auto" | "user";

export interface CorrectionBook {
  rows: Record<string, RowCorrection>;
  mappings: CodeMappings;
  valueMaps?: ValueMaps;
  /** By `kind:code`. A mapping with no entry was made by a person before the
   * uploader made any on its own. */
  origins?: Record<string, MappingOrigin>;
}

export function emptyValueMaps(): ValueMaps {
  return { sex: {}, careSetting: {} };
}

export const EMPTY_CORRECTIONS: CorrectionBook = {
  rows: {},
  mappings: { organism: {}, specimen: {}, antibiotic: {} },
};

export function emptyCorrections(): CorrectionBook {
  return { rows: {}, mappings: { organism: {}, specimen: {}, antibiotic: {} } };
}

export interface AppliedRecord extends WhonetRecord {
  /** Fields changed by the overlay, for the "edited" marker in the grid. */
  correctedFields: CorrectableField[];
  /** WHONET columns whose result the overlay changed or withdrew. */
  correctedReadings: string[];
}

export interface AppliedDataset extends Omit<WhonetDataset, "records" | "excluded"> {
  records: AppliedRecord[];
  excluded: Array<{
    key: string;
    rowIndex: number;
    reason: WhonetDataset["excluded"][number]["reason"] | "excluded_by_facility";
    note?: string;
  }>;
  correctionCount: number;
}

/** Apply the overlay. Pure: the dataset it is given is never mutated, so the
 * raw read can be kept and the overlay re-applied when it changes. */
export function applyCorrections(dataset: WhonetDataset, book: CorrectionBook): AppliedDataset {
  const records: AppliedRecord[] = [];
  const excluded: AppliedDataset["excluded"] = [...dataset.excluded];
  let correctionCount = 0;

  for (const record of dataset.records) {
    const correction = book.rows[record.key];
    if (correction?.excluded) {
      excluded.push({
        key: record.key,
        rowIndex: record.rowIndex,
        reason: "excluded_by_facility",
        note: correction.excluded.reason,
      });
      continue;
    }

    const applied = correction
      ? applyToRecord(record, correction)
      : { ...record, correctedFields: [], correctedReadings: [] };
    correctionCount += applied.correctedFields.length + applied.correctedReadings.length;
    records.push(applyMappings(applied, book.mappings, book.valueMaps));
  }

  return { ...dataset, records, excluded, correctionCount };
}

/**
 * The records as the laboratory has corrected them row by row, before any
 * code mapping, with held-out rows left out. This is what the code-mapping
 * screen counts: a code that only appeared on rows since corrected or held out
 * is no longer in use, and must not go on asking for a decision.
 */
export function recordsAsCorrected(records: WhonetRecord[], book: CorrectionBook): WhonetRecord[] {
  const out: WhonetRecord[] = [];
  for (const record of records) {
    const correction = book.rows?.[record.key];
    if (correction?.excluded) continue;
    out.push(correction ? applyToRecord(record, correction) : record);
  }
  return out;
}

function applyToRecord(record: WhonetRecord, correction: RowCorrection): AppliedRecord {
  const next: AppliedRecord = { ...record, correctedFields: [], correctedReadings: [] };

  for (const field of CORRECTABLE_FIELDS) {
    const entry = correction.fields[field];
    if (!entry) continue;
    const value = entry.value;

    switch (field) {
      case "specimenDate": {
        const parsed = value ? asDate(value) : null;
        // A correction that cannot be parsed as a date is not applied: the
        // validation queue will still show the row as missing a date, which is
        // the honest outcome, rather than the row silently keeping a bad value.
        if (parsed) {
          next.specimenDate = parsed;
          next.specimenDateSource = "specimen";
          next.correctedFields.push(field);
        }
        break;
      }
      case "ageYears": {
        const parsed = value === null || value === "" ? null : Number(value);
        next.ageYears = parsed !== null && Number.isFinite(parsed) ? parsed : null;
        next.correctedFields.push(field);
        break;
      }
      case "careSettingRaw": {
        next.careSettingRaw = value;
        next.careSetting = careSettingOf(value);
        next.correctedFields.push(field);
        break;
      }
      case "organismCode": {
        next.organismCode = value ? value.trim().toLowerCase() : null;
        next.correctedFields.push(field);
        break;
      }
      case "specimenTypeCode": {
        next.specimenTypeCode = value ? value.trim().toLowerCase() : null;
        next.correctedFields.push(field);
        break;
      }
      default: {
        next[field] = value;
        next.correctedFields.push(field);
      }
    }
  }

  if (correction.readings) applyReadingCorrections(next, correction.readings);

  return next;
}

/**
 * Re-read the corrected cells.
 *
 * The corrected text goes back through the same reader the file itself goes
 * through, so "18" typed here becomes a zone exactly as "18" in the file would
 * have, and "R" becomes a recorded category. Nothing about what a cell means is
 * decided twice.
 */
function applyReadingCorrections(
  record: AppliedRecord,
  corrections: Record<string, ReadingCorrection>,
): void {
  const readings: WhonetReading[] = [];

  for (const reading of record.readings) {
    const entry = corrections[reading.column];
    if (!entry) {
      readings.push(reading);
      continue;
    }

    record.correctedReadings.push(reading.column);

    // Withdrawn: the cell is treated as never tested. The agent drops off this
    // isolate entirely rather than uploading as uninterpretable, because a
    // measurement the laboratory has retracted is not a weaker result — it is
    // an absence of one.
    if (entry.value === null || entry.value.trim() === "") continue;

    const reread = readReading(entry.value, {
      column: reading.column,
      code: reading.antibioticCode,
      canonicalCode: reading.canonicalCode,
      // Not read by readReading; the method below is what decides how a number
      // is understood, and it is carried over from the file's own header.
      methodCode: "",
      method: reading.method,
      potency: reading.potency,
    });
    if (reread) readings.push(reread);
  }

  record.readings = readings;
}

/** Facility code mappings, applied after row corrections so an explicit
 * correction on one row always beats the blanket mapping. */
function applyMappings(
  record: AppliedRecord,
  mappings: CodeMappings,
  values: ValueMaps = emptyValueMaps(),
): AppliedRecord {
  const organism = record.organismCode
    ? (mappings.organism[record.organismCode] ?? record.organismCode)
    : null;
  const specimen = record.specimenTypeCode
    ? (mappings.specimen[record.specimenTypeCode] ?? record.specimenTypeCode)
    : null;

  const readings = record.readings.map((reading) => {
    const mapped =
      mappings.antibiotic[reading.antibioticCode] ?? mappings.antibiotic[reading.canonicalCode];
    return mapped ? { ...reading, canonicalCode: mapped.toUpperCase() } : reading;
  });

  const sexToken = record.sex?.trim().toLowerCase() ?? "";
  const careToken = record.careSettingRaw?.trim().toLowerCase() ?? "";
  const sex = sexToken ? values.sex[sexToken] : undefined;
  const careSetting = careToken ? values.careSetting[careToken] : undefined;

  return {
    ...record,
    organismCode: organism ? canonicalOrganismCode(organism) : null,
    specimenTypeCode: specimen ? canonicalSpecimenCode(specimen) : null,
    ...(sex ? { sex } : {}),
    ...(careSetting ? { careSetting } : {}),
    readings,
  };
}

/** Record a correction, keeping what the file originally said. */
export function correct(
  book: CorrectionBook,
  record: WhonetRecord,
  field: CorrectableField,
  value: string | null,
  options: { note?: string | null; by?: string | null } = {},
): CorrectionBook {
  const existing = book.rows[record.key] ?? { fields: {} };
  const original = existing.fields[field]?.originalValue ?? originalValue(record, field);

  return {
    ...book,
    rows: {
      ...book.rows,
      [record.key]: {
        ...existing,
        fields: {
          ...existing.fields,
          [field]: {
            field,
            value,
            originalValue: original,
            note: options.note ?? null,
            at: new Date().toISOString(),
            by: options.by ?? null,
          },
        },
      },
    },
  };
}

/** Record a corrected susceptibility result, keeping what the file said. */
export function correctReading(
  book: CorrectionBook,
  record: WhonetRecord,
  column: string,
  value: string | null,
  options: { note?: string | null; by?: string | null } = {},
): CorrectionBook {
  const existing = book.rows[record.key] ?? { fields: {} };
  const readings = existing.readings ?? {};
  const original =
    readings[column]?.originalValue ??
    record.readings.find((reading) => reading.column === column)?.raw ??
    null;

  return {
    ...book,
    rows: {
      ...book.rows,
      [record.key]: {
        ...existing,
        readings: {
          ...readings,
          [column]: {
            column,
            value,
            originalValue: original,
            note: options.note ?? null,
            at: new Date().toISOString(),
            by: options.by ?? null,
          },
        },
      },
    },
  };
}

export function clearReadingCorrection(
  book: CorrectionBook,
  rowKey: string,
  column: string,
): CorrectionBook {
  const existing = book.rows[rowKey];
  if (!existing?.readings) return book;
  const { [column]: _removed, ...rest } = existing.readings;
  const row: RowCorrection = { ...existing, readings: rest };
  if (Object.keys(rest).length === 0) delete row.readings;

  const rows = { ...book.rows, [rowKey]: row };
  if (!row.readings && Object.keys(row.fields).length === 0 && !row.excluded) delete rows[rowKey];
  return { ...book, rows };
}

export function clearCorrection(
  book: CorrectionBook,
  rowKey: string,
  field: CorrectableField,
): CorrectionBook {
  const existing = book.rows[rowKey];
  if (!existing) return book;
  const { [field]: _removed, ...rest } = existing.fields;
  const rows = { ...book.rows, [rowKey]: { ...existing, fields: rest } };
  const stillHolds =
    Object.keys(rest).length > 0 ||
    Object.keys(existing.readings ?? {}).length > 0 ||
    Boolean(existing.excluded);
  if (!stillHolds) delete rows[rowKey];
  return { ...book, rows };
}

export function excludeRow(
  book: CorrectionBook,
  rowKey: string,
  reason: string,
  by: string | null,
): CorrectionBook {
  const existing = book.rows[rowKey] ?? { fields: {} };
  return {
    ...book,
    rows: {
      ...book.rows,
      [rowKey]: { ...existing, excluded: { reason, at: new Date().toISOString(), by } },
    },
  };
}

export function restoreRow(book: CorrectionBook, rowKey: string): CorrectionBook {
  const existing = book.rows[rowKey];
  if (!existing) return book;
  const rows = { ...book.rows };
  const kept: RowCorrection = { fields: existing.fields };
  if (existing.readings && Object.keys(existing.readings).length > 0) {
    kept.readings = existing.readings;
  }
  if (Object.keys(kept.fields).length === 0 && !kept.readings) delete rows[rowKey];
  else rows[rowKey] = kept;
  return { ...book, rows };
}

export function mapCode(
  book: CorrectionBook,
  entity: keyof CodeMappings,
  from: string,
  to: string,
): CorrectionBook {
  const key = entity === "antibiotic" ? from.trim().toUpperCase() : from.trim().toLowerCase();
  const value = entity === "antibiotic" ? to.trim().toUpperCase() : to.trim().toLowerCase();
  return {
    ...book,
    mappings: { ...book.mappings, [entity]: { ...book.mappings[entity], [key]: value } },
  };
}

export function unmapCode(
  book: CorrectionBook,
  entity: keyof CodeMappings,
  from: string,
): CorrectionBook {
  const key = entity === "antibiotic" ? from.trim().toUpperCase() : from.trim().toLowerCase();
  const { [key]: _removed, ...rest } = book.mappings[entity];
  return { ...book, mappings: { ...book.mappings, [entity]: rest } };
}

function originalValue(record: WhonetRecord, field: CorrectableField): string | null {
  const value = record[field];
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}
