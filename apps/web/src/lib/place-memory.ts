import { cookies } from "next/headers";

import { PLACE_COOKIE, decodePlace, placeInParams, type Place, type PlaceParams } from "@/lib/place";

/**
 * The place a view should use: what the URL states, or failing that what was
 * remembered.
 *
 * Every analytical page asks this instead of reading its own query parameters,
 * so one rule decides the geography everywhere and a page cannot quietly
 * disagree with the filter bar it is rendering. Pass the page's resolved
 * `searchParams`; call it with nothing where the page has none of its own, as
 * the shell does to build its links.
 *
 * Reading a cookie is local to the request, so this costs no round trip and
 * nothing is gained by starting it alongside the data call.
 */
export async function currentPlace(params?: PlaceParams): Promise<Place> {
  const stated = params ? placeInParams(params) : null;
  if (stated !== null) return stated;
  const store = await cookies();
  return decodePlace(store.get(PLACE_COOKIE)?.value);
}

/** Forget it. Called when a session ends: the place is one person's view of the
 * programme, not the browser's. */
export async function clearRememberedPlace(): Promise<void> {
  const store = await cookies();
  store.delete(PLACE_COOKIE);
}
