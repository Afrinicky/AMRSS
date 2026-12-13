/**
 * The public surveillance API client.
 *
 * Everything here is the regional aggregate anyone may read, so there is no
 * cookie and no token. Nothing is cached: a threshold the superadmin publishes
 * governs every figure on the platform from that moment, and the public pages
 * have to show it on the next visit rather than at the end of a cache window.
 * No figure is stored pre-computed anywhere — each request resolves the
 * methodology in force and recomputes from the isolates — so the only thing that
 * could make a public page stale is a copy held in front of it.
 *
 * The response shapes are the same the signed-in client uses — the public
 * endpoints return the identical regional aggregate — so the types are shared
 * rather than duplicated.
 */

import type {
  Antibiogram,
  AntibioticExplorer,
  EmpiricResponse,
  OrganismExplorer,
  QueryParams,
  Reference,
  SpecimenExplorer,
  Trend,
} from "@/lib/api";

function publicApiUrl(): string {
  return process.env.AMRSS_API_URL ?? "http://localhost:8000";
}

async function publicGet<T>(path: string): Promise<T> {
  const url = `${publicApiUrl()}/api/v1/public${path}`;

  // One attempt, with a budget wide enough to absorb a slow response but capped
  // safely under the host's per-invocation limit (60s on Vercel, which every
  // public page raises to via `export const maxDuration = 60`). A single long
  // attempt beats several short ones here: the thing that makes a response slow
  // on the free tier is a cold start or a heavy antibiogram computing on a
  // fraction of a CPU, and that is one wait to sit through, not a transient blip
  // to retry past. The heartbeat keeps the API warm; if the fetch still fails,
  // the page catches and renders its unavailable state, and the next visit tries
  // again from scratch.
  const timeoutMs = 50_000;
  const response = await fetch(url, {
    cache: "no-store",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Public API ${path} responded ${response.status}`);
  }
  return (await response.json()) as T;
}

function queryString(params?: QueryParams): string {
  if (!params) return "";
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const member of value) if (member) search.append(key, member);
    } else if (value) {
      search.set(key, value);
    }
  }
  const rendered = search.toString();
  return rendered ? `?${rendered}` : "";
}

/** An infection site and the specimen types that feed it, from the dictionary. */
export interface InfectionSite {
  site: string;
  sterile_site: boolean;
  specimen_type_ids: string[];
}

export const publicApi = {
  antibiogram: () => publicGet<Antibiogram>("/antibiogram"),
  organisms: () => publicGet<OrganismExplorer>("/organisms"),
  antibiotics: () => publicGet<AntibioticExplorer>("/antibiotics"),
  specimens: () => publicGet<SpecimenExplorer>("/specimens"),
  reference: () => publicGet<Reference>("/reference"),
  trend: (params: QueryParams) =>
    publicGet<Trend>(`/trend${queryString(params)}`),
  empiricSites: () => publicGet<{ sites: InfectionSite[] }>("/empiric/sites"),
  // The empiric evidence for a site: organism prevalence and WISCA coverage
  // over that site's specimens, plus the per-organism antibiogram behind them.
  empiric: (site: string) =>
    publicGet<EmpiricResponse>(`/empiric?site=${encodeURIComponent(site)}`),
};
