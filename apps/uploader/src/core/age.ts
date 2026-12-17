/**
 * Age banding, in the Ghana Health Service grouping.
 *
 * One module, because the two halves of the uploader both band an age and must
 * not disagree: de-identification bands the age that leaves the building, and
 * local analysis bands the age it shows on the facility's own screens. A row
 * counted into one band here and another band there would make the laboratory's
 * figures and the national figures irreconcilable for no reason.
 *
 * The bands are the platform's (`AGE_BAND_RANGES` in its `models/enums`),
 * published in the ingestion contract and read at sign-in. What ships here is
 * the same grouping, standing in until the platform has been reached. Nothing
 * here is a local choice.
 *
 * Two rules govern the paediatric end, which is where precision is both
 * clinically useful and genuinely hard to come by:
 *
 * 1. **Days precision needs a date of birth.** `<28d` and `1-11m` can only be
 *    computed from a date of birth and the specimen date. A facility that maps
 *    no date of birth never produces either band.
 * 2. **An age of nought is not a neonate.** WHONET's `AGE` column holds whole
 *    years, so a 0 there could be two days or eleven months. The honest band is
 *    `<1y`, which keeps the isolate countable and makes the missing precision
 *    visible, rather than `unknown`, which discards a real age, or `<28d`,
 *    which invents one.
 */

/** The national bands, as the platform defined them when this was built. */
export type GhsAgeBand =
  | "<28d"
  | "1-11m"
  | "<1y"
  | "1-4"
  | "5-9"
  | "10-14"
  | "15-19"
  | "20-24"
  | "25-29"
  | "30-34"
  | "35-39"
  | "40-44"
  | "45-49"
  | "50-54"
  | "55-59"
  | "60-64"
  | "65-69"
  | "70-74"
  | "75-79"
  | "80+"
  | "unknown";

/**
 * A band value. A string rather than the union above, because the bands are
 * the platform's to define: the uploader reads them from the published
 * contract at sign-in and groups each age the way the platform says, so a
 * programme that regroups ages next year does not need a new installer and
 * cannot break uploads by doing so.
 */
export type AgeBand = string;

/** One band, as the platform's contract publishes it. */
export interface AgeBandRange {
  value: string;
  label: string;
  minDays: number | null;
  maxDays: number | null;
  minYears: number | null;
  maxYears: number | null;
  /** `date_of_birth`: only computable from a date of birth. `years`: only
   * from a whole-year age. `any`: from either. */
  precision: "date_of_birth" | "years" | "any";
  /** The band an age falls into when no other one fits. */
  fallback: boolean;
}

/**
 * A way of grouping ages.
 *
 * `builtin` is the grouping this installer shipped with, which is the
 * platform's own as of this release; `platform` is what the contract said at
 * the last sign-in; `legacy` is the grouping uploaders sent before the
 * platform adopted the Ghana Health Service bands, kept only so a record sent
 * that way can be recognised and refreshed.
 */
export interface AgeScheme {
  version: string;
  source: "builtin" | "platform" | "legacy";
  bands: AgeBandRange[];
}

const FIVE_YEAR_STARTS = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75];

function range(
  value: string,
  label: string,
  bounds: Partial<Pick<AgeBandRange, "minDays" | "maxDays" | "minYears" | "maxYears">>,
  precision: AgeBandRange["precision"] = "any",
): AgeBandRange {
  return {
    value,
    label,
    minDays: bounds.minDays ?? null,
    maxDays: bounds.maxDays ?? null,
    minYears: bounds.minYears ?? null,
    maxYears: bounds.maxYears ?? null,
    precision,
    fallback: false,
  };
}

/** The national bands, identical to the platform's `AGE_BAND_RANGES`. */
export const BUILTIN_SCHEME: AgeScheme = {
  version: "builtin-ghs-2026",
  source: "builtin",
  bands: [
    range("<28d", "Under 28 days", { minDays: 0, maxDays: 27 }, "date_of_birth"),
    range("1-11m", "1-11 months", { minDays: 28, maxYears: 0 }, "date_of_birth"),
    range("<1y", "Under 1 year (age in years only)", { minYears: 0, maxYears: 0 }, "years"),
    range("1-4", "1-4 years", { minYears: 1, maxYears: 4 }),
    ...FIVE_YEAR_STARTS.map((low) =>
      range(`${low}-${low + 4}`, `${low}-${low + 4} years`, { minYears: low, maxYears: low + 4 }),
    ),
    range("80+", "80 years and over", { minYears: 80 }),
    { ...range("unknown", "Age not recorded", {}), fallback: true },
  ],
};

/** What uploaders before the national bands sent. Recognised, never sent. */
export const LEGACY_SCHEME: AgeScheme = {
  version: "legacy-5-band",
  source: "legacy",
  bands: [
    range("<5", "Under 5", { minYears: 0, maxYears: 4 }),
    range("5-14", "5-14", { minYears: 5, maxYears: 14 }),
    range("15-44", "15-44", { minYears: 15, maxYears: 44 }),
    range("45-64", "45-64", { minYears: 45, maxYears: 64 }),
    range("65+", "65 and over", { minYears: 65 }),
    { ...range("unknown", "Age not recorded", {}), fallback: true },
  ],
};

let active: AgeScheme = BUILTIN_SCHEME;

/** The grouping in force: the platform's where it has been read. */
export function activeAgeScheme(): AgeScheme {
  return active;
}

/**
 * Adopt the platform's grouping.
 *
 * A scheme that would leave an age with nowhere to go is refused and the one
 * in force kept: a grouping with a hole in it would send records the platform
 * cannot file, which is the failure this exists to end.
 */
export function setAgeScheme(scheme: AgeScheme | null): boolean {
  if (scheme === null) {
    active = BUILTIN_SCHEME;
    return true;
  }
  if (!schemeIsComplete(scheme)) return false;
  active = scheme;
  return true;
}

/** Every whole-year age from 0 to 130 lands in exactly one band, and there
 * is a fallback for the ages that cannot be read. */
export function schemeIsComplete(scheme: AgeScheme): boolean {
  if (!scheme.bands.some((band) => band.fallback)) return false;
  for (let years = 0; years <= 130; years += 1) {
    const hits = scheme.bands.filter((band) => !band.fallback && fitsYears(band, years));
    if (hits.length !== 1) return false;
  }
  return true;
}

/** In reporting order: youngest first, the fallback last. */
export function ageBands(scheme: AgeScheme = active): string[] {
  return [
    ...scheme.bands.filter((band) => !band.fallback).map((band) => band.value),
    ...scheme.bands.filter((band) => band.fallback).map((band) => band.value),
  ];
}

export function ageBandLabel(band: string): string {
  return (
    active.bands.find((entry) => entry.value === band)?.label ??
    BUILTIN_SCHEME.bands.find((entry) => entry.value === band)?.label ??
    band
  );
}

/** Where a band sorts in reporting order. An unrecognised value sorts last. */
export function ageBandOrder(band: string): number {
  const order = ageBands();
  const index = order.indexOf(band);
  return index === -1 ? order.length : index;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function fitsYears(band: AgeBandRange, years: number): boolean {
  if (band.precision === "date_of_birth") return false;
  if (band.minYears === null && band.maxYears === null) return false;
  return (
    (band.minYears === null || years >= band.minYears) &&
    (band.maxYears === null || years <= band.maxYears)
  );
}

function fitsBirth(band: AgeBandRange, days: number, years: number): boolean {
  if (band.precision === "years") return false;
  if (
    band.minDays === null &&
    band.maxDays === null &&
    band.minYears === null &&
    band.maxYears === null
  ) {
    return false;
  }
  return (
    (band.minDays === null || days >= band.minDays) &&
    (band.maxDays === null || days <= band.maxDays) &&
    (band.minYears === null || years >= band.minYears) &&
    (band.maxYears === null || years <= band.maxYears)
  );
}

function fallbackOf(scheme: AgeScheme): string {
  return scheme.bands.find((band) => band.fallback)?.value ?? "unknown";
}

/**
 * Band an age under a given grouping.
 *
 * `dateOfBirth` is used in preference to `ageYears` where a facility maps it,
 * because it is the only input that can separate a neonate from an infant. It
 * is ignored where either date is unusable, or where the date of birth falls
 * after the specimen date, in which case the recorded age is used instead.
 *
 * The exact age is used here and goes no further: what leaves the laboratory
 * is the band.
 */
export function bandAgeWith(
  scheme: AgeScheme,
  ageYears: number | null,
  dateOfBirth: Date | null,
  on: Date | null,
): AgeBand {
  if (scheme.source === "legacy") return legacyBand(ageYears, dateOfBirth, on);

  const sampled = on?.getTime() ?? NaN;
  const born = dateOfBirth?.getTime() ?? NaN;

  if (Number.isFinite(born) && Number.isFinite(sampled) && born <= sampled) {
    const days = Math.floor((sampled - born) / MS_PER_DAY);
    const years = yearsBetween(dateOfBirth as Date, on as Date);
    if (years > 130) return fallbackOf(scheme);
    return (
      scheme.bands.find((band) => !band.fallback && fitsBirth(band, days, years))?.value ??
      fallbackOf(scheme)
    );
  }

  if (ageYears === null || !Number.isFinite(ageYears) || ageYears < 0 || ageYears > 130) {
    return fallbackOf(scheme);
  }
  const years = Math.floor(ageYears);
  return (
    scheme.bands.find((band) => !band.fallback && fitsYears(band, years))?.value ??
    fallbackOf(scheme)
  );
}

/** Band an age under the grouping in force. */
export function bandAge(
  ageYears: number | null,
  dateOfBirth: Date | null,
  on: Date | null,
): AgeBand {
  return bandAgeWith(active, ageYears, dateOfBirth, on);
}

/**
 * Exactly what uploaders before the national bands computed, including their
 * preference for the recorded age over a date of birth. Only ever used to
 * recognise a record sent that way, never to send one.
 */
function legacyBand(ageYears: number | null, dateOfBirth: Date | null, on: Date | null): string {
  const age =
    ageYears ?? (dateOfBirth && on ? yearsBetween(dateOfBirth, on) : null);
  if (age === null || Number.isNaN(age) || age < 0 || age > 130) return "unknown";
  if (age < 5) return "<5";
  if (age < 15) return "5-14";
  if (age < 45) return "15-44";
  if (age < 65) return "45-64";
  return "65+";
}

/** Whole years elapsed, counted by calendar date rather than by elapsed days. */
function yearsBetween(from: Date, to: Date): number {
  let years = to.getUTCFullYear() - from.getUTCFullYear();
  const monthDelta = to.getUTCMonth() - from.getUTCMonth();
  if (monthDelta < 0 || (monthDelta === 0 && to.getUTCDate() < from.getUTCDate())) {
    years -= 1;
  }
  return years;
}
