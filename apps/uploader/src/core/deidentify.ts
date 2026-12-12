/**
 * De-identification.
 *
 * This is the component that handles raw patient data, and the reason the whole
 * offline uploader exists. Its logic is deliberately open and auditable
 * (SDD 8.4): a facility should be able to read this file and satisfy itself that
 * nothing identifying leaves the building.
 *
 * Two properties matter above all:
 *
 * 1. **The output is built by construction, not by subtraction.** A de-identified
 *    record is assembled field by field from an allow-list. Nothing is "removed"
 *    from a source record, because a removal step that misses a field ships that
 *    field. An unrecognised source column simply has nowhere to go.
 * 2. **The linkage key is irreversible.** It is derived with a memory-hard KDF
 *    from a salt that never leaves the facility (ADR-0004).
 */

import { createHash, scrypt, scryptSync, timingSafeEqual } from "node:crypto";

export type AgeBand = "<5" | "5-14" | "15-44" | "45-64" | "65+" | "unknown";
export type Sex = "male" | "female" | "unknown";
export type CareSetting = "IPD" | "OPD" | "unknown";
export type SirResult = "S" | "I" | "R" | "SDD" | "NS" | "NI" | "PI";

/** A row as read from the facility's WHONET database. Contains identifiers. */
export interface SourceIsolate {
  patientIdentifier: string;
  specimenDate: Date;
  sex: string | null;
  ageYears: number | null;
  dateOfBirth: Date | null;
  careSetting: string | null;
  organismCode: string;
  specimenTypeCode: string;
  specimenNumber: string | null;
  /** Values read from the columns this facility mapped onto programme-defined
   * headers, keyed by registry key. Present on every row the mapping covers,
   * whether or not the header is transmitted — the decision about what leaves
   * the building is made below, not here. */
  customValues?: Record<string, string>;
  results: Array<{
    antibioticCode: string;
    result: string | null;
    micValue: number | null;
    micOperator: string | null;
    zoneDiameterMm: number | null;
    testMethod: string | null;
  }>;
}

/**
 * What actually leaves the facility. Compare against SDD 3.1.
 *
 * **Surveillance-relevant fields only.** Facilities configure WHONET however
 * suits them, and real exports carry 55–81 columns: laboratory and institution
 * codes, requesting department, ward, specimen reason, free-text comments,
 * data-entry dates, local flags. None of that contributes to a pattern, a trend
 * or an antibiogram, so none of it is transmitted.
 *
 * What survives is exactly what an antibiogram is computed from — the organism,
 * the site of infection (via specimen type), age band, sex, care setting, and
 * the susceptibility results — plus the linkage key that makes
 * first-isolate deduplication possible.
 *
 * The filtering is structural rather than a cleanup pass: this interface *is*
 * the allow-list. A field with no property here has no route out of the
 * building, whatever a facility's WHONET happens to contain.
 */
export interface DeidentifiedIsolate {
  source_record_hash: string;
  /** What this record says, as distinct from which record it is. Two records
   * sharing a source_record_hash but not this one are the same bench result
   * before and after the laboratory corrected it. */
  content_hash: string;
  /** Set only where this record corrects one the platform already holds. The
   * platform supersedes what it holds rather than refusing a duplicate. */
  amends_previous?: boolean;
  patient_linkage_key: string;
  specimen_date: string;
  age_band: AgeBand;
  age_exact_years?: number;
  sex: Sex;
  care_setting: CareSetting;
  organism_code: string;
  organism_kingdom: "bacteria" | "fungi";
  specimen_type_code: string;
  /** Values for programme-defined headers a superadmin marked for
   * transmission. Omitted entirely where there are none, so a facility that
   * mapped only local headers sends exactly what it sent before. */
  custom_fields?: Record<string, string>;
  ast_results: Array<{
    antibiotic_code: string;
    result: SirResult;
    mic_value?: number;
    mic_operator?: string;
    zone_diameter_mm?: number;
    test_method?: string;
  }>;
}

export interface DeidentificationOptions {
  /** Facility-local, never transmitted. */
  salt: Buffer;
  facilityCode: string;
  /** Organism codes known to be fungal, from the canonical dictionary. */
  fungalOrganismCodes: ReadonlySet<string>;
  /**
   * Exact age travels only where the regional block has formally approved it.
   * SDD 13.2 is unresolved, so this defaults to false and the field is omitted
   * entirely rather than sent as null.
   */
  retainExactAge?: boolean;
  /**
   * Keys already derived, by normalised identifier — see `deriveLinkageKeys`.
   *
   * Supplying them is what keeps the derivation off this thread. Where a key
   * is missing it is derived here instead, so a caller that supplies nothing
   * behaves exactly as before: correct, and slow on the thread it is called on.
   */
  linkageKeys?: ReadonlyMap<string, string>;
  /**
   * Registry keys of the programme-defined headers that may leave the building.
   *
   * An allow-list, like the interface above, and for the same reason: a value
   * travels because somebody with national authority marked its header for
   * transmission, not because a column happened to be mapped. Absent or empty
   * means nothing custom is transmitted, which is what a facility that has
   * never been told otherwise should do.
   */
  transmittedCustomFields?: ReadonlySet<string>;
}

/** Argon2id is specified in ADR-0004; scrypt is the memory-hard KDF available in
 * Node's standard library without a native dependency, and is configured here to
 * comparable cost. The choice is recorded in the linkage_hash methodology
 * version, so a change is a migration event rather than a silent difference. */
const KDF_COST = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LENGTH = 32;

/**
 * Memory-hard by design, so each call costs tens of milliseconds — which is the
 * point, and also why the answers are kept.
 *
 * A laboratory sends one isolate per row, but a patient rarely appears once:
 * repeat cultures, several specimens from one episode, a year of follow-up. The
 * key for a given identifier under a given salt is the same every time, so
 * computing it again per row bought nothing and cost a batch of 509 isolates
 * roughly fifteen seconds of a blocked main process — long enough for Windows
 * to mark the window "Not Responding".
 *
 * Keyed on the salt as well as the identifier: a facility that re-keys gets
 * different linkage keys, and a cache that ignored the salt would hand back the
 * old ones. The salt is reduced to a digest so the cache key does not carry it.
 */
const linkageKeys = new Map<string, string>();

/** The form an identifier is hashed in. Exported because anything that stores
 * or looks up a derived key has to agree with this exactly — a cache keyed on
 * the raw string would miss on " pt-1 " and derive the key again. */
export function normaliseIdentifier(patientIdentifier: string): string {
  return patientIdentifier.trim().toUpperCase();
}

export function computeLinkageKey(patientIdentifier: string, salt: Buffer): string {
  const normalised = normaliseIdentifier(patientIdentifier);
  if (normalised === "") {
    throw new Error("Cannot compute a linkage key from an empty patient identifier");
  }
  const cacheKey = `${createHash("sha256").update(salt).digest("hex")}:${normalised}`;
  const known = linkageKeys.get(cacheKey);
  if (known !== undefined) return known;

  const computed = scryptSync(normalised, salt, KEY_LENGTH, KDF_COST).toString("hex");
  // Bounded so a decade of history cannot grow it without limit. Clearing
  // outright rather than evicting one entry keeps it simple: the cost of a cold
  // cache is the cost of the old behaviour, which was correct, only slower.
  if (linkageKeys.size >= 50_000) linkageKeys.clear();
  linkageKeys.set(cacheKey, computed);
  return computed;
}

/** One identifier, derived off the calling thread.
 *
 * `scryptSync` blocks whatever thread it is on, and in Electron that thread
 * runs the window. The callback form hands the work to libuv's pool instead,
 * which is why everything below is asynchronous: the cost is the same, but it
 * is paid somewhere that is not holding the mouse pointer.
 */
function deriveOne(normalised: string, salt: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(normalised, salt, KEY_LENGTH, KDF_COST, (error, derived) => {
      if (error) reject(error);
      else resolve(derived.toString("hex"));
    });
  });
}

export interface DeriveOptions {
  /** Keys already known, by normalised identifier. Not re-derived. */
  known?: ReadonlyMap<string, string>;
  /** How many to derive at once. Each costs about 16 MB of memory while it
   * runs, and libuv's pool is four threads wide by default, so four is both
   * what the pool can serve and what a laboratory workstation can hold. */
  concurrency?: number;
  /** Called as keys land, for a progress line. */
  onProgress?: (done: number, total: number) => void;
}

/**
 * Derive a linkage key for each distinct identifier, off the main thread.
 *
 * Distinct is the operative word, and it is why this takes a set rather than a
 * list of records: the key for a patient is the same for every isolate that
 * patient ever contributed, so a year of follow-up costs one derivation, not
 * one per culture.
 */
export async function deriveLinkageKeys(
  identifiers: Iterable<string>,
  salt: Buffer,
  options: DeriveOptions = {},
): Promise<Map<string, string>> {
  const known = options.known;
  const keys = new Map<string, string>();
  const outstanding: string[] = [];

  for (const raw of identifiers) {
    const normalised = normaliseIdentifier(raw);
    if (normalised === "" || keys.has(normalised)) continue;
    const already = known?.get(normalised);
    if (already !== undefined) {
      keys.set(normalised, already);
      continue;
    }
    keys.set(normalised, "");
    outstanding.push(normalised);
  }

  const total = outstanding.length;
  let done = 0;
  options.onProgress?.(0, total);

  const width = Math.max(1, options.concurrency ?? 4);
  let next = 0;
  const workers = Array.from({ length: Math.min(width, total) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= total) return;
      const normalised = outstanding[index]!;
      keys.set(normalised, await deriveOne(normalised, salt));
      options.onProgress?.(++done, total);
    }
  });
  await Promise.all(workers);

  return keys;
}

/**
 * Identifies the source record so the same row is not ingested twice across
 * incremental uploads.
 *
 * Derived from the linkage key rather than the raw patient identifier: this
 * value is transmitted, so building it from an identifier would ship a hash of
 * that identifier under a different name — salted only by facility code, which
 * is public. That would undo the protection the linkage key provides.
 */
export function computeSourceRecordHash(
  linkageKey: string,
  specimenNumber: string | null,
  specimenDate: Date,
  organismCode: string,
): string {
  return createHash("sha256")
    .update(
      [
        linkageKey,
        specimenNumber?.trim().toUpperCase() ?? "",
        toIsoDate(specimenDate),
        organismCode.trim().toLowerCase(),
      ].join("|"),
    )
    .digest("hex");
}

/**
 * What the record says.
 *
 * Over the transmitted record and nothing else, with its readings sorted so
 * that two reads of the same row in a different order agree. The identity hash
 * is excluded — comparing it would be circular — and so is `amends_previous`,
 * which is a statement about this hash rather than part of what it covers.
 *
 * This is what tells a correction from a retransmission. A susceptibility
 * changed from S to R, an age corrected, a specimen type fixed: the identity
 * is the same bench result, the content is not, and only the content
 * comparison can see it.
 */
export function computeContentHash(record: DeidentifiedIsolate): string {
  const readings = record.ast_results
    .map((result) =>
      [
        result.antibiotic_code,
        result.result,
        result.mic_value ?? "",
        result.mic_operator ?? "",
        result.zone_diameter_mm ?? "",
        result.test_method ?? "",
      ].join(":"),
    )
    .sort();

  const custom = Object.entries(record.custom_fields ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .sort();

  return createHash("sha256")
    .update(
      [
        record.specimen_date,
        record.age_band,
        record.age_exact_years ?? "",
        record.sex,
        record.care_setting,
        record.organism_code,
        record.organism_kingdom,
        record.specimen_type_code,
        readings.join(","),
        custom.join(","),
      ].join("|"),
    )
    .digest("hex");
}

export function bandAge(ageYears: number | null, dateOfBirth: Date | null, on: Date): AgeBand {
  const age = ageYears ?? (dateOfBirth ? yearsBetween(dateOfBirth, on) : null);
  if (age === null || Number.isNaN(age) || age < 0 || age > 130) return "unknown";
  if (age < 5) return "<5";
  if (age < 15) return "5-14";
  if (age < 45) return "15-44";
  if (age < 65) return "45-64";
  return "65+";
}

function yearsBetween(from: Date, to: Date): number {
  let years = to.getUTCFullYear() - from.getUTCFullYear();
  const monthDelta = to.getUTCMonth() - from.getUTCMonth();
  if (monthDelta < 0 || (monthDelta === 0 && to.getUTCDate() < from.getUTCDate())) {
    years -= 1;
  }
  return years;
}

export function normaliseSex(value: string | null): Sex {
  const token = value?.trim().toLowerCase() ?? "";
  if (["m", "male", "1"].includes(token)) return "male";
  if (["f", "female", "2"].includes(token)) return "female";
  return "unknown";
}

export function normaliseCareSetting(value: string | null): CareSetting {
  const token = value?.trim().toLowerCase() ?? "";
  if (["i", "in", "ipd", "inpatient", "ip", "admitted"].includes(token)) return "IPD";
  if (["o", "out", "opd", "outpatient", "op", "ambulatory"].includes(token)) return "OPD";
  return "unknown";
}

/**
 * Map a laboratory's recorded interpretation onto the AMRSS vocabulary.
 *
 * Anything not recognised becomes "NI" (not interpretable) rather than being
 * dropped. Discarding it would silently shrink the denominator and make the
 * transmitted counts irreconcilable with the laboratory's own records.
 */
export function normaliseResult(value: string | null): SirResult | null {
  const token = value?.trim().toUpperCase() ?? "";
  if (token === "") return null;
  if (token === "S" || token === "SUSCEPTIBLE") return "S";
  if (token === "I" || token === "INTERMEDIATE") return "I";
  if (token === "R" || token === "RESISTANT") return "R";
  if (token === "SDD") return "SDD";
  if (token === "NS" || token === "NONSUSCEPTIBLE" || token === "NON-SUSCEPTIBLE") return "NS";
  if (token === "PI") return "PI";
  return "NI";
}

export function toIsoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/**
 * Build the transmittable record.
 *
 * Note what this function cannot do: there is no path by which a field of
 * `source` reaches the return value unless it is named here. Patient name,
 * hospital number, address, ward, and attending clinician have no destination.
 */
export function deidentify(
  source: SourceIsolate,
  options: DeidentificationOptions,
): DeidentifiedIsolate {
  const linkageKey =
    options.linkageKeys?.get(normaliseIdentifier(source.patientIdentifier))
    ?? computeLinkageKey(source.patientIdentifier, options.salt);
  const organismCode = source.organismCode.trim().toLowerCase();

  const record: DeidentifiedIsolate = {
    source_record_hash: computeSourceRecordHash(
      linkageKey,
      source.specimenNumber,
      source.specimenDate,
      organismCode,
    ),
    patient_linkage_key: linkageKey,
    specimen_date: toIsoDate(source.specimenDate),
    age_band: bandAge(source.ageYears, source.dateOfBirth, source.specimenDate),
    sex: normaliseSex(source.sex),
    care_setting: normaliseCareSetting(source.careSetting),
    organism_code: organismCode,
    organism_kingdom: options.fungalOrganismCodes.has(organismCode) ? "fungi" : "bacteria",
    specimen_type_code: source.specimenTypeCode.trim().toLowerCase(),
    ast_results: [],
    // Filled once the record is complete; the readings and the programme's
    // headers are part of what it covers.
    content_hash: "",
  };

  if (options.retainExactAge && source.ageYears !== null) {
    record.age_exact_years = source.ageYears;
  }

  // Built by construction: the loop walks the allow-list, not the row, so a
  // mapped column whose header is held locally has no route out.
  const allowed = options.transmittedCustomFields;
  if (allowed && allowed.size > 0 && source.customValues) {
    const carried: Record<string, string> = {};
    for (const key of allowed) {
      // A programme can mark any header it declares for transmission. It
      // cannot mark one that names a direct identifier: SDD 3.1 is not a
      // default that national authority may override from a settings screen,
      // and the refusal names the header so it can be corrected at the source.
      if (namesAnIdentifier(key)) {
        throw new Error(
          `Refusing to transmit: the data header '${key}' names a direct patient ` +
            `identifier, which this platform does not accept however it is configured. ` +
            `Ask the programme to hold it at the laboratory.`,
        );
      }
      const value = source.customValues[key]?.trim();
      if (value) carried[key] = value.slice(0, 512);
    }
    if (Object.keys(carried).length > 0) record.custom_fields = carried;
  }

  const seen = new Set<string>();
  for (const entry of source.results) {
    const code = entry.antibioticCode.trim().toUpperCase();
    const result = normaliseResult(entry.result);
    // An agent that was never set up is absent, not "not interpretable". Only a
    // recorded-but-unusable value becomes NI.
    if (result === null || code === "" || seen.has(code)) continue;
    seen.add(code);

    record.ast_results.push({
      antibiotic_code: code,
      result,
      ...(entry.micValue !== null ? { mic_value: entry.micValue } : {}),
      ...(entry.micOperator ? { mic_operator: entry.micOperator } : {}),
      ...(entry.zoneDiameterMm !== null ? { zone_diameter_mm: entry.zoneDiameterMm } : {}),
      ...(entry.testMethod ? { test_method: entry.testMethod } : {}),
    });
  }

  record.content_hash = computeContentHash(record);
  return record;
}

/**
 * Fields that must never appear in a transmitted payload (SDD 3.1).
 *
 * Checked against the serialised payload before it is sent — a belt-and-braces
 * assertion over the allow-list construction above. If a future change ever
 * introduces a path for one of these, the upload fails loudly at the facility
 * rather than succeeding quietly on the network.
 */
export const FORBIDDEN_KEYS = [
  "patient_name",
  "patientname",
  "last_name",
  "first_name",
  "lastname",
  "firstname",
  "patient_id",
  "patientid",
  "hospital_number",
  "hospitalnumber",
  "phone",
  "telephone",
  "address",
  "next_of_kin",
  "date_of_birth",
  "dateofbirth",
  "dob",
  "ward",
  "bed",
  "clinician",
  "doctor",
  "attending",
  "nhis",
  "national_id",
] as const;

/** Whether a key names one of the fields SDD 3.1 keeps inside the building.
 *
 * The ``custom_`` prefix is stripped first, so a programme-defined header is
 * judged by what it names rather than by the door it arrived at. */
export function namesAnIdentifier(key: string): boolean {
  const normalised = key
    .toLowerCase()
    .replaceAll(/[^a-z]/g, "")
    .replace(/^custom/, "");
  return FORBIDDEN_KEYS.some((forbidden) => normalised === forbidden.replaceAll("_", ""));
}

export function assertNoDirectIdentifiers(payload: unknown): void {
  const offenders = new Set<string>();

  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node === null || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      // A programme-defined header arrives under its registry key, so the
      // prefix is stripped before comparison: custom_patientName must trip
      // this assertion exactly as patient_name does.
      if (namesAnIdentifier(key)) offenders.add(key);
      walk(value);
    }
  };

  walk(payload);

  if (offenders.size > 0) {
    throw new Error(
      `Refusing to transmit: the payload contains field(s) that may identify a patient — ` +
        `${[...offenders].join(", ")}. This is a defect in the uploader; report it before ` +
        `attempting to send again.`,
    );
  }
}

/** Confirm a salt file has not been swapped or corrupted between runs.
 *
 * A changed salt silently produces different linkage keys for the same patients,
 * which would break deduplication without any visible error — repeat isolates
 * would quietly start counting as distinct patients.
 */
export function saltFingerprint(salt: Buffer): string {
  return createHash("sha256").update(salt).digest("hex").slice(0, 16);
}

export function saltMatchesFingerprint(salt: Buffer, expected: string): boolean {
  const actual = Buffer.from(saltFingerprint(salt));
  const target = Buffer.from(expected);
  return actual.length === target.length && timingSafeEqual(actual, target);
}
