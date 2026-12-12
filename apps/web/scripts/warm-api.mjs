// Wake the surveillance API around a deployment.
//
// The public pages are rendered on every request, so nothing is captured at
// build time — but the first visitor after a deployment is served by whatever
// state the API is in. On the free tier it sleeps after inactivity and takes the
// better part of a minute to cold-start, and because no cached copy stands in
// front of the pages any more, that wait is theirs. Waking it once here, before
// `next build` runs, means the instance is up by the time the new deployment
// goes live; the runtime heartbeat keeps it so afterwards.
//
// This never fails the build. If the API cannot be woken — it is genuinely down,
// or the URL is unset for a local build — we exit cleanly; each page still
// guards its own fetch and renders its unavailable state, and the next visit
// tries again. Warming is an optimisation, not a dependency.

const apiUrl = process.env.AMRSS_API_URL;

if (!apiUrl) {
  console.log("[warm-api] AMRSS_API_URL not set — skipping (local or preview build).");
  process.exit(0);
}

// A real endpoint, not just liveness: a 200 here proves the app is up AND its
// database is reachable, which is what the first visitor actually needs. It is
// also the smallest of the public answers, so warming with it is cheap.
const probe = `${apiUrl.replace(/\/$/, "")}/api/v1/public/reference`;

// Budget generously: a cold start can take most of a minute, and this runs once
// for the whole build, so waiting here is far cheaper than a failed build.
const deadline = Date.now() + 90_000;
const perRequestTimeoutMs = 20_000;
let attempt = 0;

console.log(`[warm-api] waking ${probe} …`);

while (Date.now() < deadline) {
  attempt += 1;
  try {
    const response = await fetch(probe, {
      signal: AbortSignal.timeout(perRequestTimeoutMs),
      headers: { "content-type": "application/json" },
    });
    if (response.ok) {
      console.log(`[warm-api] API awake after ${attempt} attempt(s). Building against live data.`);
      process.exit(0);
    }
    console.log(`[warm-api] attempt ${attempt}: HTTP ${response.status}, retrying…`);
  } catch (error) {
    console.log(`[warm-api] attempt ${attempt}: ${error?.message ?? error}, retrying…`);
  }
  await new Promise((resolve) => setTimeout(resolve, 4_000));
}

console.log("[warm-api] could not wake the API in time — building with fallbacks; ISR will heal.");
process.exit(0);
