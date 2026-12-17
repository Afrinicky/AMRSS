/**
 * Matching a laboratory's own headers and codes to the platform's, on its own.
 *
 * WHONET is configured, not installed: one laboratory's SPEC_DATE is the next
 * one's DATE_SPEC, one types "E.coli" where another picks `eco`, and a
 * configuration gains an antimicrobial between one year and the next. A
 * mapping that has to be redone by hand every time any of that happens is a
 * mapping that is out of date most of the time, and an out-of-date mapping is
 * what held back whole batches as must-fix.
 *
 * So the uploader matches what it can and says how sure it is:
 *
 * - **high** — an exact match after the spelling differences that never
 *   change the meaning (case, spaces, punctuation, a known alias, a name
 *   written out in full). Applied on its own, recorded, and shown on the
 *   Code mapping screen so a person can undo it.
 * - **medium** / **low** — plausible, not certain. Offered as a suggestion
 *   and never applied without a person.
 *
 * Nothing here guesses between two candidates: a tie is not a match.
 */

import {
  ANTIBIOTICS,
  type AntibioticEntry,
  canonicalAntibioticCode,
  canonicalOrganismCode,
  canonicalSpecimenCode,
  careSettingOf,
  lookupAntibiotic,
  lookupOrganism,
  lookupSpecimen,
  ORGANISMS,
  type OrganismEntry,
  SPECIMEN_TYPES,
  type SpecimenEntry,
} from "./dictionary";
import type { ColumnMapping, DataHeader } from "./fields";

export type Confidence = "high" | "medium" | "low";

export interface Suggestion {
  code: string;
  name: string;
  confidence: Confidence;
  reason: string;
}

export type CodeKind = "organism" | "specimen" | "antibiotic";

/** Letters and digits only, lower case: the parts of a spelling that carry meaning. */
export function squash(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/** Sørensen–Dice over letter pairs: 1 for identical, 0 for nothing shared. */
export function similarity(a: string, b: string): number {
  const left = squash(a);
  const right = squash(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.length < 2 || right.length < 2) return 0;
  const pairs = (text: string): Map<string, number> => {
    const counts = new Map<string, number>();
    for (let index = 0; index < text.length - 1; index += 1) {
      const pair = text.slice(index, index + 2);
      counts.set(pair, (counts.get(pair) ?? 0) + 1);
    }
    return counts;
  };
  const a2 = pairs(left);
  const b2 = pairs(right);
  let shared = 0;
  for (const [pair, count] of a2) shared += Math.min(count, b2.get(pair) ?? 0);
  return (2 * shared) / (left.length - 1 + (right.length - 1));
}

/* ------------------------------------------------------------------ *
 * Codes.
 * ------------------------------------------------------------------ */

/** Whether a code is one the dictionary in force holds, aliases applied. */
export function isKnown(kind: CodeKind, code: string): boolean {
  const token = code.trim();
  if (!token) return false;
  if (kind === "organism") return lookupOrganism(canonicalOrganismCode(token)) !== null;
  if (kind === "specimen") return lookupSpecimen(canonicalSpecimenCode(token)) !== null;
  return lookupAntibiotic(canonicalAntibioticCode(token)) !== null;
}

/** "Escherichia coli" → ["ecoli", "escherichiacoli"]: how a bench abbreviates a species. */
function organismSpellings(entry: OrganismEntry): string[] {
  const spellings = [squash(entry.name)];
  const words = entry.name.split(/\s+/).filter(Boolean);
  if (words.length >= 2 && /^[A-Z]/.test(words[0]!)) {
    spellings.push(squash(`${words[0]![0]}${words.slice(1).join("")}`));
  }
  // "Salmonella species" is also "Salmonella spp", "Salmonella sp" and plain "Salmonella".
  if (/\b(species|spp\.?|sp\.?)$/i.test(entry.name) && words[0]) {
    spellings.push(squash(words[0]), squash(`${words[0]} spp`), squash(`${words[0]} sp`));
  }
  return [...new Set(spellings.filter(Boolean))];
}

interface Candidate {
  code: string;
  name: string;
  spellings: string[];
}

function candidates(kind: CodeKind): Candidate[] {
  if (kind === "organism") {
    return ORGANISMS.map((entry) => ({
      code: entry.code,
      name: entry.name,
      spellings: organismSpellings(entry),
    }));
  }
  if (kind === "specimen") {
    return SPECIMEN_TYPES.map((entry: SpecimenEntry) => ({
      code: entry.code,
      name: entry.name,
      spellings: [squash(entry.name)],
    }));
  }
  return ANTIBIOTICS.map((entry: AntibioticEntry) => ({
    code: entry.code,
    name: entry.name,
    spellings: [squash(entry.name), squash(entry.name.replace(/-/g, " "))],
  }));
}

/**
 * The best match for a code the dictionary does not hold, or null.
 *
 * Tried in order of certainty, and the first strategy that finds exactly one
 * answer wins:
 *
 * 1. The code with WHONET decoration removed — `kpn.`, `eco-1`, ` sau ` —
 *    is a code the dictionary holds.
 * 2. The code is a name or a bench abbreviation of one — "E.coli", "Urine",
 *    "Klebsiella pneumoniae", "Amoxicillin-sulbactam".
 * 3. A name close enough in spelling (a typo, a plural) to be worth asking
 *    about. Never applied without a person.
 */
export function suggestCode(kind: CodeKind, local: string): Suggestion | null {
  const token = local.trim();
  if (!token || isKnown(kind, token)) return null;
  const pool = candidates(kind);

  // 1. Decoration around a real code.
  const bare = kind === "antibiotic" ? token.toUpperCase().replace(/[^A-Z0-9]/g, "") : token.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (bare && bare !== token && isKnown(kind, bare)) {
    const code = canonical(kind, bare);
    return {
      code,
      name: nameOf(pool, code),
      confidence: "high",
      reason: `"${token}" is the code ${code} with punctuation or spaces around it.`,
    };
  }
  const head = /^([a-z]{3})[^a-z0-9]/i.exec(token)?.[1];
  if (kind === "organism" && head && isKnown(kind, head)) {
    const code = canonical(kind, head);
    return {
      code,
      name: nameOf(pool, code),
      confidence: "medium",
      reason: `"${token}" begins with the WHONET code ${code}; the rest may be a local qualifier.`,
    };
  }

  // 2. A name, or a bench abbreviation of one.
  const spelled = squash(token);
  const exact = pool.filter((candidate) => candidate.spellings.includes(spelled));
  const exactCodes = [...new Set(exact.map((candidate) => candidate.code))];
  if (exactCodes.length === 1) {
    const match = exact[0]!;
    return {
      code: match.code,
      name: match.name,
      confidence: "high",
      reason: `"${token}" is how ${match.name} is written out.`,
    };
  }

  // 3. Close in spelling. Only a clear winner is offered.
  const ranked = pool
    .map((candidate) => ({
      candidate,
      score: Math.max(...candidate.spellings.map((spelling) => similarity(spelling, spelled))),
    }))
    .sort((a, b) => b.score - a.score);
  const [best, next] = ranked;
  if (!best || best.score < 0.7) return null;
  if (next && next.candidate.code !== best.candidate.code && best.score - next.score < 0.08) return null;
  return {
    code: best.candidate.code,
    name: best.candidate.name,
    confidence: best.score >= 0.88 ? "medium" : "low",
    reason: `"${token}" is spelt much like ${best.candidate.name}.`,
  };
}

function canonical(kind: CodeKind, code: string): string {
  if (kind === "organism") return canonicalOrganismCode(code);
  if (kind === "specimen") return canonicalSpecimenCode(code);
  return canonicalAntibioticCode(code);
}

function nameOf(pool: Candidate[], code: string): string {
  return pool.find((candidate) => candidate.code === code)?.name ?? code;
}

/* ------------------------------------------------------------------ *
 * Coded values that are not dictionary codes.
 * ------------------------------------------------------------------ */

const SEX_WORDS: Record<string, "male" | "female" | "unknown"> = {
  m: "male",
  male: "male",
  man: "male",
  boy: "male",
  "1": "male",
  f: "female",
  female: "female",
  woman: "female",
  girl: "female",
  w: "female",
  "2": "female",
  u: "unknown",
  unk: "unknown",
  unknown: "unknown",
  x: "unknown",
  "?": "unknown",
  "0": "unknown",
  "9": "unknown",
  na: "unknown",
};

/** What a sex value reads as without any mapping. */
export function readSex(value: string): "male" | "female" | "unknown" | null {
  const token = value.trim().toLowerCase();
  if (["m", "male", "1"].includes(token)) return "male";
  if (["f", "female", "2"].includes(token)) return "female";
  return null;
}

export function suggestSex(value: string): Suggestion | null {
  const token = value.trim().toLowerCase();
  if (!token || readSex(token)) return null;
  const match = SEX_WORDS[token] ?? SEX_WORDS[squash(token)];
  if (!match) return null;
  return {
    code: match,
    name: match[0]!.toUpperCase() + match.slice(1),
    confidence: "high",
    reason: `"${value}" is a usual way of recording ${match === "unknown" ? "an unrecorded sex" : match}.`,
  };
}

export function suggestCareSetting(value: string): Suggestion | null {
  const token = value.trim().toLowerCase();
  if (!token || careSettingOf(token) !== "unknown") return null;
  const squashed = squash(token);
  const inpatient = /(ward|icu|nicu|picu|hdu|theatre|admi|inpat|^in)/.test(squashed);
  const outpatient = /(opd|clinic|outpat|^out|casual|ambul)/.test(squashed);
  if (inpatient === outpatient) return null;
  const code = inpatient ? "IPD" : "OPD";
  return {
    code,
    name: inpatient ? "Inpatient" : "Outpatient",
    confidence: "medium",
    reason: `"${value}" reads like ${inpatient ? "a ward or admitted patient" : "a clinic or outpatient"}.`,
  };
}

/* ------------------------------------------------------------------ *
 * Headers.
 * ------------------------------------------------------------------ */

export interface ColumnSuggestion {
  column: string;
  confidence: Confidence;
  reason: string;
}

/**
 * The column in this file that most plausibly holds a header, or null.
 *
 * An alias the programme lists is certain; a column whose name is the
 * header's name or one of its aliases once spaces and punctuation are set
 * aside is as good; one spelt nearly like it is a suggestion.
 */
export function suggestColumn(
  header: DataHeader,
  columns: readonly string[],
  taken: ReadonlySet<string> = new Set(),
): ColumnSuggestion | null {
  const free = columns.filter((column) => !taken.has(column));
  const byUpper = new Map(free.map((column) => [column.toUpperCase(), column]));
  for (const alias of header.aliases) {
    const hit = byUpper.get(alias.toUpperCase());
    if (hit) return { column: hit, confidence: "high", reason: `${hit} is a name the programme lists for ${header.label}.` };
  }

  const names = [header.key, header.label, ...header.aliases].map(squash).filter(Boolean);
  const exact = free.filter((column) => names.includes(squash(column)));
  if (exact.length === 1) {
    return {
      column: exact[0]!,
      confidence: "high",
      reason: `${exact[0]} is ${header.label} with different spacing or punctuation.`,
    };
  }

  const ranked = free
    .map((column) => ({
      column,
      score: Math.max(0, ...names.map((name) => similarity(name, column))),
    }))
    .sort((a, b) => b.score - a.score);
  const [best, next] = ranked;
  if (!best || best.score < 0.75) return null;
  if (next && best.score - next.score < 0.08) return null;
  return {
    column: best.column,
    confidence: best.score >= 0.9 ? "medium" : "low",
    reason: `${best.column} is spelt much like ${header.label}.`,
  };
}

export interface HeaderRepair {
  key: string;
  label: string;
  from: string | null;
  to: string;
  reason: string;
}

/**
 * Keep a mapping working when the file changes underneath it.
 *
 * Two cases, both only with a certain answer:
 *
 * - a header points at a column the file no longer has, and exactly one
 *   column that certainly holds it is free — WHONET renamed or the facility
 *   reconfigured;
 * - a header nobody has answered, and the file has gained a column the
 *   programme lists for it — unless the facility deliberately left it unset.
 *
 * Everything else is left for a person, and the screen says what is waiting.
 */
export function repairHeaders(
  headers: readonly DataHeader[],
  mapping: ColumnMapping,
  columns: readonly string[],
  deliberatelyUnset: ReadonlySet<string> = new Set(),
): { mapping: ColumnMapping; repairs: HeaderRepair[] } {
  const present = new Set(columns.map((column) => column.toUpperCase()));
  const next: ColumnMapping = { ...mapping };
  const taken = new Set(
    Object.values(next).filter((value): value is string => Boolean(value) && present.has(value!.toUpperCase())),
  );
  const repairs: HeaderRepair[] = [];

  for (const header of headers) {
    if (!header.isActive) continue;
    const current = next[header.key] ?? null;
    const vanished = current !== null && !present.has(current.toUpperCase());
    const unanswered = current === null && !deliberatelyUnset.has(header.key);
    if (!vanished && !unanswered) continue;

    const suggestion = suggestColumn(header, columns, taken);
    if (!suggestion || suggestion.confidence !== "high") continue;
    // A newly answered optional header takes an alias match only: a column
    // spelt like a header's label is not reason enough to start reading it.
    if (unanswered && !header.aliases.some((alias) => alias.toUpperCase() === suggestion.column.toUpperCase())) {
      continue;
    }
    next[header.key] = suggestion.column;
    taken.add(suggestion.column);
    repairs.push({
      key: header.key,
      label: header.label,
      from: current,
      to: suggestion.column,
      reason: vanished
        ? `${current} is no longer in the file; ${suggestion.reason}`
        : suggestion.reason,
    });
  }
  return { mapping: next, repairs };
}
