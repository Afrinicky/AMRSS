/**
 * The map's own endpoint, for the panel to poll.
 *
 * The surveillance API is reachable from the server only — the access token is
 * an httpOnly cookie and `AMRSS_API_URL` is frequently a private address — so a
 * browser that wants a fresh map cannot ask for one directly. This is the hole
 * through the server for exactly that one payload: same session, same scope,
 * same suppression, because it is the same client call the page itself makes.
 *
 * Nothing is cached. A map answered from a cache is a map that says a
 * laboratory is still silent after it has started reporting, which is the one
 * thing this endpoint exists to prevent.
 */

import { NextResponse } from "next/server";

import { ApiError, ApiUnavailableError, api } from "@/lib/api";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json(await api.map(), {
      headers: { "cache-control": "no-store" },
    });
  } catch (caught) {
    if (caught instanceof ApiError) {
      return NextResponse.json({ detail: caught.message }, { status: caught.status });
    }
    if (caught instanceof ApiUnavailableError) {
      return NextResponse.json(
        { detail: "The surveillance service is unreachable." },
        {
          status: 503,
        },
      );
    }
    throw caught;
  }
}
