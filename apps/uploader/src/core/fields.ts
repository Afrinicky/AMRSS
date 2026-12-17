/**
 * The platform's data headers, as the uploader sees them.
 *
 * WHONET has a configuration rather than a schema. Which column means what is
 * a fact about one laboratory's installation, so the uploader cannot know it
 * and must be told. It is told twice over: the platform declares the headers,
 * and the facility declares which of its own columns fills each one.
 *
 * The declaration is fetched and cached. A laboratory configuring its files on
 * a morning the network is down still gets a mapping screen, from the copy
 * cached at the last sign-in; a laboratory that has never reached the platform
 * gets the shipped list below. The shipped list is a fallback and nothing
 * more — where the platform answers, the platform wins, because a programme
 * that renamed a header or made one compulsory did so deliberately.
 */

/** One header, as `/platform-fields` returns it. */
export interface DataHeader {
  key: string;
  label: string;
  description: string;
  group: string;
  groupLabel: string;
  dataType: string;
  dataTypeLabel: string;
  /** A facility must map a column onto it before it may upload. */
  isRequired: boolean;
  isBuiltin: boolean;
  /** No record can be read without it, so mapping it is never optional. */
  isEssential: boolean;
  transmission: "local" | "surveillance";
  /** Column names automatic detection tries, most specific first. */
  aliases: string[];
  displayOrder: number;
  isActive: boolean;
}

/**
 * What ships in the installer, used only until the platform has been reached.
 *
 * Deliberately terse: it exists so that a mapping screen can be drawn on a
 * machine that has never had a connection, not so that the uploader carries a
 * second opinion about what the programme collects.
 */
const SHIPPED: ReadonlyArray<{
  key: string;
  label: string;
  group: string;
  groupLabel: string;
  dataType: string;
  dataTypeLabel: string;
  required?: true;
  essential?: true;
  transmitted?: true;
}> = [
  { key: "patientIdentifier", label: "Patient identifier", group: "patient", groupLabel: "Patient", dataType: "text", dataTypeLabel: "Text", required: true, essential: true },
  { key: "sex", label: "Sex", group: "patient", groupLabel: "Patient", dataType: "code", dataTypeLabel: "Code", transmitted: true },
  { key: "ageYears", label: "Age in years", group: "patient", groupLabel: "Patient", dataType: "integer", dataTypeLabel: "Whole number", transmitted: true },
  { key: "dateOfBirth", label: "Date of birth", group: "patient", groupLabel: "Patient", dataType: "date", dataTypeLabel: "Date" },
  { key: "patientType", label: "Patient type", group: "patient", groupLabel: "Patient", dataType: "code", dataTypeLabel: "Code" },
  { key: "specimenDate", label: "Specimen date", group: "specimen", groupLabel: "Specimen", dataType: "date", dataTypeLabel: "Date", required: true, essential: true, transmitted: true },
  { key: "specimenDateFallback", label: "Fallback date", group: "specimen", groupLabel: "Specimen", dataType: "date", dataTypeLabel: "Date" },
  { key: "specimenType", label: "Specimen type", group: "specimen", groupLabel: "Specimen", dataType: "code", dataTypeLabel: "Code", required: true, essential: true, transmitted: true },
  { key: "specimenNumber", label: "Specimen number", group: "specimen", groupLabel: "Specimen", dataType: "text", dataTypeLabel: "Text", required: true },
  { key: "specimenNumericCode", label: "Specimen code", group: "specimen", groupLabel: "Specimen", dataType: "code", dataTypeLabel: "Code" },
  { key: "specimenReason", label: "Reason for specimen", group: "specimen", groupLabel: "Specimen", dataType: "text", dataTypeLabel: "Text" },
  // Not compulsory: the default WHONET configuration has no ward or patient
  // type column, and a compulsory header with nothing to map stopped uploads.
  { key: "careSetting", label: "Care setting", group: "specimen", groupLabel: "Specimen", dataType: "code", dataTypeLabel: "Code", transmitted: true },
  { key: "organism", label: "Organism", group: "organism", groupLabel: "Organism", dataType: "code", dataTypeLabel: "Code", required: true, essential: true, transmitted: true },
  { key: "organismType", label: "Organism type", group: "organism", groupLabel: "Organism", dataType: "code", dataTypeLabel: "Code" },
  { key: "betaLactamase", label: "Beta-lactamase", group: "result", groupLabel: "Result", dataType: "code", dataTypeLabel: "Code" },
  { key: "esbl", label: "ESBL", group: "result", groupLabel: "Result", dataType: "code", dataTypeLabel: "Code" },
  { key: "rowKey", label: "Row key", group: "context", groupLabel: "Context", dataType: "text", dataTypeLabel: "Text" },
  { key: "ward", label: "Ward", group: "context", groupLabel: "Context", dataType: "text", dataTypeLabel: "Text" },
  { key: "department", label: "Department", group: "context", groupLabel: "Context", dataType: "text", dataTypeLabel: "Text" },
  { key: "institution", label: "Institution", group: "context", groupLabel: "Context", dataType: "text", dataTypeLabel: "Text" },
  { key: "laboratory", label: "Laboratory", group: "context", groupLabel: "Context", dataType: "text", dataTypeLabel: "Text" },
  { key: "comment", label: "Comment", group: "context", groupLabel: "Context", dataType: "text", dataTypeLabel: "Text" },
  { key: "clinicalDetails", label: "Clinical details", group: "context", groupLabel: "Context", dataType: "text", dataTypeLabel: "Text" },
];

/**
 * The headers to work from.
 *
 * `aliases` comes from the reader's own candidate list, which is where it has
 * always lived; the platform's copy of it replaces this wholesale the moment
 * one is cached.
 */
export function shippedHeaders(candidates: Record<string, readonly string[]>): DataHeader[] {
  return SHIPPED.map((entry, index) => ({
    key: entry.key,
    label: entry.label,
    description: "",
    group: entry.group,
    groupLabel: entry.groupLabel,
    dataType: entry.dataType,
    dataTypeLabel: entry.dataTypeLabel,
    isRequired: entry.required === true,
    isBuiltin: true,
    isEssential: entry.essential === true,
    transmission: entry.transmitted === true ? "surveillance" : "local",
    aliases: [...(candidates[entry.key] ?? [])],
    displayOrder: index + 1,
    isActive: true,
  }));
}

/** The headers the reader itself cannot do without, whatever a registry says. */
export const READER_ESSENTIALS = [
  "patientIdentifier",
  "specimenDate",
  "specimenType",
  "organism",
] as const;

/** A facility's answer: platform header key → the column in its own file. */
export type ColumnMapping = Record<string, string | null>;

export interface MappingProblem {
  key: string;
  label: string;
  reason: "unmapped" | "absent" | "duplicate";
  detail: string;
}

/**
 * What is wrong with a proposed mapping, in the order a person would fix it.
 *
 * Three distinct faults, kept apart because they have different remedies:
 * a compulsory header nobody has answered, a header pointed at a column the
 * file does not have (a profile carried over from a file that has since
 * changed), and two headers pointed at the same column — which is occasionally
 * right, and far more often a dropdown left on its neighbour's answer.
 */
export function mappingProblems(
  headers: DataHeader[],
  mapping: ColumnMapping,
  availableColumns: string[],
): MappingProblem[] {
  const present = new Set(availableColumns.map((column) => column.toUpperCase()));
  const problems: MappingProblem[] = [];
  const used = new Map<string, string[]>();

  for (const header of headers) {
    if (!header.isActive) continue;
    const column = mapping[header.key] ?? null;

    if (!column) {
      if (header.isRequired) {
        problems.push({
          key: header.key,
          label: header.label,
          reason: "unmapped",
          detail: "Compulsory. Choose the column in your file that holds it.",
        });
      }
      continue;
    }

    if (!present.has(column.toUpperCase())) {
      problems.push({
        key: header.key,
        label: header.label,
        reason: "absent",
        detail: `This file has no column called ${column}.`,
      });
      continue;
    }

    used.set(column, [...(used.get(column) ?? []), header.label]);
  }

  for (const [column, labels] of used) {
    if (labels.length < 2) continue;
    problems.push({
      key: column,
      label: column,
      reason: "duplicate",
      detail: `${labels.join(" and ")} are both mapped to ${column}.`,
    });
  }

  return problems;
}

/** A mapping proposed from the registry's own alias lists. */
export function detectMapping(headers: DataHeader[], availableColumns: string[]): ColumnMapping {
  const byName = new Map(availableColumns.map((column) => [column.toUpperCase(), column]));
  const mapping: ColumnMapping = {};
  for (const header of headers) {
    if (!header.isActive) continue;
    mapping[header.key] = header.aliases.map((alias) => byName.get(alias.toUpperCase())).find(Boolean) ?? null;
  }
  return mapping;
}
