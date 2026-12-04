"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { ApiError, api } from "@/lib/api";

/**
 * Account administration writes.
 *
 * Every rule that matters — who may grant which role, who may reach which
 * facility, that nobody edits their own authority, that the last administrator
 * survives — lives at the API and is tested there. These functions carry the
 * session and turn a refusal into a sentence someone can act on.
 */

const PAGE = "/console/admin/users";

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

/** Scope fields are sent only where the chosen role uses them, so a stale
 * facility left in a hidden field cannot follow a user into a regional role. */
function scopeFor(role: string, form: FormData) {
  if (role === "laboratory_staff" || role === "facility_administrator") {
    return {
      facility_id: text(form, "facility_id") ?? null,
      district_id: null,
      regional_block_id: null,
    };
  }
  // Bounded by its district, and by nothing else. A facility is not sent even
  // if one was chosen: an account carrying both would be narrowed to that one
  // laboratory, which is not what appointing a district administrator means.
  if (role === "district_amr_administrator") {
    return {
      facility_id: null,
      district_id: text(form, "district_id") ?? null,
      regional_block_id: null,
    };
  }
  // The national role. Every selector is optional for it — a superadmin may be
  // recorded where the person actually sits, and no field bounds what they can
  // reach — so whatever was chosen is passed through, including nothing at all.
  if (role === "superadmin") {
    return {
      facility_id: text(form, "facility_id") ?? null,
      district_id: text(form, "district_id") ?? null,
      regional_block_id: text(form, "regional_block_id") ?? null,
    };
  }
  return {
    facility_id: null,
    district_id: null,
    regional_block_id: text(form, "regional_block_id") ?? null,
  };
}

export async function createUser(form: FormData): Promise<void> {
  const email = text(form, "email");
  const full_name = text(form, "full_name");
  const role = text(form, "role");
  const password = text(form, "password");
  const username = text(form, "username") ?? null;

  if (!email || !full_name || !role || !password) {
    back("An account needs an email address, a name, a role and an initial password.");
  }

  try {
    await api.createUser({ email, username, full_name, role, password, ...scopeFor(role, form) });
  } catch (error) {
    back(describe(error, "The account could not be created."));
  }

  revalidatePath(PAGE);
  back(
    `${email} created. Give them the password in person or by another channel — ` +
      "they will be asked to change it when they first sign in.",
    "ok",
  );
}

export async function updateUser(form: FormData): Promise<void> {
  const userId = text(form, "user_id");
  const role = text(form, "role");
  if (!userId || !role) back("No account was identified.");

  // The username field is always present, so its empty value is meaningful: it
  // clears the handle back to email-only sign-in. Sent as "" rather than
  // omitted. Email cannot be blanked, so an empty email is simply not sent.
  const username = String(form.get("username") ?? "").trim();

  // Present only for the national authority, which is the only tier offered
  // custom roles. Its empty value is meaningful — it returns the account to its
  // role's own permission set — so it is sent as null rather than omitted; when
  // the field is absent altogether nothing is sent, and the account keeps
  // whatever it has.
  const custom = form.has("role_definition_id")
    ? { role_definition_id: text(form, "role_definition_id") ?? null }
    : {};

  try {
    await api.updateUser(userId, {
      full_name: text(form, "full_name"),
      email: text(form, "email"),
      username,
      role,
      ...scopeFor(role, form),
      ...custom,
    });
  } catch (error) {
    back(describe(error, "The account could not be updated."));
  }

  revalidatePath(PAGE);
  back("Account updated.", "ok");
}

export async function setUserActive(form: FormData): Promise<void> {
  const userId = text(form, "user_id");
  const active = String(form.get("is_active")) === "true";
  if (!userId) back("No account was identified.");

  try {
    await api.updateUser(userId, { is_active: active });
  } catch (error) {
    back(describe(error, "The account status could not be changed."));
  }

  revalidatePath(PAGE);
  back(active ? "Account reactivated." : "Account deactivated.", "ok");
}

export async function resetUserPassword(form: FormData): Promise<void> {
  const userId = text(form, "user_id");
  const password = text(form, "password");
  if (!userId || !password) back("A reset needs a new password.");

  try {
    await api.resetUserPassword(userId, password);
  } catch (error) {
    back(describe(error, "The password could not be reset."));
  }

  revalidatePath(PAGE);
  back(
    "Password reset. Deliver it out of band; the account must change it at next sign-in.",
    "ok",
  );
}

export async function deleteUser(form: FormData): Promise<void> {
  const userId = text(form, "user_id");
  const confirm = text(form, "confirm");
  if (!userId || !confirm) back("Type the account's email or username to confirm deletion.");

  let message: string;
  try {
    const result = await api.deleteUser(userId, confirm);
    message = result.message;
  } catch (error) {
    back(describe(error, "The account could not be deleted."));
  }

  revalidatePath(PAGE);
  back(message, "ok");
}

export async function unlockUser(form: FormData): Promise<void> {
  const userId = text(form, "user_id");
  if (!userId) back("No account was identified.");

  try {
    await api.unlockUser(userId);
  } catch (error) {
    back(describe(error, "The lockout could not be cleared."));
  }

  revalidatePath(PAGE);
  back("Lockout cleared. The account keeps its existing password.", "ok");
}

export async function setUserViewScope(form: FormData): Promise<void> {
  const userId = text(form, "user_id");
  if (!userId) back("No account was identified.");

  // The empty option means "follow the role", which is a third state and not
  // the same as naming whatever the role's default happens to be today —
  // changing that default should move this account with it.
  const chosen = String(form.get("view_scope") ?? "").trim();
  const scope = chosen === "" ? null : chosen;

  try {
    await api.setUserViewScope(userId, scope, text(form, "reason") ?? "");
  } catch (error) {
    back(describe(error, "The view scope could not be changed."));
  }

  revalidatePath(PAGE);
  back(
    scope === null
      ? "View scope cleared. The account now reads as far as its role allows."
      : `View scope set to ${scope}.`,
    "ok",
  );
}

export async function setUserGrant(form: FormData): Promise<void> {
  const userId = text(form, "user_id");
  const permission = text(form, "permission");
  if (!userId || !permission) back("No permission was identified.");

  const raw = String(form.get("effect") ?? "").trim();
  const effect = raw === "grant" || raw === "revoke" ? raw : null;

  try {
    await api.setUserGrant(userId, permission, effect, text(form, "reason") ?? "");
  } catch (error) {
    back(describe(error, "The permission could not be changed."));
  }

  revalidatePath(PAGE);
  back(
    effect === null
      ? "Cleared. That permission now follows the account's role."
      : effect === "grant"
        ? "Granted."
        : "Revoked.",
    "ok",
  );
}
