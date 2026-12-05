"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { ApiError, api, type ReportRequest } from "@/lib/api";

/**
 * Generating a report.
 *
 * Every rule lives at the API: which periods exist, how a calendar period's
 * bounds are derived from a date inside it, and — the one that matters — that a
 * request is pinned to the narrowest scope the caller may read, so asking for a
 * neighbouring district's report is refused rather than quietly answered with
 * one's own. This turns the form into a request and a refusal into a sentence.
 *
 * The period arithmetic is deliberately *not* done here. A quarter is derived
 * from any date inside it by the same function that titles the report, so the
 * form sends the month, quarter or year the user chose and the API decides what
 * that means. Two implementations of "which quarter is this" is one too many.
 */

const PAGE = "/console/reports";

const PERIODS = new Set(["monthly", "quarterly", "annual", "ad_hoc"]);

function text(form: FormData, field: string): string | undefined {
  const value = String(form.get(field) ?? "").trim();
  return value === "" ? undefined : value;
}

function back(message: string, kind: "error" | "ok" = "error"): never {
  redirect(`${PAGE}?${kind}=${encodeURIComponent(message)}`);
}

export async function generateReport(form: FormData): Promise<void> {
  const period = text(form, "period") ?? "monthly";
  if (!PERIODS.has(period)) back("Choose a reporting period.");

  const payload: ReportRequest = {
    period: period as ReportRequest["period"],
    district_id: text(form, "district_id") ?? null,
    facility_id: text(form, "facility_id") ?? null,
    notes: text(form, "notes") ?? null,
  };

  if (period === "ad_hoc") {
    const from = text(form, "period_start");
    const to = text(form, "period_end");
    if (!from || !to) back("Choose both the first and the last day of the period.");
    if (to < from) back("The period cannot end before it starts.");
    payload.period_start = from;
    payload.period_end = to;
  } else {
    // One date inside the period is the whole input. A month control gives
    // "2026-07", a quarter and a year are assembled from their selects into the
    // first day of the period — in each case a date the API can place.
    const anchor = text(form, "anchor");
    if (!anchor) back("Choose the period to report on.");
    payload.anchor = anchor.length === 7 ? `${anchor}-01` : anchor;
  }

  let title: string;
  try {
    const report = await api.generateReport(payload);
    title = report.title;
  } catch (error) {
    back(
      error instanceof ApiError
        ? error.message
        : "The report could not be generated. Try again in a moment.",
    );
  }

  revalidatePath(PAGE);
  back(`${title} generated. It is in the list below, in all three formats.`, "ok");
}
