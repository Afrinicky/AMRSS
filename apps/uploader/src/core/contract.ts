/**
 * What the platform accepts, as the platform says it.
 *
 * Uploads stopped for days once already because the platform regrouped ages
 * and every uploader in the field kept sending the old groups: the schema
 * refused each batch whole and nothing reached the dashboards. The lesson is
 * that the uploader should not carry its own copy of the platform's
 * vocabulary. It reads `GET /ingestion/contract` at sign-in and on a timer,
 * groups ages the way it says, and checks every batch against it before it
 * leaves — so a mismatch is caught at the laboratory, named in a sentence,
 * and never costs a refused upload.
 *
 * The contract carries no patient data and nothing about this facility. It is
 * cached so an uploader started offline still follows the last grouping it
 * was told.
 */

import { type AgeBandRange, type AgeScheme, schemeIsComplete } from "./age";
import type { DeidentifiedIsolate } from "./deidentify";

export interface PlatformContract {
  version: string;
  payloadVersions: string[];
  minimumUploaderVersion: string;
  ageBands: AgeBandRange[];
  legacyAgeBands: string[];
  sexes: Array<{ value: string; label: string }>;
  careSettings: Array<{ value: string; label: string }>;
  results: Array<{ value: string; label: string }>;
  organismKingdoms: string[];
  /** When this machine last read it. */
  readAt?: string;
}

/**
 * Read the endpoint's JSON into a contract, or null if it is not one.
 *
 * Defensive on purpose: a proxy page, a platform mid-deploy or a version that
 * predates the endpoint must leave the uploader on the grouping it already
 * has, not on an empty one.
 */
export function parseContract(body: unknown): PlatformContract | null {
  if (!body || typeof body !== "object") return null;
  const raw = body as Record<string, unknown>;
  if (typeof raw.version !== "string" || !Array.isArray(raw.age_bands)) return null;

  const number = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  const choices = (value: unknown): Array<{ value: string; label: string }> =>
    Array.isArray(value)
      ? value
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .map((item) => ({ value: String(item.value ?? ""), label: String(item.label ?? item.value ?? "") }))
          .filter((item) => item.value !== "")
      : [];

  const ageBands: AgeBandRange[] = [];
  for (const item of raw.age_bands) {
    if (!item || typeof item !== "object") continue;
    const band = item as Record<string, unknown>;
    if (typeof band.value !== "string" || band.value === "") continue;
    const precision =
      band.precision === "date_of_birth" || band.precision === "years" ? band.precision : "any";
    ageBands.push({
      value: band.value,
      label: typeof band.label === "string" ? band.label : band.value,
      minDays: number(band.min_days),
      maxDays: number(band.max_days),
      minYears: number(band.min_years),
      maxYears: number(band.max_years),
      precision,
      fallback: band.fallback === true,
    });
  }
  if (ageBands.length === 0) return null;

  return {
    version: raw.version,
    payloadVersions: Array.isArray(raw.payload_versions) ? raw.payload_versions.map(String) : [],
    minimumUploaderVersion:
      typeof raw.minimum_uploader_version === "string" ? raw.minimum_uploader_version : "0.0.0",
    ageBands,
    legacyAgeBands: Array.isArray(raw.legacy_age_bands) ? raw.legacy_age_bands.map(String) : [],
    sexes: choices(raw.sexes),
    careSettings: choices(raw.care_settings),
    results: choices(raw.results),
    organismKingdoms: Array.isArray(raw.organism_kingdoms)
      ? raw.organism_kingdoms.map(String)
      : [],
  };
}

/** The contract's grouping, or null where it could not band every age. */
export function schemeFromContract(contract: PlatformContract | null): AgeScheme | null {
  if (!contract) return null;
  const scheme: AgeScheme = {
    version: `platform-${contract.version}`,
    source: "platform",
    bands: contract.ageBands,
  };
  return schemeIsComplete(scheme) ? scheme : null;
}

function versionTuple(version: string): number[] {
  return version.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
}

/** Whether this build is at least the version the platform requires. */
export function meetsMinimum(current: string, minimum: string): boolean {
  const a = versionTuple(current);
  const b = versionTuple(minimum);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
}

/**
 * What in a batch the platform would refuse, as sentences.
 *
 * Grouped by value, so five hundred records with the same problem are one
 * line, and run on the de-identified records — the exact thing that would be
 * sent. Empty means the batch is acceptable.
 */
export function preflight(
  isolates: readonly DeidentifiedIsolate[],
  contract: PlatformContract | null,
  uploaderVersion: string,
): string[] {
  if (!contract) return [];
  const problems: string[] = [];

  if (!meetsMinimum(uploaderVersion, contract.minimumUploaderVersion)) {
    problems.push(
      `The platform needs uploader ${contract.minimumUploaderVersion} or later, and this is ` +
        `${uploaderVersion}. Install the current uploader; nothing has been sent.`,
    );
  }

  const check = (
    label: string,
    allowed: ReadonlySet<string>,
    values: Iterable<string>,
  ): void => {
    if (allowed.size === 0) return;
    const unknown = new Map<string, number>();
    for (const value of values) {
      if (!allowed.has(value)) unknown.set(value, (unknown.get(value) ?? 0) + 1);
    }
    for (const [value, count] of unknown) {
      problems.push(
        `${count} ${count === 1 ? "record carries" : "records carry"} the ${label} '${value}', which the platform does not accept ` +
          `(it accepts ${[...allowed].join(", ")}).`,
      );
    }
  };

  check(
    "age group",
    new Set(contract.ageBands.map((band) => band.value)),
    isolates.map((isolate) => isolate.age_band),
  );
  check(
    "sex",
    new Set(contract.sexes.map((item) => item.value)),
    isolates.map((isolate) => isolate.sex),
  );
  check(
    "care setting",
    new Set(contract.careSettings.map((item) => item.value)),
    isolates.map((isolate) => isolate.care_setting),
  );
  check(
    "result",
    new Set(contract.results.map((item) => item.value)),
    isolates.flatMap((isolate) => isolate.ast_results.map((result) => result.result)),
  );
  return problems;
}
