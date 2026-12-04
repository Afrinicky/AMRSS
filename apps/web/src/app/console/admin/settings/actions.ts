"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { ApiError, api } from "@/lib/api";

/**
 * Settings writes.
 *
 * Validation lives in the API, not here. These functions turn a form into a
 * payload and a refusal into a sentence — the rule that amber must sit below
 * red is enforced where the value is stored, because the console is not the
 * only client and a rule enforced here would be a rule a script could skip.
 */

const PAGE = "/console/admin/settings";

function back(message: string, kind: "error" | "ok" = "error"): never {
  redirect(`${PAGE}?${kind}=${encodeURIComponent(message)}`);
}

function describe(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function number(form: FormData, field: string): number | undefined {
  const raw = String(form.get(field) ?? "").trim();
  if (raw === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

export async function saveResistanceBands(form: FormData): Promise<void> {
  const amber = number(form, "amber_at");
  const red = number(form, "red_at");
  const minimum = number(form, "minimum_isolates");
  if (amber === undefined || red === undefined || minimum === undefined) {
    back("Give a number for each of the three fields.");
  }

  try {
    await api.saveSetting("map.resistance_bands", {
      amber_at: amber,
      red_at: red,
      minimum_isolates: minimum,
    });
  } catch (error) {
    back(describe(error, "The colour bands could not be saved."));
  }

  revalidatePath(PAGE);
  back("Colour bands saved.", "ok");
}

export async function saveAlertPhenotypes(form: FormData): Promise<void> {
  const codes = form.getAll("codes").map(String);
  const window = number(form, "window_days");

  try {
    await api.saveSetting("map.alert_phenotypes", {
      codes,
      window_days: window ?? 30,
    });
  } catch (error) {
    back(describe(error, "The alert phenotypes could not be saved."));
  }

  revalidatePath(PAGE);
  back("Alert phenotypes saved.", "ok");
}

export async function saveWatchList(form: FormData): Promise<void> {
  const ids = form.getAll("organism_ids").map(String);

  try {
    await api.saveWatchList(ids);
  } catch (error) {
    back(describe(error, "The watch list could not be saved."));
  }

  revalidatePath(PAGE);
  back(
    ids.length === 1 ? "Watch list saved: 1 organism." : `Watch list saved: ${ids.length} organisms.`,
    "ok",
  );
}
