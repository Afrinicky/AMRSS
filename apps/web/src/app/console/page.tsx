import Link from "next/link";
import { redirect } from "next/navigation";

import {
  ClinicalFraming,
  FreshnessBanner,
  formatPeriod,
} from "@/components/context-panels";
import { scopeParams } from "@/components/filter-bar";
import { MapPanel } from "@/components/map-panel";
import { Shell, landingPathFor } from "@/components/shell";
import { Ring } from "@/components/statistic";
import { api } from "@/lib/api";
import { CLEAR_PLACE_QUERY, isAnywhere, type PlaceParams } from "@/lib/place";
import { currentPlace } from "@/lib/place-memory";
import { requireProfile } from "@/lib/session";

/**
 * The clinician-facing default view.
 *
 * Deliberately not a dense analytics wall. It answers "what are we seeing now?"
 * — the most common organisms, the agents that still work against them, and any
 * signal worth a second look — and routes into deeper exploration from there
 * (SDD 11.2).
 */
export default async function OverviewPage({
  searchParams,
}: {
  searchParams: Promise<PlaceParams>;
}) {
  const profile = await requireProfile();

  // A system administrator and an auditor hold no surveillance permission at
  // all — deliberately, so that technical and accountability roles cannot read
  // patient-derived data. Calling the antibiogram for them raised a 403 and
  // showed an error page at sign-in; they now land where they can work.
  const landing = landingPathFor(profile);
  if (landing !== "/console") redirect(landing);

  // The map is fetched alongside rather than inside its own Suspense boundary:
  // it shares the loaded isolate set with the antibiogram, so the second call
  // is a cache hit at the API and a boundary would buy a spinner and nothing
  // else. It is allowed to fail on its own, though — a map that cannot be
  // drawn must not take the overview's figures down with it.
  // The place chosen on the map, or on any filter bar, applies here too. The
  // map itself stays national: it is what the place is chosen *from*, so
  // narrowing it to the current choice would take away the way out.
  const place = await currentPlace(await searchParams);
  const narrowed = !isAnywhere(place);
  const [antibiogram, alerts, map, reach] = await Promise.all([
    api.antibiogram(scopeParams(place)),
    api.alerts(scopeParams(place)),
    api.map().catch(() => null),
    // Only to name the place in the line below. Nothing else on this page needs
    // it, so it is not fetched where there is nothing to name.
    narrowed ? api.scope().catch(() => null) : Promise.resolve(null),
  ]);

  // The heading has to name the scope that was actually computed. A superadmin's
  // request carries no block, so the figures below it are the whole country's —
  // calling that "Regional" told the one role responsible for the nation that it
  // was reading one region. The level comes from the response; only the national
  // case needs the profile, because the API reports a blockless aggregate as
  // regional (it is regional in shape, over every region at once).
  const scope =
    antibiogram.aggregation_level === "facility"
      ? "Facility"
      : antibiogram.aggregation_level === "district"
        ? "District"
        : profile.regional_block_id
          ? "Regional"
          : "National";

  // Named rather than left to "District resistance overview", which says the
  // shape of the figures and not which district they are.
  const placeName = reach
    ? place.facility_id
      ? reach.facilities.find((facility) => facility.id === place.facility_id)?.name
      : place.district_id
        ? reach.districts.find((district) => district.id === place.district_id)?.name
        : reach.regions.find((region) => region.id === place.regional_block_id)?.name
    : undefined;

  const period = formatPeriod(antibiogram.freshness);
  const topOrganisms = antibiogram.rows.slice(0, 6);
  const antibioticName = new Map(antibiogram.antibiotics.map((a) => [a.id, a.name]));

  return (
    <Shell profile={profile} current="/console">
      <div className="space-y-6">
        {/* Green hero: the "what are we seeing now?" answer, with coverage as a
            ring because it is a true proportion of a whole. */}
        <section className="enter brand-gradient brand-edge-bottom overflow-hidden rounded-[--radius-card]">
          <div className="flex flex-wrap items-center justify-between gap-8 px-4 py-6 sm:px-6">
            <div className="min-w-[16rem] flex-1">
              <h1 className="text-2xl font-semibold tracking-tight text-on-brand">
                {scope} resistance overview
              </h1>
              <p className="mt-1.5 max-w-2xl text-sm text-on-brand-muted">
                Current susceptibility patterns across contributing laboratories, updated on
                every accepted upload.
              </p>
              <dl className="mt-5 flex flex-wrap gap-x-8 gap-y-3">
                <HeroFigure
                  label="Isolates in period"
                  value={antibiogram.raw_isolate_count.toLocaleString()}
                  detail={`${antibiogram.antibiogram_eligible_count.toLocaleString()} antibiogram-eligible`}
                />
                <HeroFigure
                  label="Organisms reported"
                  value={String(antibiogram.rows.length)}
                  detail={`${antibiogram.rows.filter((r) => r.organism_kingdom === "fungi").length} fungal`}
                />
                <HeroFigure
                  label="Reporting threshold"
                  value={`n ≥ ${antibiogram.minimum_isolates}`}
                  detail="Before a combination is reported"
                />
              </dl>
            </div>

            <div className="flex flex-wrap items-center gap-6">
              <Ring
                tone="on-brand"
                value={antibiogram.freshness.completeness_percent ?? 0}
                caption={`${scope} coverage`}
                sublabel={`${antibiogram.freshness.facilities_contributing} of ${antibiogram.freshness.facilities_expected} facilities reporting`}
              />
              <div className="rounded-xl border border-white/20 bg-white/10 px-4 py-3">
                <div className="accent-text text-xs font-medium uppercase tracking-wide">
                  Emerging signals
                </div>
                <div className="tabular mt-1 text-2xl font-semibold text-on-brand">
                  {alerts.emerging_signals.length}
                </div>
                <div className="text-xs text-on-brand-muted">Require expert review</div>
              </div>
            </div>
          </div>
        </section>

        {/* The one place this has to be said in words. Every other view carries
            a filter bar whose selects show the choice; here the figures would
            simply be one district's with nothing on the page saying so, and no
            way back. */}
        {narrowed ? (
          <p className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-[--radius-card] border border-line bg-surface px-4 py-2.5 text-sm text-ink">
            <span>
              Showing <span className="font-medium">{placeName ?? "one area"}</span>
            </span>
            <Link
              href={`/console${CLEAR_PLACE_QUERY}`}
              className="font-medium text-brand-700 hover:underline"
            >
              Clear
            </Link>
          </p>
        ) : null}

        <FreshnessBanner freshness={antibiogram.freshness} />

        {map ? (
          <section
            aria-labelledby="map-heading"
            className="enter"
            style={{ animationDelay: "60ms" }}
          >
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <h2 id="map-heading" className="heading-rule text-lg font-semibold text-ink">
                Where results are coming from
              </h2>
              <Link href="/console/coverage" className="text-sm font-medium text-brand-700">
                Coverage detail →
              </Link>
            </div>
            <MapPanel data={map} />
          </section>
        ) : null}

        {alerts.emerging_signals.length > 0 ? (
          <section aria-labelledby="signals-heading">
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <h2 id="signals-heading" className="heading-rule text-lg font-semibold text-ink">
                Current resistance signals
              </h2>
              <Link href="/console/alerts" className="text-sm font-medium text-brand-700">
                View all alerts →
              </Link>
            </div>
            <ul className="space-y-3">
              {alerts.emerging_signals.slice(0, 3).map((signal) => (
                <li
                  key={`${signal.organism.id}-${signal.antibiotic.id}`}
                  className="rounded-[--radius-card] border border-sir-r/30 bg-sir-r/5 p-4"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="font-medium text-ink">
                      <em>{signal.organism.name}</em> — {signal.antibiotic.name}
                    </p>
                    <span className="rounded-full bg-sir-r/10 px-2.5 py-0.5 text-xs font-medium text-sir-r">
                      {signal.status_label}
                    </span>
                  </div>
                  <p className="tabular mt-2 text-sm text-ink-muted">
                    Susceptibility fell from {signal.baseline_susceptible_percent.toFixed(0)}% (n=
                    {signal.baseline_n}) to {signal.current_susceptible_percent.toFixed(0)}% (n=
                    {signal.current_n}) —{" "}
                    <strong className="text-sir-r">
                      {signal.change_percentage_points.toFixed(0)} percentage points
                    </strong>
                  </p>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section aria-labelledby="organisms-heading">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <h2 id="organisms-heading" className="heading-rule text-lg font-semibold text-ink">
              Most frequently isolated organisms
            </h2>
            <Link href="/console/antibiogram" className="text-sm font-medium text-brand-700">
              Full antibiogram →
            </Link>
          </div>

          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {topOrganisms.map((row, position) => {
              // Agents are shown in the antibiogram's own dictionary order, never
              // ranked by susceptibility. Leading with "highest susceptibility"
              // would make a broad-spectrum agent the headline for most organisms
              // — a de facto prescribing prompt, which v1 must not give
              // (SDD 5.8), and one that works against stewardship.
              const reportable = row.cells.filter((cell) => cell.state === "reportable");
              const excerpt = reportable.slice(0, 4);

              return (
                <article
                  key={row.organism.id}
                  className="enter min-w-0 rounded-[--radius-card] border border-line bg-surface p-4"
                  // 40ms apart: enough that the cards read as arriving in order
                  // rather than together, short enough that the last one is on
                  // screen inside half a second.
                  style={{ animationDelay: `${position * 40}ms` }}
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <h3 className="font-medium italic text-ink">{row.organism.name}</h3>
                    <span className="rounded-full bg-surface-muted px-2 py-0.5 text-[11px] text-ink-muted">
                      {row.organism_kingdom === "fungi" ? "Fungal" : "Bacterial"}
                    </span>
                  </div>
                  <p className="tabular mt-1 text-xs text-ink-muted">
                    {row.isolate_count.toLocaleString()} antibiogram-eligible isolates
                  </p>

                  {excerpt.length > 0 ? (
                    <div className="mt-3 border-t border-line pt-3">
                      <p className="text-[11px] font-medium uppercase tracking-wide text-ink-muted">
                        Percent susceptible
                      </p>
                      <ul className="mt-2 space-y-1.5">
                        {excerpt.map((cell) => (
                          <li key={cell.antibiotic_id} className="flex items-center gap-2">
                            <span className="min-w-0 flex-1 truncate text-xs text-ink">
                              {antibioticName.get(cell.antibiotic_id)}
                            </span>
                            <SusceptibilityBar percent={cell.susceptible_percent ?? 0} />
                            <span className="tabular w-20 text-right text-xs text-ink">
                              {(cell.susceptible_percent ?? 0).toFixed(0)}%
                              <span className="ml-1 text-ink-muted">n={cell.interpretable}</span>
                            </span>
                          </li>
                        ))}
                      </ul>
                      <p className="mt-2 text-[11px] text-ink-muted">
                        {reportable.length} agent{reportable.length === 1 ? "" : "s"} reported ·{" "}
                        {period}
                      </p>
                    </div>
                  ) : (
                    <p className="mt-3 border-t border-line pt-3 text-xs text-ink-muted">
                      No combination for this organism reaches the reporting threshold in the
                      selected period.
                    </p>
                  )}
                </article>
              );
            })}
          </div>
        </section>

        <ClinicalFraming text={antibiogram.clinical_framing} />
      </div>
    </Shell>
  );
}

function HeroFigure({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div>
      <dt className="accent-text text-xs font-medium uppercase tracking-wide">{label}</dt>
      <dd className="tabular mt-0.5 text-xl font-semibold text-on-brand">{value}</dd>
      <dd className="text-xs text-on-brand-muted">{detail}</dd>
    </div>
  );
}

/** Length encodes the value; colour is a redundant cue, never the only one. */
function SusceptibilityBar({ percent }: { percent: number }) {
  const tone =
    percent >= 70 ? "var(--color-sir-s)" : percent >= 50 ? "var(--color-sir-i)" : "var(--color-sir-r)";
  return (
    <span aria-hidden className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-surface-muted">
      <span
        className="block h-full rounded-full"
        style={{ width: `${Math.max(2, percent)}%`, backgroundColor: tone }}
      />
    </span>
  );
}
