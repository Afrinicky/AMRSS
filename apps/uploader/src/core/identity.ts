/**
 * Which bench result a row is, and what to do when WHONET holds it twice.
 *
 * A laboratory's files repeat themselves. A year's file copied into the next
 * year's, an export saved beside the database it came from, a result entered
 * twice by two people: the same isolate is then more than one row. The
 * platform identifies a record by the four facts below and keeps one copy of
 * each, so the uploader has to as well — and it did not. Every copy was sent,
 * and where the copies said different things the one the platform held was
 * whichever went last. The next run saw the other copy disagree with it,
 * called that a correction, and sent it; the run after, the first copy again.
 * The same few records went up on every run, for ever, and "uploaded" grew
 * past what WHONET holds.
 *
 * So the copies are collapsed here, before anything is counted or sent, to
 * exactly one per isolate, chosen the same way every time: the copy in the
 * file WHONET wrote most recently, and within a file the row entered last.
 * Nothing about the choice depends on what was sent before, which is what
 * stops it alternating.
 */

import { canonicalOrganismCode } from "./dictionary";
import type { WhonetRecord, WhonetSource } from "./whonet";

type Identified = Pick<
  WhonetRecord,
  "key" | "rowIndex" | "patientIdentifier" | "specimenNumber" | "specimenDate" | "organismCode"
>;

/**
 * The isolate a row records: patient, specimen number, specimen date and
 * organism, normalised exactly as the transmitted identity hash normalises
 * them (`computeSourceRecordHash`), so two rows that are one isolate here are
 * one record on the platform. Null for a row missing a patient, a date or an
 * organism: it identifies nothing, and validation holds it back anyway.
 */
export function recordIdentity(record: Omit<Identified, "key" | "rowIndex">): string | null {
  const patient = record.patientIdentifier?.trim().toUpperCase() ?? "";
  const organism = record.organismCode?.trim() ?? "";
  if (patient === "" || !record.specimenDate || organism === "") return null;
  return [
    patient,
    record.specimenNumber?.trim().toUpperCase() ?? "",
    record.specimenDate.toISOString().slice(0, 10),
    canonicalOrganismCode(organism),
  ].join("|");
}

/** What a copy says, as far as the platform would see it. Two copies that
 * agree here are one result written twice; two that do not are a conflict a
 * person should settle in WHONET. */
export function recordContent(record: WhonetRecord): string {
  return JSON.stringify([
    record.specimenTypeCode?.trim().toLowerCase() ?? "",
    record.sex?.trim().toLowerCase() ?? "",
    record.ageYears,
    record.dateOfBirth ? record.dateOfBirth.toISOString().slice(0, 10) : "",
    record.careSetting,
    record.readings
      .map((reading) => `${reading.canonicalCode}=${reading.raw.trim()}`)
      .sort(),
  ]);
}

export interface RepeatGroup<T> {
  identity: string;
  /** The copy that is counted and sent. */
  kept: T;
  /** The rest, which are not. */
  others: T[];
  /** True when the copies do not all say the same thing. */
  differ: boolean;
}

export interface Collapsed<T> {
  /** One row per isolate, in the order the rows were given. */
  kept: T[];
  /** Only the isolates held more than once. */
  repeats: RepeatGroup<T>[];
}

/** Higher wins, compared element by element. */
export type Rank<T> = (record: T) => readonly number[];

function outranks(a: readonly number[], b: readonly number[]): boolean {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    if (left !== right) return left > right;
  }
  return false;
}

/**
 * One row per isolate. A row with no identity is its own isolate: it cannot be
 * matched with anything, and counting it as a repeat would hide it.
 */
export function collapseRepeats<T extends Identified & Partial<WhonetRecord>>(
  records: readonly T[],
  rank: Rank<T>,
): Collapsed<T> {
  const groups = new Map<string, T[]>();
  for (const record of records) {
    const identity = recordIdentity(record);
    if (identity === null) continue;
    const group = groups.get(identity);
    if (group) group.push(record);
    else groups.set(identity, [record]);
  }

  const winners = new Set<T>();
  const repeats: RepeatGroup<T>[] = [];
  for (const [identity, group] of groups) {
    let kept = group[0]!;
    for (const candidate of group.slice(1)) {
      if (outranks(rank(candidate), rank(kept))) kept = candidate;
    }
    winners.add(kept);
    if (group.length > 1) {
      const contents = new Set(
        group.map((record) => (record.readings ? recordContent(record as WhonetRecord) : "")),
      );
      repeats.push({
        identity,
        kept,
        others: group.filter((record) => record !== kept),
        differ: contents.size > 1,
      });
    }
  }

  return {
    kept: records.filter((record) => recordIdentity(record) === null || winners.has(record)),
    repeats,
  };
}

/**
 * The file a row came from. A non-primary file's rows carry its name before a
 * `#` in their key (see `readDatasets`); the primary's are keyed as the file
 * gave them.
 */
export function sourceOfKey(key: string, sources: readonly WhonetSource[]): WhonetSource | null {
  const readable = sources.filter((source) => source.problem === null);
  const hash = key.indexOf("#");
  if (hash > 0) {
    const label = key.slice(0, hash);
    const named = readable.find((source) => source.label === label);
    if (named) return named;
  }
  return readable[0] ?? null;
}

/**
 * The copy to keep: the copy in the file whose data is most current, then the
 * row entered last. The same answer on every read of the same data.
 *
 * "Most current" is the latest specimen date the file holds, not when the
 * file was last written. Write time decided this once, and it moved whenever
 * anything touched a file: a correction to one row of last year's file, made
 * in WHONET or in AMRSS's own database view, made that file the newest, every
 * isolate it shares with this year's file switched to last year's copy, and
 * those whose copies differ went up again as corrections. A specimen date
 * moves only when somebody changes that date. Between two files equally
 * current, the one whose name sorts last — WHONET's year files sort by year.
 */
export function newestCopyFirst<T extends Identified>(
  sources: readonly WhonetSource[],
): Rank<T> {
  const names = sources.map((source) => source.label).sort();
  const ranks = new Map<string, readonly number[]>();
  return (record) => {
    const source = sourceOfKey(record.key, sources);
    const label = source?.label ?? "";
    let rank = ranks.get(label);
    if (rank === undefined) {
      const current = source?.recent ?? source?.latest ?? null;
      rank = [current ? Date.parse(current) : 0, names.indexOf(label)];
      ranks.set(label, rank);
    }
    return [...rank, record.rowIndex];
  };
}
