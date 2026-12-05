/**
 * The place a user is looking at, remembered between views.
 *
 * Clicking a district on the map opens the antibiogram for that district. Until
 * now that was where it ended: moving to Organisms, or Trends, or Empiric
 * guidance put the whole country back, and the district had to be chosen again
 * on every tab. So the place is remembered — once chosen it is the default
 * everywhere, until it is changed or cleared.
 *
 * It is remembered in a cookie rather than in the URL alone, because the choice
 * belongs to the person rather than to the page: it should survive closing a
 * tab, and following a nav link that names no place. A place *in* the URL still
 * wins, which is what keeps a link somebody sent showing what the sender saw.
 *
 * These helpers are deliberately free of `next/headers` and of anything else
 * that ties them to one runtime: the same encoding is read by the middleware
 * that writes the cookie, at the edge, and by the pages that read it, on the
 * server.
 */

export const PLACE_COOKIE = "amrss_place";

/** One level of geography, as the surveillance API names them. */
export interface Place {
  regional_block_id?: string;
  district_id?: string;
  facility_id?: string;
}

/** The query keys that carry a place. Narrowest first, which is the order
 * `scopeParams` resolves them in. */
export const PLACE_KEYS = ["facility_id", "district_id", "regional_block_id"] as const;

/** A page's `searchParams`, as far as this module cares. */
export type PlaceParams = Partial<Record<(typeof PLACE_KEYS)[number], string>>;

/** Ids are opaque to the dashboard, but they are copied into a cookie and back
 * out into an API query, so what may pass is held to the shape of the UUIDs the
 * API issues. Anything else is dropped rather than forwarded. */
const ID = /^[0-9a-fA-F-]{1,36}$/;

function clean(value: string | null | undefined): string | undefined {
  const trimmed = (value ?? "").trim();
  return ID.test(trimmed) ? trimmed : undefined;
}

/**
 * The place the URL states, or `null` where it states nothing.
 *
 * The distinction is the whole mechanism. A key that is absent means "no
 * opinion" — a nav link, a bookmark — and the remembered place applies. A key
 * that is present but empty is an opinion: it is what the filter bar submits
 * when somebody chooses "All regions", and it clears the memory.
 */
export function placeInUrl(search: URLSearchParams): Place | null {
  if (!PLACE_KEYS.some((key) => search.has(key))) return null;
  return {
    regional_block_id: clean(search.get("regional_block_id")),
    district_id: clean(search.get("district_id")),
    facility_id: clean(search.get("facility_id")),
  };
}

/** The same question, asked of a page's resolved `searchParams` object. */
export function placeInParams(params: PlaceParams): Place | null {
  if (!PLACE_KEYS.some((key) => params[key] !== undefined)) return null;
  return {
    regional_block_id: clean(params.regional_block_id),
    district_id: clean(params.district_id),
    facility_id: clean(params.facility_id),
  };
}

/** Whether a place names anywhere at all. */
export function isAnywhere(place: Place): boolean {
  return !place.regional_block_id && !place.district_id && !place.facility_id;
}

/** Three fields, positionally, so the cookie stays short and parsing it cannot
 * fail in an interesting way. An empty string is the whole country. */
export function encodePlace(place: Place): string {
  if (isAnywhere(place)) return "";
  return [place.regional_block_id, place.district_id, place.facility_id]
    .map((value) => value ?? "")
    .join("|");
}

export function decodePlace(value: string | undefined): Place {
  const [region, district, facility] = (value ?? "").split("|");
  return {
    regional_block_id: clean(region),
    district_id: clean(district),
    facility_id: clean(facility),
  };
}

/**
 * The place as a query string, for a link that should carry it.
 *
 * Only the levels that name somewhere. One key present is enough to make the
 * URL state the whole place, because `placeInUrl` reads all three either way —
 * a key left out is read as empty, not as "keep whatever is remembered". So the
 * shorter link says exactly as much as the longer one and reads better in an
 * address bar.
 */
export function placeQuery(place: Place): string {
  if (isAnywhere(place)) return "";
  const search = new URLSearchParams();
  for (const key of PLACE_KEYS) if (place[key]) search.set(key, place[key] as string);
  return `?${search.toString()}`;
}

/** The link that puts the whole country back. Empty values rather than no
 * values: see `placeInUrl`. */
export const CLEAR_PLACE_QUERY = `?${PLACE_KEYS.map((key) => `${key}=`).join("&")}`;
