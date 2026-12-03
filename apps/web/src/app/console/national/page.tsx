import Link from "next/link";
import { notFound } from "next/navigation";

import { AdminStat, EmptyState, ScrollTable, formatDate, formatDateTime } from "@/components/admin";
import { BannerFigure, PageHeading, Shell } from "@/components/shell";
import { ApiError, api } from "@/lib/api";
import { requireProfile } from "@/lib/session";
import type { NationalOverview, RegionOversight } from "@/lib/api";

export const metadata = { title: "National oversight" };

/** The three acts no other role may perform, each already built elsewhere. */
const NATIONAL_ACTS = [
  {
    href: "/console/admin/blocks",
    title: "Regional blocks",
    detail: "Bring a region into existence and set the WHONET standard it reports against.",
  },
  {
    href: "/console/admin/breakpoints",
    title: "Breakpoint table",
    detail: "Publish the thresholds every facility in the programme interprets against.",
  },
  {
    href: "/console/admin/facilities",
    title: "Facility overrides",
    detail: "Permit one laboratory to depart from the national table, with the reason on record.",
  },
];

/**
 * National oversight (SDD 9.3).
 *
 * The one view that cannot be assembled from the regional console, because the
 * regional console is bounded by construction: it answers every question about
 * one block and none about the others.
 *
 * It does not repeat the resistance picture: Overview already computes that
 * over every region at once for a national account, because the request carries
 * no block. This page answers the other question, the one only national
 * authority has to answer — which regions are functioning, and where the
 * figures are thin enough that the resistance picture should be read with care.
 */
export default async function NationalPage() {
  const profile = await requireProfile();

  // The API refuses this view to everyone but national authority. Rendering an
  // empty page for them would say the country has no regions, which is a
  // different and worse answer than "this is not yours": for a role that may not
  // see it, the view does not exist. Any other failure is left to the error
  // boundary, which can say what actually went wrong.
  let overview: NationalOverview;
  try {
    overview = await api.nationalOverview();
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) notFound();
    throw error;
  }
  const regions = overview.regions;

  const facilities = regions.reduce((n, r) => n + r.facility_count, 0);
  const active = regions.reduce((n, r) => n + r.active_facilities, 0);
  const isolates = regions.reduce((n, r) => n + r.isolates_this_month, 0);
  const overdue = regions.reduce((n, r) => n + r.overdue_facilities, 0);
  const nonCompliant = regions.reduce((n, r) => n + r.quality_noncompliant, 0);
  const silent = regions.filter((r) => r.reporting_this_week === 0).length;

  return (
    <Shell profile={profile} current="/console/national">
      <PageHeading
        title="National oversight"
        description="Every region at once: who is reporting, who has gone quiet, and where quality needs following up."
        aside={
          <>
            <BannerFigure
              label="Regions"
              value={regions.length}
              detail={`${regions.filter((r) => r.status === "active").length} active`}
            />
            <BannerFigure
              label="Facilities"
              value={facilities}
              detail={`${active} active`}
            />
            <BannerFigure label="Isolates this month" value={isolates.toLocaleString()} />
          </>
        }
      />

      <div className="space-y-6">
        <section aria-labelledby="attention-heading">
          <h2 id="attention-heading" className="heading-rule mb-3 text-lg font-semibold text-ink">
            Needs attention
          </h2>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <AdminStat
              label="Regions silent this week"
              value={silent}
              detail="No facility reported"
              emphasis={silent > 0}
            />
            <AdminStat
              label="Facilities overdue"
              value={overdue}
              detail="Past their upload schedule"
              emphasis={overdue > 0}
            />
            <AdminStat
              label="Quality follow-up"
              value={nonCompliant}
              detail="QC or EQA not current"
              emphasis={nonCompliant > 0}
            />
            <AdminStat
              label="Unscoped accounts"
              value={overview.unscoped_accounts}
              detail="Belong to no region"
            />
          </div>
        </section>

        <section aria-labelledby="regions-heading">
          <h2 id="regions-heading" className="heading-rule mb-3 text-lg font-semibold text-ink">
            Regions
          </h2>
          {regions.length === 0 ? (
            <EmptyState>
              No regional block exists yet. Create the first one from Administration.
            </EmptyState>
          ) : (
            <ScrollTable>
              <thead>
                <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-ink-muted">
                  <th scope="col" className="px-3 py-2 font-medium">Region</th>
                  <th scope="col" className="px-3 py-2 font-medium">Districts</th>
                  <th scope="col" className="px-3 py-2 font-medium">Facilities</th>
                  <th scope="col" className="px-3 py-2 font-medium">Reported this week</th>
                  <th scope="col" className="px-3 py-2 font-medium">Overdue</th>
                  <th scope="col" className="px-3 py-2 font-medium">Quality</th>
                  <th scope="col" className="px-3 py-2 font-medium">Isolates this month</th>
                  <th scope="col" className="px-3 py-2 font-medium">Last submission</th>
                  <th scope="col" className="px-3 py-2 font-medium">Accounts</th>
                </tr>
              </thead>
              <tbody>
                {regions.map((region) => (
                  <RegionRow key={region.id} region={region} />
                ))}
              </tbody>
            </ScrollTable>
          )}
          <p className="mt-3 text-sm text-ink-muted">
            Districts and facilities count those reporting against those enrolled. A region is
            silent when no facility in it has reported this week.
          </p>
        </section>

        <section aria-labelledby="acts-heading">
          <h2 id="acts-heading" className="heading-rule mb-3 text-lg font-semibold text-ink">
            National authority
          </h2>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {NATIONAL_ACTS.map((act) => (
              <Link
                key={act.href}
                href={act.href}
                className="block rounded-[--radius-card] border border-line bg-surface p-4 transition-colors hover:border-accent-strong/45"
              >
                <div className="font-medium text-ink">{act.title}</div>
                <p className="mt-1 text-sm text-ink-muted">{act.detail}</p>
              </Link>
            ))}
          </div>
        </section>
      </div>
    </Shell>
  );
}

function RegionRow({ region }: { region: RegionOversight }) {
  const silent = region.reporting_this_week === 0;
  return (
    <tr className="border-b border-line/70 last:border-0">
      <th scope="row" className="px-3 py-2 text-left font-medium text-ink">
        {region.name}
        <span className="block text-xs text-ink-muted">
          {region.code} · {region.governing_body}
          {region.activated_on ? ` · since ${formatDate(region.activated_on)}` : ""}
        </span>
      </th>
      <td className="tabular px-3 py-2 text-ink-muted">
        {region.districts_reporting} / {region.district_count}
      </td>
      <td className="tabular px-3 py-2 text-ink-muted">
        {region.active_facilities} / {region.facility_count}
      </td>
      <td className={`tabular px-3 py-2 ${silent ? "font-medium text-accent-strong" : "text-ink-muted"}`}>
        {region.reporting_this_week}
      </td>
      <td
        className={`tabular px-3 py-2 ${
          region.overdue_facilities > 0 ? "font-medium text-accent-strong" : "text-ink-muted"
        }`}
      >
        {region.overdue_facilities}
      </td>
      <td
        className={`tabular px-3 py-2 ${
          region.quality_noncompliant > 0 ? "font-medium text-accent-strong" : "text-ink-muted"
        }`}
      >
        {region.quality_noncompliant}
      </td>
      <td className="tabular px-3 py-2 text-ink-muted">
        {region.isolates_this_month.toLocaleString()}
      </td>
      <td className="tabular px-3 py-2 text-ink-muted">
        {formatDateTime(region.last_submission_at)}
      </td>
      <td className="tabular px-3 py-2 text-ink-muted">{region.account_count}</td>
    </tr>
  );
}
