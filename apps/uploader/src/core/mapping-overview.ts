/**
 * Every header, code and grouping, side by side: WHONET, the uploader, the
 * platform.
 *
 * The three used to be compared nowhere. WHONET's file said one thing, the
 * uploader's shipped copy of the dictionary another, the platform a third,
 * and the first anybody heard of a disagreement was a batch held back as
 * must-fix, or refused outright. This builds the one table the Code mapping
 * screen draws, in well-defined categories, so that a disagreement is a row
 * with a status rather than a surprise:
 *
 * - **WHONET** — what this laboratory's file holds: a column, a code as
 *   typed, a value, and how many records use it;
 * - **AMRSS Uploader** — what this installation reads it as, and why (an
 *   exact code, a known alias, a mapping somebody made or the uploader made);
 * - **AMRSS Online** — what the platform holds under that answer, if
 *   anything, and whether it is still in use.
 *
 * It is computed, never stored, from the data as read and the platform's
 * dictionary and contract as last synced, so it cannot go stale.
 */

import {
  type AgeScheme,
  bandAge,
} from "./age";
import {
  type CodeKind,
  isKnown,
  readSex,
  suggestCareSetting,
  suggestCode,
  suggestColumn,
  suggestSex,
  type Suggestion,
} from "./automap";
import type { PlatformContract } from "./contract";
import type { CorrectionBook } from "./corrections";
import {
  antibioticLabel,
  canonicalAntibioticCode,
  canonicalOrganismCode,
  canonicalSpecimenCode,
  careSettingOf,
  isNoOrganism,
  lookupAntibiotic,
  lookupOrganism,
  lookupSpecimen,
  organismLabel,
  retiredName,
  specimenLabel,
} from "./dictionary";
import type { ColumnMapping, DataHeader } from "./fields";
import { type AgentColumn, isIdentifyingColumn, type WhonetRecord } from "./whonet";

export type MappingStatus =
  /** The file's value is the platform's, with nothing to decide. */
  | "matched"
  /** The uploader matched it on its own; a person may confirm or change it. */
  | "auto"
  /** A person mapped it. */
  | "mapped"
  /** Nothing the platform accepts; records using it are held back or lose it. */
  | "needs_decision"
  /** Read, but sent as "unknown" — allowed, and worth a look. */
  | "unresolved"
  /** A mapping kept for a value this file does not hold at present. */
  | "not_in_file"
  /** Held at the laboratory by design: an identifier, a local column. */
  | "kept_local"
  /** Not a surveillance record by design (no growth, mixed flora). */
  | "excluded"
  /** A header with no column, which the programme does not require. */
  | "not_mapped";

export type CategoryKey =
  | "headers"
  | "organism"
  | "specimen"
  | "antibiotic"
  | "sex"
  | "careSetting"
  | "ageGroups";

export interface MappingRow {
  key: string;
  category: CategoryKey;
  /** A sub-heading within the category, e.g. a header's group. */
  group: string | null;
  whonet: {
    value: string | null;
    /** The column(s) it was found in, or a note on where it comes from. */
    detail: string | null;
    records: number | null;
    inFile: boolean;
  };
  uploader: {
    value: string | null;
    label: string | null;
    via: "exact" | "alias" | "mapping" | "value" | "rule" | "none";
  };
  online: {
    value: string | null;
    label: string | null;
    state: "active" | "retired" | "missing" | "sent" | "local" | "fixed";
    detail: string | null;
  };
  status: MappingStatus;
  suggestion: Suggestion | null;
  /** Whether the uploader column may be changed on this row. */
  editable: boolean;
}

export interface MappingCategory {
  key: CategoryKey;
  label: string;
  description: string;
  rows: MappingRow[];
  needsDecision: number;
  autoMapped: number;
}

export interface MappingOverview {
  categories: MappingCategory[];
  needsDecision: number;
  autoMapped: number;
  /** Every column in the file, for the header choices. */
  columns: string[];
  /** Codes the uploader may map onto, for the choices on each row. */
  choices: Record<"organism" | "specimen" | "antibiotic", Array<{ code: string; name: string }>>;
}

export interface OverviewInput {
  headers: readonly DataHeader[];
  mapping: ColumnMapping;
  columns: readonly string[];
  agentColumns: readonly AgentColumn[];
  /** As read from the file, before corrections and mappings. */
  records: readonly WhonetRecord[];
  book: CorrectionBook;
  contract: PlatformContract | null;
  scheme: AgeScheme;
  dictionaryFromPlatform: boolean;
  choices: MappingOverview["choices"];
}

const CATEGORY_TEXT: Record<CategoryKey, { label: string; description: string }> = {
  headers: {
    label: "Data headers",
    description:
      "Which column of your WHONET file fills each of the platform's headers, grouped as the platform groups them.",
  },
  organism: {
    label: "Organisms",
    description: "Every organism code in your file, and the platform's organism it is counted as.",
  },
  specimen: {
    label: "Specimen types",
    description: "Every specimen code in your file, and the platform's specimen type it is counted as.",
  },
  antibiotic: {
    label: "Antimicrobials",
    description:
      "Every antimicrobial your file has a result column for, and the platform's agent its results are counted against.",
  },
  sex: {
    label: "Sex codes",
    description: "Every value in your sex column, and what the platform records.",
  },
  careSetting: {
    label: "Care setting codes",
    description:
      "Every value in your ward or patient-type column, and whether the platform records it as inpatient or outpatient.",
  },
  ageGroups: {
    label: "Age groups",
    description:
      "Set by the platform. Exact ages and dates of birth stay on this computer; only the group a patient falls in is sent.",
  },
};

function lookup(kind: CodeKind, code: string): { name: string } | null {
  if (kind === "organism") return lookupOrganism(code);
  if (kind === "specimen") return lookupSpecimen(code);
  return lookupAntibiotic(code);
}

function canonical(kind: CodeKind, code: string): string {
  if (kind === "organism") return canonicalOrganismCode(code);
  if (kind === "specimen") return canonicalSpecimenCode(code);
  return canonicalAntibioticCode(code);
}

function label(kind: CodeKind, code: string): string {
  if (kind === "organism") return organismLabel(code);
  if (kind === "specimen") return specimenLabel(code);
  return antibioticLabel(code);
}

function normalise(kind: CodeKind, code: string): string {
  return kind === "antibiotic" ? code.trim().toUpperCase() : code.trim().toLowerCase();
}

function onlineFor(kind: CodeKind, code: string | null, fromPlatform: boolean): MappingRow["online"] {
  if (!code) return { value: null, label: null, state: "missing", detail: "Nothing to count it as." };
  const entry = lookup(kind, code);
  if (entry) {
    return {
      value: code,
      label: entry.name,
      state: "active",
      detail: fromPlatform ? null : "From the copy shipped with this uploader; sign in to check it against the platform.",
    };
  }
  const retired = retiredName(kind === "specimen" ? "specimen" : kind, code);
  if (retired) {
    return {
      value: code,
      label: retired,
      state: "retired",
      detail: "Retired on the platform: records using it are no longer counted.",
    };
  }
  return {
    value: code,
    label: null,
    state: "missing",
    detail: "The platform has no such code: records using it are not counted.",
  };
}

function originOf(book: CorrectionBook, key: string): "auto" | "user" {
  return book.origins?.[key] === "auto" ? "auto" : "user";
}

/** Codes of one kind as the file holds them, with how many records use each. */
function codesInFile(
  kind: CodeKind,
  records: readonly WhonetRecord[],
  agentColumns: readonly AgentColumn[],
): Map<string, { records: number; columns: string[] }> {
  const found = new Map<string, { records: number; columns: string[] }>();
  const add = (code: string | null, column?: string): void => {
    const token = code ? normalise(kind, code) : "";
    if (!token) return;
    const entry = found.get(token) ?? { records: 0, columns: [] };
    if (column && !entry.columns.includes(column)) entry.columns.push(column);
    found.set(token, entry);
  };

  if (kind === "antibiotic") {
    for (const column of agentColumns) add(column.code, column.column);
    for (const record of records) {
      const seen = new Set<string>();
      for (const reading of record.readings) {
        const token = normalise(kind, reading.antibioticCode);
        if (seen.has(token)) continue;
        seen.add(token);
        add(token);
        found.get(token)!.records += 1;
      }
    }
    return found;
  }

  for (const record of records) {
    const code = kind === "organism" ? record.organismCode : record.specimenTypeCode;
    if (!code) continue;
    add(code);
    found.get(normalise(kind, code))!.records += 1;
  }
  return found;
}

function codeRows(kind: CodeKind, input: OverviewInput): MappingRow[] {
  const mapped = input.book.mappings[kind];
  const inFile = codesInFile(kind, input.records, input.agentColumns);
  const all = new Set<string>([...inFile.keys(), ...Object.keys(mapped)]);
  const rows: MappingRow[] = [];

  for (const code of [...all].sort()) {
    const present = inFile.get(code);
    const target = mapped[code] ?? null;
    const resolved = target ? canonical(kind, target) : canonical(kind, code);
    const known = isKnown(kind, resolved);
    const key = `${kind}:${code}`;

    let status: MappingStatus;
    let via: MappingRow["uploader"]["via"];
    if (kind === "organism" && isNoOrganism(code)) {
      status = "excluded";
      via = "rule";
    } else if (target) {
      via = "mapping";
      status = !known ? "needs_decision" : !present ? "not_in_file" : originOf(input.book, key) === "auto" ? "auto" : "mapped";
    } else {
      via = resolved !== code ? "alias" : known ? "exact" : "none";
      status = known ? "matched" : "needs_decision";
    }

    const online =
      status === "excluded"
        ? {
            value: null,
            label: null,
            state: "fixed" as const,
            detail: "No organism was isolated, so this is not a surveillance record. Kept in your own figures.",
          }
        : onlineFor(kind, known || target ? resolved : null, input.dictionaryFromPlatform);
    if (status === "needs_decision" && !target) {
      online.detail = "The platform does not hold this code. Map it to one it does, or ask the national team to add it.";
    }

    rows.push({
      key,
      category: kind,
      group: null,
      whonet: {
        value: code,
        detail: present?.columns.length ? present.columns.join(", ") : present ? null : "Not in your file at present",
        records: present ? present.records : 0,
        inFile: Boolean(present),
      },
      uploader: {
        value: status === "excluded" ? null : known || target ? resolved : null,
        label: status === "excluded" ? "Not a surveillance record" : known ? label(kind, resolved) : target ? "Unknown code" : null,
        via,
      },
      online,
      status,
      suggestion: status === "needs_decision" ? suggestCode(kind, code) : null,
      editable: status !== "excluded",
    });
  }
  return rows;
}

function headerRows(input: OverviewInput): MappingRow[] {
  const present = new Set(input.columns.map((column) => column.toUpperCase()));
  const agent = new Set(input.agentColumns.map((column) => column.column.toUpperCase()));
  const taken = new Set<string>();
  const rows: MappingRow[] = [];
  const headers = input.headers.filter((header) => header.isActive);

  for (const header of headers) {
    const column = input.mapping[header.key] ?? null;
    if (column && present.has(column.toUpperCase())) taken.add(column);
  }

  for (const header of headers) {
    const column = input.mapping[header.key] ?? null;
    const inFile = column !== null && present.has(column.toUpperCase());
    const key = `header:${header.key}`;
    let status: MappingStatus;
    if (column && inFile) status = originOf(input.book, key) === "auto" ? "auto" : "mapped";
    else if (column || header.isRequired) status = "needs_decision";
    else status = "not_mapped";

    const sent = header.transmission === "surveillance";
    const detail = [
      header.isRequired ? "Compulsory" : null,
      sent ? "Sent to the platform" : "Kept at the laboratory",
      header.dataTypeLabel || null,
    ]
      .filter(Boolean)
      .join(" · ");

    rows.push({
      key,
      category: "headers",
      group: header.groupLabel || "Other",
      whonet: {
        value: column,
        detail: column && !inFile ? `${column} is no longer in your file` : null,
        records: null,
        inFile,
      },
      uploader: { value: header.key, label: header.label, via: column ? "mapping" : "none" },
      online: {
        value: header.key,
        label: header.label,
        state: sent ? "sent" : "local",
        detail,
      },
      status,
      suggestion:
        status === "needs_decision" || status === "not_mapped"
          ? (() => {
              const found = suggestColumn(header, input.columns, taken);
              return found
                ? { code: found.column, name: found.column, confidence: found.confidence, reason: found.reason }
                : null;
            })()
          : null,
      editable: true,
    });
  }

  // The rest of the file, so nothing in it is unaccounted for.
  const used = new Set(
    Object.values(input.mapping)
      .filter((value): value is string => Boolean(value))
      .map((value) => value.toUpperCase()),
  );
  for (const column of input.columns) {
    const upper = column.toUpperCase();
    if (used.has(upper) || agent.has(upper)) continue;
    const identifying = isIdentifyingColumn(column);
    rows.push({
      key: `column:${column}`,
      category: "headers",
      group: "Other columns in your file",
      whonet: { value: column, detail: null, records: null, inFile: true },
      uploader: {
        value: null,
        label: identifying ? "Identifies a patient — never read for upload" : "Not used",
        via: "none",
      },
      online: {
        value: null,
        label: null,
        state: "local",
        detail: identifying ? "Never leaves this computer." : "The platform has no header for it.",
      },
      status: "kept_local",
      suggestion: null,
      editable: !identifying,
    });
  }
  return rows;
}

function sexRows(input: OverviewInput): MappingRow[] {
  const counts = new Map<string, number>();
  for (const record of input.records) {
    const token = record.sex?.trim().toLowerCase() ?? "";
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  for (const token of Object.keys(input.book.valueMaps?.sex ?? {})) if (!counts.has(token)) counts.set(token, 0);

  const accepted = new Map((input.contract?.sexes ?? defaultChoices(["male", "female", "unknown"])).map((item) => [item.value, item.label]));
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([token, records]) => {
      const mapped = token ? input.book.valueMaps?.sex?.[token] : undefined;
      const read = token ? readSex(token) : null;
      const resolved = mapped ?? read ?? "unknown";
      const key = `sex:${token}`;
      const status: MappingStatus = mapped
        ? records === 0
          ? "not_in_file"
          : originOf(input.book, key) === "auto"
            ? "auto"
            : "mapped"
        : read || token === ""
          ? "matched"
          : "needs_decision";
      return {
        key,
        category: "sex" as const,
        group: null,
        whonet: { value: token || "(blank)", detail: null, records, inFile: records > 0 },
        uploader: { value: resolved, label: accepted.get(resolved) ?? resolved, via: mapped ? "mapping" : read ? "exact" : "value" },
        online: { value: resolved, label: accepted.get(resolved) ?? resolved, state: "active" as const, detail: null },
        status,
        suggestion: status === "needs_decision" ? suggestSex(token) : null,
        editable: token !== "",
      };
    });
}

function careRows(input: OverviewInput): MappingRow[] {
  const counts = new Map<string, number>();
  for (const record of input.records) {
    const token = record.careSettingRaw?.trim().toLowerCase() ?? "";
    if (!token) continue;
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  for (const token of Object.keys(input.book.valueMaps?.careSetting ?? {})) if (!counts.has(token)) counts.set(token, 0);

  const accepted = new Map(
    (input.contract?.careSettings ?? defaultChoices(["IPD", "OPD", "unknown"])).map((item) => [item.value, item.label]),
  );
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([token, records]) => {
      const mapped = input.book.valueMaps?.careSetting?.[token];
      const read = careSettingOf(token);
      const resolved = mapped ?? read;
      const key = `careSetting:${token}`;
      const status: MappingStatus = mapped
        ? records === 0
          ? "not_in_file"
          : originOf(input.book, key) === "auto"
            ? "auto"
            : "mapped"
        : read !== "unknown"
          ? "matched"
          : "unresolved";
      return {
        key,
        category: "careSetting" as const,
        group: null,
        whonet: { value: token, detail: null, records, inFile: records > 0 },
        uploader: { value: resolved, label: accepted.get(resolved) ?? resolved, via: mapped ? "mapping" : "exact" },
        online: { value: resolved, label: accepted.get(resolved) ?? resolved, state: "active" as const, detail: null },
        status,
        suggestion: status === "unresolved" ? suggestCareSetting(token) : null,
        editable: true,
      };
    });
}

function ageRows(input: OverviewInput): MappingRow[] {
  const counts = new Map<string, number>();
  for (const record of input.records) {
    const band = bandAge(record.ageYears, record.dateOfBirth, record.specimenDate);
    counts.set(band, (counts.get(band) ?? 0) + 1);
  }
  const ageColumn = input.mapping.ageYears ?? null;
  const birthColumn = input.mapping.dateOfBirth ?? null;
  const source = [birthColumn ? `${birthColumn} (date of birth)` : null, ageColumn ? `${ageColumn} (age)` : null]
    .filter(Boolean)
    .join(" or ");

  return input.scheme.bands.map((band) => {
    const rule = band.fallback
      ? "No usable age or date of birth"
      : band.precision === "date_of_birth"
        ? `${describe(band)} — needs a date of birth`
        : band.precision === "years"
          ? `${describe(band)} — from age in years`
          : describe(band);
    return {
      key: `age:${band.value}`,
      category: "ageGroups" as const,
      group: null,
      whonet: {
        value: source || "No age column mapped",
        detail: "Exact age stays on this computer",
        records: counts.get(band.value) ?? 0,
        inFile: (counts.get(band.value) ?? 0) > 0,
      },
      uploader: { value: band.value, label: rule, via: "rule" as const },
      online: {
        value: band.value,
        label: band.label,
        state: "active" as const,
        detail: input.scheme.source === "platform" ? "From the platform" : "As shipped; replaced by the platform's at sign-in",
      },
      status: "matched" as const,
      suggestion: null,
      editable: false,
    };
  });
}

function describe(band: AgeScheme["bands"][number]): string {
  if (band.minDays !== null || band.maxDays !== null) {
    if (band.maxDays !== null && band.minDays !== null) return `${band.minDays}–${band.maxDays} days old`;
    if (band.minDays !== null && band.maxYears === 0) return `${band.minDays} days to under 1 year`;
  }
  if (band.minYears !== null && band.maxYears !== null) {
    return band.minYears === band.maxYears
      ? band.minYears === 0
        ? "Under 1 year"
        : `${band.minYears} years`
      : `${band.minYears}–${band.maxYears} years`;
  }
  if (band.minYears !== null) return `${band.minYears} years and over`;
  if (band.maxYears !== null) return `Up to ${band.maxYears} years`;
  return band.label;
}

function defaultChoices(values: string[]): Array<{ value: string; label: string }> {
  return values.map((value) => ({ value, label: value }));
}

function category(key: CategoryKey, rows: MappingRow[]): MappingCategory {
  return {
    key,
    ...CATEGORY_TEXT[key],
    rows,
    needsDecision: rows.filter((row) => row.status === "needs_decision").length,
    autoMapped: rows.filter((row) => row.status === "auto").length,
  };
}

export function buildMappingOverview(input: OverviewInput): MappingOverview {
  const categories = [
    category("headers", headerRows(input)),
    category("organism", codeRows("organism", input)),
    category("specimen", codeRows("specimen", input)),
    category("antibiotic", codeRows("antibiotic", input)),
    category("sex", sexRows(input)),
    category("careSetting", careRows(input)),
    category("ageGroups", ageRows(input)),
  ];
  return {
    categories,
    needsDecision: categories.reduce((total, entry) => total + entry.needsDecision, 0),
    autoMapped: categories.reduce((total, entry) => total + entry.autoMapped, 0),
    columns: [...input.columns],
    choices: input.choices,
  };
}

/**
 * The mappings the uploader can make on its own, for codes the file holds.
 *
 * High-confidence only. Returns the decisions rather than applying them, so
 * the caller records each one where a person can see and undo it.
 */
export function automaticCodeMappings(input: {
  records: readonly WhonetRecord[];
  agentColumns: readonly AgentColumn[];
  book: CorrectionBook;
}): Array<{ kind: CodeKind | "sex" | "careSetting"; from: string; to: string; reason: string }> {
  const decisions: Array<{ kind: CodeKind | "sex" | "careSetting"; from: string; to: string; reason: string }> = [];
  for (const kind of ["organism", "specimen", "antibiotic"] as const) {
    const mapped = input.book.mappings[kind];
    for (const code of codesInFile(kind, input.records, input.agentColumns).keys()) {
      if (mapped[code] || isKnown(kind, code)) continue;
      if (kind === "organism" && isNoOrganism(code)) continue;
      const suggestion = suggestCode(kind, code);
      if (suggestion?.confidence === "high") {
        decisions.push({ kind, from: code, to: suggestion.code, reason: suggestion.reason });
      }
    }
  }
  const sexes = new Set(input.records.map((record) => record.sex?.trim().toLowerCase() ?? "").filter(Boolean));
  for (const token of sexes) {
    if (input.book.valueMaps?.sex?.[token] || readSex(token)) continue;
    const suggestion = suggestSex(token);
    if (suggestion?.confidence === "high") {
      decisions.push({ kind: "sex", from: token, to: suggestion.code, reason: suggestion.reason });
    }
  }
  return decisions;
}
