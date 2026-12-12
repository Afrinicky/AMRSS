"use server";

import { revalidatePath } from "next/cache";

import { api } from "@/lib/api";

export interface Outcome {
  ok: boolean;
  message: string;
  /** Anything the platform wants said about the change it just made. */
  notes: string[];
}

// Not exported. A "use server" module may export async functions and nothing
// else; exporting a constant from here compiles and builds without complaint
// and then throws in the browser the first time the form is submitted.
const IDLE: Outcome = { ok: false, message: "", notes: [] };

/**
 * Publish a new reporting threshold, a new privacy floor, or both.
 *
 * Returns the outcome rather than redirecting, for the reason set out in the
 * submissions action: Next's router cache keys a page by pathname, so
 * redirecting to the path the form was posted from lands on the copy already
 * on screen and the change looks as though it did nothing.
 */
export async function saveThresholds(_previous: Outcome, form: FormData): Promise<Outcome> {
  const reporting = Number(form.get("reporting"));
  const smallCell = Number(form.get("small_cell"));
  const reason = String(form.get("reason") ?? "").trim();
  const effectiveFrom = String(form.get("effective_from") ?? "").trim();

  if (!Number.isInteger(reporting) || !Number.isInteger(smallCell)) {
    return { ...IDLE, message: "Both thresholds must be whole numbers of isolates." };
  }
  // Refused here as well as at the API, so the person is told before the round
  // trip rather than by a 422.
  if (reason.length < 3) {
    return {
      ...IDLE,
      message:
        "Say why the threshold is changing. It is recorded against the rule set and is what an epidemiologist reads when a figure moves.",
    };
  }

  try {
    const result = await api.saveThresholds({
      reporting,
      small_cell: smallCell,
      reason,
      ...(effectiveFrom ? { effective_from: effectiveFrom } : {}),
    });

    const published = result.published_versions;
    return {
      ok: true,
      message: published.length
        ? `Published ${published.join(" and ")}.`
        : "Nothing changed, so no new rule set was published.",
      notes: result.notes,
    };
  } catch (error) {
    return {
      ...IDLE,
      message: error instanceof Error ? error.message : "The thresholds could not be published.",
    };
  }
}
