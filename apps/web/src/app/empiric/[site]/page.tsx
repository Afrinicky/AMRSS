import { notFound } from "next/navigation";

import {
  FreshnessBanner,
  PendingInterpretationNotice,
  formatPeriod,
} from "@/components/context-panels";
import { EmpiricGuidance } from "@/components/empiric-guidance";
import { PublicShell } from "@/components/public-shell";
import { PublicUnavailable } from "@/components/public-unavailable";
import { SiteTabs } from "@/components/site-tabs";
import type { InfectionSite } from "@/lib/public-api";
import { publicApi } from "@/lib/public-api";
import { siteSlug } from "@/lib/sites";

// Rendered on every request. A threshold the superadmin publishes governs every
// figure at once, so a cached copy of this page would contradict the methodology
// stated on it.
export const dynamic = "force-dynamic";
// Raise the per-invocation limit from the Hobby default (10s) so a render has
// room to wait out a cold start or a heavy antibiogram computing on the free
// tier, rather than timing out into the unavailable state.
export const maxDuration = 60;

export async function generateMetadata({ params }: { params: Promise<{ site: string }> }) {
  const { site } = await params;
  const match = await siteFor(site);
  return { title: match ? `Empiric guidance — ${match.site}` : "Empiric guidance" };
}

async function siteFor(slug: string): Promise<InfectionSite | null> {
  const { sites } = await publicApi.empiricSites();
  return sites.find((entry) => siteSlug(entry.site) === slug) ?? null;
}

export default async function EmpiricSitePage({
  params,
}: {
  params: Promise<{ site: string }>;
}) {
  const { site: slug } = await params;

  let sites: InfectionSite[];
  let match: InfectionSite | undefined;
  try {
    sites = (await publicApi.empiricSites()).sites;
    match = sites.find((entry) => siteSlug(entry.site) === slug);
  } catch {
    return <PublicUnavailable current="/empiric" />;
  }
  if (!match) notFound();

  let empiric;
  try {
    empiric = await publicApi.empiric(match.site);
  } catch {
    return <PublicUnavailable current="/empiric" />;
  }

  const antibiogram = empiric.antibiogram;
  const period = formatPeriod(antibiogram.freshness);

  return (
    <PublicShell current="/empiric">
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight capitalize text-ink">
            {match.site}
          </h1>
          <p className="mt-1 max-w-2xl text-sm text-ink-muted">
            Organisms commonly isolated from {match.site} in the region, and how susceptible they
            were — agents ranked by likelihood of activity to inform an empiric choice.
          </p>
        </div>

        <SiteTabs sites={sites} current={match.site} />

        <FreshnessBanner freshness={antibiogram.freshness} />

        <PendingInterpretationNotice count={antibiogram.pending_interpretation_count} />

        <EmpiricGuidance
          empiric={empiric}
          siteLabel={match.site}
          sterileSite={match.sterile_site}
          period={period}
        />
      </div>
    </PublicShell>
  );
}
