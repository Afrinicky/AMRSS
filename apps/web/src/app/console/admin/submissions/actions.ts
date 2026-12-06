"use server";

import { revalidatePath } from "next/cache";

import { api } from "@/lib/api";

export interface Outcome {
  ok: boolean;
  message: string;
}

/**
 * Record a decision on a batch.
 *
 * Returns the outcome rather than redirecting. A server action that redirects
 * to the path it was called from lands on the copy Next's router cache already
 * holds, so the decision is written and the screen still shows the batch
 * waiting — which is exactly the silent-success shape this queue exists to
 * remove. The client refreshes on a successful outcome instead.
 */
export async function decideBatch(_previous: Outcome, form: FormData): Promise<Outcome> {
  const batchId = String(form.get("batch_id") ?? "");
  const toStatus = String(form.get("to_status") ?? "");
  const reason = String(form.get("reason") ?? "").trim();

  if (!batchId || !toStatus) {
    return { ok: false, message: "Nothing was decided: the form was incomplete." };
  }
  // The API refuses an empty reason, and refusing here as well means the
  // reviewer is told before the round trip rather than by a 422.
  if (reason.length < 3) {
    return {
      ok: false,
      message: "Say what you checked and what you concluded. It is recorded against the batch.",
    };
  }

  try {
    const batch = await api.transitionBatch(batchId, toStatus, reason);
    revalidatePath("/console/admin/submissions");
    revalidatePath("/console/admin");
    return {
      ok: true,
      message: `${batch.facility_code} is now ${batch.status.replaceAll("_", " ")}.`,
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "The decision could not be recorded.",
    };
  }
}
