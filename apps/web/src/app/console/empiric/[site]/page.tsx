import { notFound } from "next/navigation";

import { FreshnessBanner, formatPeriod } from "@/components/context-panels";
import { EmpiricGuidance } from "@/components/empiric-guidance";
import { FilterBar, scopeParams } from "@/components/filter-bar";
import { PageHeading, Shell } from "@/components/shell";
import { SiteTabs } from "@/components/site-tabs";
import { api } from "@/lib/api";
import { currentPlace } from "@/lib/place-memory";
import { requireProfile } from "@/lib/session";
import { siteSlug } from "@/lib/sites";

export const metadata = { title: "Empiric guidance" };

export default async function ConsoleEmpiricSite({
  params,
  searchParams,
}: {
  params: Promise<{ site: string }>;
  searchParams: Promise<{
    regional_block_id?: string;
    district_id?: string;
    facility_id?: string;
    care_setting?: string;
    age_band?: string | string[];
    date_from?: string;
    date_to?: string;
  }>;
}) {
  const [{ site: slug }, filters] = await Promise.all([params, searchParams]);
  const place = await currentPlace(filters);
  const [profile, sitesResponse, scope] = await Promise.all([
    requireProfile(),
    api.empiricSites(),
    api.scope(),
  ]);
  const sites = sitesResponse.sites;
  const match = sites.find((entry) => siteSlug(entry.site) === slug);
  if (!match) notFound();

  // The same filter the antibiogram and trend views take, and for the same
  // reason: an empiric recommendation drawn from the whole region is a
  // different recommendation from one drawn from the district a patient is
  // actually in, and a clinician choosing therapy before a culture result
  // needs to be able to say which they are reading.
  const empiric = await api.empiric({
    site: match.site,
    ...scopeParams(place),
    care_setting: filters.care_setting,
    age_band: filters.age_band,
    date_from: filters.date_from,
    date_to: filters.date_to,
  });
  const period = formatPeriod(empiric.antibiogram.freshness);

  // Carried on the site tabs, so moving between sites keeps the filter rather
  // than quietly widening back to everything.
  const carried = new URLSearchParams(
    Object.entries({
      ...place,
      care_setting: filters.care_setting,
      age_band: filters.age_band,
      date_from: filters.date_from,
      date_to: filters.date_to,
    }).filter(([, value]) => value) as [string, string][],
  ).toString();

  return (
    <Shell profile={profile} current="/console/empiric">
      <PageHeading
        title={match.site}
        description={`Organisms commonly isolated from ${match.site}, and how susceptible they were — agents ranked by likelihood of activity to inform an empiric choice. ${period}.`}
      />

      <div className="mt-6 space-y-6">
        <SiteTabs
          sites={sites}
          current={match.site}
          basePath="/console/empiric"
          query={carried ? `?${carried}` : ""}
        />

        <FilterBar
          scope={scope}
          regionalBlockId={place.regional_block_id}
          districtId={place.district_id}
          facilityId={place.facility_id}
          careSetting={filters.care_setting}
          ageBands={filters.age_band}
          dateFrom={filters.date_from}
          dateTo={filters.date_to}
        />

        <FreshnessBanner freshness={empiric.antibiogram.freshness} />
        <EmpiricGuidance
          empiric={empiric}
          siteLabel={match.site}
          sterileSite={match.sterile_site}
          period={period}
        />
      </div>
    </Shell>
  );
}
