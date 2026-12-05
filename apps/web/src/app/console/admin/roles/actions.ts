"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { ApiError, api } from "@/lib/api";

/**
 * Defining roles.
 *
 * Every rule lives at the API and is tested there: only the national authority
 * defines a role, a custom role cannot carry more than the tier it is built on,
 * one still held by accounts cannot be deleted, a built-in tier cannot be
 * deleted at all, and the superadmin tier cannot be changed — so that there is
 * always an account able to undo a change made here. These functions carry the
 * session and turn a refusal into a sentence somebody can act on.
 */

const PAGE = "/console/admin/roles";

function text(form: FormData, field: string): string | undefined {
  const value = String(form.get(field) ?? "").trim();
  return value === "" ? undefined : value;
}

function back(message: string, kind: "error" | "ok" = "error"): never {
  redirect(`${PAGE}?${kind}=${encodeURIComponent(message)}`);
}

function describe(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

/** The checked boxes, as permission strings.
 *
 * `getAll` rather than `get`: a form of checkboxes sharing one name submits one
 * entry per checked box and nothing for the rest, so the absent ones are the
 * answer as much as the present ones are. */
function permissions(form: FormData): string[] {
  return form
    .getAll("permissions")
    .map((value) => String(value).trim())
    .filter(Boolean);
}

export async function createRole(form: FormData): Promise<void> {
  const name = text(form, "name");
  const base_role = text(form, "base_role");
  if (!name || !base_role) back("A role needs a name and a tier to be built on.");

  const chosen = permissions(form);
  if (chosen.length === 0) {
    back("A role with no permissions can do nothing. Choose at least one.");
  }

  try {
    await api.createRole({
      name,
      description: text(form, "description") ?? "",
      base_role,
      permissions: chosen,
      default_view_scope: text(form, "default_view_scope") ?? null,
    });
  } catch (error) {
    back(describe(error, "The role could not be created."));
  }

  revalidatePath(PAGE);
  back(`${name} defined. It can now be given to accounts on that tier.`, "ok");
}

export async function editRole(form: FormData): Promise<void> {
  const roleId = text(form, "role_id");
  if (!roleId) back("No role was identified.");

  const chosen = permissions(form);
  if (chosen.length === 0) {
    back("A role with no permissions can do nothing. Choose at least one.");
  }

  try {
    await api.editRole(roleId, {
      name: text(form, "name"),
      description: text(form, "description") ?? "",
      permissions: chosen,
      default_view_scope: text(form, "default_view_scope") ?? null,
    });
  } catch (error) {
    back(describe(error, "The role could not be changed."));
  }

  revalidatePath(PAGE);
  back("Role updated. Accounts holding it change at their next request.", "ok");
}

/**
 * A built-in tier's permissions, changed from this screen.
 *
 * Separate from `editRole` because a tier has nothing else to change: its name,
 * its description and its geography are what the programme's authority is built
 * out of, and only the permission set is a programme decision rather than a
 * design one. Sending the whole set rather than a difference keeps the screen
 * and the stored override describing the same thing — the API stores no override
 * at all where the chosen set turns out to equal the shipped one.
 */
export async function setTierPermissions(form: FormData): Promise<void> {
  const roleId = text(form, "role_id");
  const label = text(form, "tier_label") ?? "The tier";
  if (!roleId) back("No tier was identified.");

  const chosen = permissions(form);
  if (chosen.length === 0) {
    back("A tier with no permissions would lock out every account on it. Choose at least one.");
  }

  try {
    await api.editRole(roleId, { permissions: chosen });
  } catch (error) {
    back(describe(error, "The tier could not be changed."));
  }

  revalidatePath(PAGE);
  back(
    `${label} updated. Accounts on it change at their next request.`,
    "ok",
  );
}

/** Back to the permissions the release shipped, with the override dropped. */
export async function restoreTier(form: FormData): Promise<void> {
  const roleId = text(form, "role_id");
  const label = text(form, "tier_label") ?? "The tier";
  if (!roleId) back("No tier was identified.");

  try {
    await api.editRole(roleId, { restore_builtin: true });
  } catch (error) {
    back(describe(error, "The tier could not be restored."));
  }

  revalidatePath(PAGE);
  back(`${label} is back to the permissions the release shipped.`, "ok");
}

export async function setRoleActive(form: FormData): Promise<void> {
  const roleId = text(form, "role_id");
  const active = String(form.get("is_active")) === "true";
  if (!roleId) back("No role was identified.");

  try {
    await api.editRole(roleId, { is_active: active });
  } catch (error) {
    back(describe(error, "The role could not be changed."));
  }

  revalidatePath(PAGE);
  back(
    active
      ? "Role reactivated."
      : "Role deactivated. Accounts holding it fall back to their tier's own permissions.",
    "ok",
  );
}

export async function deleteRole(form: FormData): Promise<void> {
  const roleId = text(form, "role_id");
  const confirm = text(form, "confirm");
  if (!roleId || !confirm) back("Type the role's name to confirm.");

  let message: string;
  try {
    const result = await api.deleteRole(roleId, confirm);
    message = result.message;
  } catch (error) {
    back(describe(error, "The role could not be deleted."));
  }

  revalidatePath(PAGE);
  back(message, "ok");
}
