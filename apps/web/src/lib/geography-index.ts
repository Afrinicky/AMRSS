import { readFile } from "node:fs/promises";
import path from "node:path";

import { cache } from "react";

/**
 * The names and codes of the published shapes the map can draw, read on the
 * server so an administrator picks a boundary from a list instead of typing a
 * code.
 *
 * Why this exists at all: a block or district whose `boundary_code` is null
 * matches no shape, and a map with nothing matched is a grey country with no
 * pins on it — which is exactly what a deployment whose geography was entered
 * through the console looked like. Nothing was broken; the link had never been
 * made, and the only way to make it was to know that `GH-AF.tano-north` was a
 * string somebody could type.
 *
 * Only the code and the name are taken. The path data in those files is six
 * hundred kilobytes and belongs in the browser's cache, not in a form.
 */

export interface Place {
  code: string;
  name: string;
  /** Districts only: the region code this district sits in. */
  region?: string;
}

type RawFile = { regions?: Place[]; districts?: Place[] };

async function read(level: "regions" | "districts"): Promise<Place[]> {
  // The same files the browser fetches from /geography. `next.config.mjs`
  // keeps them in the server's file trace, which a deployment that bundles
  // only what it can see imported would otherwise drop.
  const file = path.join(process.cwd(), "public", "geography", `${level}.json`);
  const raw = JSON.parse(await readFile(file, "utf8")) as RawFile;
  const shapes = raw.regions ?? raw.districts ?? [];
  return shapes
    .map(({ code, name, region }) => ({ code, name, region }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The published regions, by name. Read once per render pass. */
export const regionShapes = cache(() => read("regions"));

/** The published districts, by name, each carrying its region's code. */
export const districtShapes = cache(() => read("districts"));

/** The class words the published names carry and the slug drops. */
const CLASS_SUFFIX = /\s+(municipality|municipal|metropolitan|metropolis|district)$/i;

/**
 * The code a district of this name would have, if the published set has one.
 *
 * The same rule `scripts/build_geography.py` uses to mint them, restated here
 * so that typing the districts of a new block links them to the map without
 * anybody choosing 25 codes by hand. A guess is only ever offered as a
 * default: the caller checks it against the published set first.
 */
export function guessDistrictCode(regionCode: string, name: string): string {
  const stem = name.trim().replace(CLASS_SUFFIX, "").replace(CLASS_SUFFIX, "");
  const slug = stem
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${regionCode}.${slug}`;
}

/** The words a published name carries that an administrative one usually does
 *  not: "Ahafo Region" against "Ahafo", "Tano North Municipal" against "Tano
 *  North". */
const DECORATION = /\s+(region|municipality|municipal|metropolitan|metropolis|district)$/i;

function stem(name: string): string {
  let out = name.trim();
  // Twice, because a published name can carry two of them.
  out = out.replace(DECORATION, "").replace(DECORATION, "");
  return out.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * The published shape whose name is the one given, or undefined.
 *
 * Used to propose a link, never to make one. An administrator still saves it,
 * because a boundary link is an assertion that this district *is* that
 * polygon and a wrong one is close to undetectable — the map still looks like
 * a map. What this removes is the part that was genuinely unreasonable:
 * knowing that `GH-AF.tano-north` was a string somebody could type.
 */
export function matchByName(places: Place[], name: string): Place | undefined {
  const wanted = stem(name);
  if (!wanted) return undefined;
  return places.find((place) => stem(place.name) === wanted);
}
