/**
 * Age banding, in the Ghana Health Service grouping.
 *
 * One module, because the two halves of the uploader both band an age and must
 * not disagree: de-identification bands the age that leaves the building, and
 * local analysis bands the age it shows on the facility's own screens. A row
 * counted into one band here and another band there would make the laboratory's
 * figures and the national figures irreconcilable for no reason.
 *
 * The bands are the national ones (`AgeBand` in the platform's `models/enums`),
 * so they are also the bands the platform stores. Nothing here is a local
 * choice.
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

export type AgeBand =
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

/** In reporting order: youngest first, `unknown` last. */
export const AGE_BANDS: AgeBand[] = [
  "<28d",
  "1-11m",
  "<1y",
  "1-4",
  "5-9",
  "10-14",
  "15-19",
  "20-24",
  "25-29",
  "30-34",
  "35-39",
  "40-44",
  "45-49",
  "50-54",
  "55-59",
  "60-64",
  "65-69",
  "70-74",
  "75-79",
  "80+",
  "unknown",
];

/** Spelt out, because the three youngest bands do not read as ranges alone. */
export const AGE_BAND_LABELS: Record<AgeBand, string> = {
  "<28d": "Under 28 days",
  "1-11m": "1-11 months",
  "<1y": "Under 1 year (age in years only)",
  "1-4": "1-4 years",
  "5-9": "5-9 years",
  "10-14": "10-14 years",
  "15-19": "15-19 years",
  "20-24": "20-24 years",
  "25-29": "25-29 years",
  "30-34": "30-34 years",
  "35-39": "35-39 years",
  "40-44": "40-44 years",
  "45-49": "45-49 years",
  "50-54": "50-54 years",
  "55-59": "55-59 years",
  "60-64": "60-64 years",
  "65-69": "65-69 years",
  "70-74": "70-74 years",
  "75-79": "75-79 years",
  "80+": "80 years and over",
  unknown: "Age not recorded",
};

export function ageBandLabel(band: string): string {
  return AGE_BAND_LABELS[band as AgeBand] ?? band;
}

/** Where a band sorts in reporting order. An unrecognised value sorts last. */
export function ageBandOrder(band: string): number {
  const index = AGE_BANDS.indexOf(band as AgeBand);
  return index === -1 ? AGE_BANDS.length : index;
}

const FIVE_YEAR_BANDS: AgeBand[] = [
  "5-9",
  "10-14",
  "15-19",
  "20-24",
  "25-29",
  "30-34",
  "35-39",
  "40-44",
  "45-49",
  "50-54",
  "55-59",
  "60-64",
  "65-69",
  "70-74",
  "75-79",
];

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** The band a whole-year age falls in, for ages of one year and over. */
function bandFromYears(years: number): AgeBand {
  if (years < 1) return "<1y";
  if (years < 5) return "1-4";
  if (years >= 80) return "80+";
  // The two checks above leave 5 to 79, which indexes 0 to 14.
  return FIVE_YEAR_BANDS[Math.floor(years / 5) - 1]!;
}

/**
 * Band an age.
 *
 * `dateOfBirth` is used in preference to `ageYears` where a facility maps it,
 * because it is the only input that can separate a neonate from an infant. It
 * is ignored where either date is unusable, or where the date of birth falls
 * after the specimen date, in which case the recorded age is used instead.
 */
export function bandAge(
  ageYears: number | null,
  dateOfBirth: Date | null,
  on: Date | null,
): AgeBand {
  const sampled = on?.getTime() ?? NaN;
  const born = dateOfBirth?.getTime() ?? NaN;

  if (Number.isFinite(born) && Number.isFinite(sampled) && born <= sampled) {
    const days = Math.floor((sampled - born) / MS_PER_DAY);
    if (days < 28) return "<28d";
    const years = yearsBetween(dateOfBirth as Date, on as Date);
    if (years > 130) return "unknown";
    // Under a year and past the neonatal period, whatever the whole-year age
    // column happens to say.
    return years < 1 ? "1-11m" : bandFromYears(years);
  }

  if (ageYears === null || !Number.isFinite(ageYears) || ageYears < 0 || ageYears > 130) {
    return "unknown";
  }
  return bandFromYears(Math.floor(ageYears));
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
