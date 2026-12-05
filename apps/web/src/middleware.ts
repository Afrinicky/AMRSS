import { NextResponse, type NextRequest } from "next/server";

import { PLACE_COOKIE, PLACE_KEYS, encodePlace, placeInUrl } from "@/lib/place";

/**
 * Remembering the place a request states.
 *
 * The write half of `lib/place`. A page cannot do this itself — a server
 * component renders after the response headers are settled, so it may read
 * cookies but not set them — and putting it in a server action would mean
 * routing the filter bar through one, which would cost the plain GET form that
 * makes every filtered view a URL somebody can send.
 *
 * So it happens here, before the render: whenever a request to the console
 * states a place, that place becomes the remembered one.
 */
export function middleware(request: NextRequest) {
  const stated = placeInUrl(request.nextUrl.searchParams);
  if (stated === null) return NextResponse.next();

  const value = encodePlace(stated);

  // Clearing the place leaves three empty keys in the address bar, which is a
  // poor advertisement for having cleared it. They have done their work by the
  // time we are here, so the browser is sent to the same page without them.
  if (!value) {
    const clean = request.nextUrl.clone();
    for (const key of PLACE_KEYS) clean.searchParams.delete(key);
    const redirect = NextResponse.redirect(clean);
    redirect.cookies.delete(PLACE_COOKIE);
    return redirect;
  }

  // Forwarded onto the request as well as set on the response, so the page
  // rendering *this* request already sees it. Without that the shell's links
  // would carry the previous place for one navigation.
  request.cookies.set(PLACE_COOKIE, value);
  const response = NextResponse.next({ request });
  response.cookies.set(PLACE_COOKIE, value, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
  });
  return response;
}

export const config = {
  // The signed-in half only. The public dashboard speaks for one region and
  // chooses it itself, so a place remembered from the console must not reach
  // it, and the API routes under /api are called with explicit parameters.
  matcher: ["/console", "/console/:path*"],
};
