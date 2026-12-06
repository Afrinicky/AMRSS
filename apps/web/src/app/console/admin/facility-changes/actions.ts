"use server";

import { revalidatePath } from "next/cache";

import { ApiError, api } from "@/lib/api";

/**
 * Ruling on a correction a laboratory has proposed.
 *
 * Both decisions go through one action because they differ in one word and in
 * one rule: a rejection has to say why, an approval need not. Everything else
 * — who may decide, whether the request is still pending, writing the fields
 * into the register, the audit entry — is the API's, because the uploader
 * reaches the same endpoints and a rule enforced here would be one it could
 * walk around (SDD 7).
 *
 * The outcome is *returned* rather than carried back on the query string. A
 * redirect to the same path with `?ok=…` looks like it should work and does
 * not: the router caches a page by its pathname, so the navigation lands on
 * the copy already on screen and the administrator is told nothing — the
 * decision is recorded and the page says it is still pending. Returning the
 * result puts it beside the request it belongs to, with no navigation to get
 * wrong.
 */

export interface Outcome {
  ok: boolean;
  message: string;
}

export async function decideFacilityChange(_previous: Outcome, form: FormData): Promise<Outcome> {
  const requestId = String(form.get("request_id") ?? "").trim();
  const decision = String(form.get("decision") ?? "").trim();
  const reason = String(form.get("reason") ?? "").trim();

  if (!requestId || (decision !== "approve" && decision !== "reject")) {
    return { ok: false, message: "No decision was identified." };
  }
  // The API refuses a rejection with no reason. Saying so here names the field
  // and costs a round trip less — and the laboratory is the one who reads it,
  // so it has to be worth reading.
  if (decision === "reject" && reason.length < 3) {
    return { ok: false, message: "Say why it is being rejected — the laboratory is shown this." };
  }

  let facility: string;
  try {
    const applied = await api.decideFacilityChange(requestId, decision, reason);
    facility = applied.facility_name;
  } catch (error) {
    return {
      ok: false,
      message: error instanceof ApiError ? error.message : "The decision could not be recorded.",
    };
  }

  revalidatePath("/console/admin/facility-changes");
  revalidatePath("/console/admin");
  return {
    ok: true,
    message:
      decision === "approve"
        ? `Applied to ${facility}. Its uploader takes the change at the next sign-in.`
        : `Rejected. ${facility} can propose a corrected version.`,
  };
}
