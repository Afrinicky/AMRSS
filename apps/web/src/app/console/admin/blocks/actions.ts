"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { ApiError, api } from "@/lib/api";
import { districtShapes, guessDistrictCode } from "@/lib/geography-index";

/**
 * Block and district deletion, driven from the block modal.
 *
 * The rules — refuse a district with facilities, refuse a block with districts —
 * live at the API and are tested there. These carry the session and turn a
 * refusal into a sentence, then return to the blocks page.
 */

const PAGE = "/console/admin/blocks";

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

export async function deleteDistrict(form: FormData): Promise<void> {
  const districtId = text(form, "district_id");
  const confirm = text(form, "confirm");
  if (!districtId || !confirm) back("Type the district name to confirm.");

  let message: string;
  try {
    const result = await api.deleteDistrict(districtId, confirm);
    message = result.message;
  } catch (error) {
    back(describe(error, "The district could not be deleted."));
  }
  revalidatePath(PAGE);
  back(message, "ok");
}

export async function deleteBlock(form: FormData): Promise<void> {
  const blockId = text(form, "block_id");
  const confirm = text(form, "confirm");
  if (!blockId || !confirm) back("Type the block code to confirm.");

  let message: string;
  try {
    const result = await api.deleteBlock(blockId, confirm);
    message = result.message;
  } catch (error) {
    back(describe(error, "The regional block could not be deleted."));
  }
  revalidatePath(PAGE);
  back(message, "ok");
}

export async function createBlock(form: FormData): Promise<void> {
  const code = text(form, "code");
  const name = text(form, "name");
  const governing_body = text(form, "governing_body");
  if (!code || !name || !governing_body) {
    back("A block needs a code, a name and the body that governs it.");
  }

  // One district per line. A block with no district can enrol nobody, so the
  // two are created together rather than left as a checklist to half-finish —
  // which is also why the API takes them in the same call.
  const districts = String(form.get("districts") ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const boundary = text(form, "boundary_code") ?? null;

  let blockId: string;
  try {
    const block = await api.createBlock({
      code,
      name,
      governing_body,
      whonet_config_standard: text(form, "whonet_config_standard") ?? null,
      boundary_code: boundary,
      districts,
    });
    blockId = block.id;
  } catch (error) {
    back(describe(error, "The regional block could not be created."));
  }

  // Link the districts that were just typed to the published shapes of the
  // same name, where the region is known and the name matches one. The
  // alternative is a block whose districts are correct in every respect
  // except the one that makes them appear on the map, discovered weeks later
  // as "the map is grey". Anything that does not match is left unlinked and
  // listed in the block, where it can be chosen by hand.
  let linked = 0;
  if (boundary && districts.length > 0) {
    const published = new Set((await districtShapes()).map((shape) => shape.code));
    const rows = await api.districts({ regional_block_id: blockId });
    for (const row of rows) {
      const guess = guessDistrictCode(boundary, row.name);
      if (!published.has(guess)) continue;
      try {
        await api.setDistrictBoundary(row.id, guess);
        linked += 1;
      } catch {
        // A link that will not take is not a reason to fail the creation: the
        // block and its districts exist, and the link can be made by hand.
      }
    }
  }

  revalidatePath(PAGE);
  back(
    districts.length > 0
      ? `${name} created with ${districts.length} ${districts.length === 1 ? "district" : "districts"}${
          linked > 0 ? `, ${linked} matched to the map` : ""
        }. Enrol its laboratories next.`
      : `${name} created. Add its districts before enrolling any laboratory.`,
    "ok",
  );
}

/**
 * The map links for a block and every district in it, saved together.
 *
 * One form rather than one per row: linking a region and then its districts
 * is a single sitting, and a page of twenty Save buttons invites stopping
 * halfway — which leaves the map half-drawn, which is worse than not drawn.
 * Only what changed is sent, so re-saving an unchanged block writes no audit
 * entries.
 */
export async function setBoundaries(form: FormData): Promise<void> {
  const blockId = text(form, "block_id");
  if (!blockId) back("Unknown block.");

  const changes: Array<() => Promise<unknown>> = [];

  const wasBlock = String(form.get("current_boundary") ?? "");
  const nowBlock = String(form.get("boundary_code") ?? "");
  if (nowBlock !== wasBlock) {
    changes.push(() => api.setBlockBoundary(blockId, nowBlock || null));
  }

  for (const [field, value] of form.entries()) {
    if (!field.startsWith("district_")) continue;
    const districtId = field.slice("district_".length);
    const now = String(value);
    if (now === String(form.get(`current_${districtId}`) ?? "")) continue;
    changes.push(() => api.setDistrictBoundary(districtId, now || null));
  }

  if (changes.length === 0) back("Nothing to change.", "ok");

  try {
    for (const change of changes) await change();
  } catch (error) {
    back(describe(error, "The map links could not be saved."));
  }

  revalidatePath(PAGE);
  revalidatePath("/console/map");
  back(
    `${changes.length} map ${changes.length === 1 ? "link" : "links"} saved.`,
    "ok",
  );
}

export async function createDistrict(form: FormData): Promise<void> {
  const blockId = text(form, "block_id");
  const name = text(form, "name");
  if (!blockId || !name) back("A district needs a name.");

  try {
    await api.createDistrict(blockId, name, text(form, "boundary_code"));
  } catch (error) {
    back(describe(error, "The district could not be created."));
  }

  revalidatePath(PAGE);
  back(`${name} added.`, "ok");
}
