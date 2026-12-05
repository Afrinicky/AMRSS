import { NextResponse } from "next/server";

import { clearRememberedPlace } from "@/lib/place-memory";
import { clearSession } from "@/lib/session";

export async function POST(request: Request) {
  await clearSession();
  // The remembered place is one person's view of the programme, so it leaves
  // with them rather than greeting whoever signs in on this browser next.
  await clearRememberedPlace();
  return NextResponse.redirect(new URL("/", request.url), { status: 303 });
}
