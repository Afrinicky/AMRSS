"use server";

import { api } from "@/lib/api";

export interface Outcome {
  ok: boolean;
  message: string;
  /** Anything the platform wants said about the change it just made. */
  notes: string[];
}

// Not exported. A "use server" module may export async functions and nothing
// else; exporting a constant from here compiles and builds without complaint
// and then throws in the browser the first time a form is submitted.
const IDLE: Outcome = { ok: false, message: "", notes: [] };

/** Comma or newline separated, in the order detection should try them. */
function readAliases(raw: FormDataEntryValue | null): string[] {
  return String(raw ?? "")
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function failed(error: unknown, fallback: string): Outcome {
  return { ...IDLE, message: error instanceof Error ? error.message : fallback };
}

/**
 * Add a programme-defined header.
 *
 * Returns the outcome rather than redirecting: Next's router cache keys a page
 * by pathname, so redirecting to the path the form was posted from lands on the
 * copy already on screen and the change looks as though it did nothing.
 */
export async function createHeader(_previous: Outcome, form: FormData): Promise<Outcome> {
  const label = String(form.get("label") ?? "").trim();
  if (label.length < 2) {
    return { ...IDLE, message: "A name of at least two characters is required." };
  }

  try {
    const result = await api.createPlatformField({
      label,
      description: String(form.get("description") ?? "").trim(),
      group: String(form.get("group") ?? ""),
      data_type: String(form.get("data_type") ?? ""),
      aliases: readAliases(form.get("aliases")),
      is_required: form.get("is_required") === "on",
      transmission: form.get("transmission") === "surveillance" ? "surveillance" : "local",
    });
    return { ok: true, message: `${label} added.`, notes: result.notes };
  } catch (error) {
    return failed(error, "The header could not be added.");
  }
}

/** Change one header. Only the properties the form carries are submitted. */
export async function updateHeader(_previous: Outcome, form: FormData): Promise<Outcome> {
  const key = String(form.get("key") ?? "");
  const builtin = form.get("is_builtin") === "true";

  try {
    const result = await api.updatePlatformField(key, {
      label: String(form.get("label") ?? "").trim(),
      description: String(form.get("description") ?? "").trim(),
      aliases: readAliases(form.get("aliases")),
      is_required: form.get("is_required") === "on",
      is_active: form.get("is_active") === "on",
      // A built-in header's transmission is decided in the uploader, so the
      // form does not offer it and the request does not carry it.
      ...(builtin
        ? {}
        : { transmission: form.get("transmission") === "surveillance" ? "surveillance" : "local" }),
    });
    return {
      ok: true,
      message: result.changed.length ? `Saved: ${result.changed.join(", ")}.` : "Nothing changed.",
      notes: result.notes,
    };
  } catch (error) {
    return failed(error, "The header could not be saved.");
  }
}

/** Remove a programme-defined header outright. Built-in headers are retired. */
export async function removeHeader(_previous: Outcome, form: FormData): Promise<Outcome> {
  const key = String(form.get("key") ?? "");
  try {
    await api.removePlatformField(key);
    return { ok: true, message: "Header removed.", notes: [] };
  } catch (error) {
    return failed(error, "The header could not be removed.");
  }
}
