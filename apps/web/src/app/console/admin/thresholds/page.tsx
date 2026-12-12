import Link from "next/link";

import { EmptyState, formatDate } from "@/components/admin";
import { BannerFigure, PageHeading, Shell } from "@/components/shell";
import { api } from "@/lib/api";
import { requireProfile } from "@/lib/session";
import type { ThresholdReading } from "@/lib/api";

import { ThresholdForm } from "./threshold-form";

export const metadata = { title: "Reporting thresholds" };

const CARD = "rounded-[--radius-card] border border-line bg-surface";

/**
 * The numbers that decide what a figure is allowed to say.
 *
 * A programme reading "no agent reaches the reporting threshold" across every
 * organism at a site with ninety-seven isolates is reading a decision nobody
 * made: the threshold was shipped, not chosen. This page is where it is
 * chosen, and the reason it is a page of its own rather than a field on
 * Settings is that changing one of these republishes a rule the analytics
 * engine cites — it is a governance act with a date and a name on it, not a
 * preference.
 *
 * All three are shown together because a programme tuning one needs to see the
 * other two; only the two the engine cites are edited here. The map's own
 * grey-out threshold belongs to the colour bands and is set on Settings, and
 * is shown here read-only rather than given a second form that would silently
 * revert the first.
 */
export default async function ThresholdsPage() {
  const profile = await requireProfile();
  const thresholds = await api.thresholds().catch(() => null);

  if (!thresholds) {
    return (
      <Shell profile={profile} current="/console/admin">
        <PageHeading
          title="Reporting thresholds"
          description="The isolate counts below which a figure is withheld."
        />
        <EmptyState>The thresholds could not be read.</EmptyState>
      </Shell>
    );
  }

  return (
    <Shell profile={profile} current="/console/admin">
      <PageHeading
        title="Reporting thresholds"
        description="The isolate counts below which a figure is withheld, and the rule set each one belongs to."
        aside={
          <>
            <BannerFigure
              label="Reporting at"
              value={`n ≥ ${thresholds.reporting.value}`}
              detail={thresholds.reporting.is_default ? "Shipped default" : thresholds.reporting.source}
            />
            <BannerFigure
              label="Privacy floor"
              value={`n < ${thresholds.small_cell.value}`}
              detail="Withheld in cross-facility views"
            />
          </>
        }
      />

      <div className="space-y-6">
        <section className={CARD}>
          <div className="border-b border-line px-4 py-3">
            <h2 className="text-sm font-semibold text-ink">What each one withholds</h2>
          </div>
          <dl className="divide-y divide-line">
            <Row
              term="Reporting threshold"
              reading={thresholds.reporting}
              format={(value) => `n ≥ ${value}`}
              detail="A percentage over fewer isolates than this is arithmetic rather than evidence, so the antibiogram, empiric guidance, trends and organism profiles withhold it. CLSI M39 suggests 30."
            />
            <Row
              term="Small-cell privacy floor"
              reading={thresholds.small_cell}
              format={(value) => `n < ${value}`}
              detail="District and regional breakdowns withhold a cell smaller than this. A re-identification control, not a statistical one. A facility always sees its own data in full."
            />
            <Row
              term="Map grey-out threshold"
              reading={thresholds.map_minimum}
              format={(value) => `n < ${value}`}
              detail="Below this a facility's pin is drawn grey rather than green, because a pin has only its colour to say its denominator was four."
              setOn={{ href: "/console/admin/settings", label: "Settings" }}
            />
          </dl>
        </section>

        <section className={CARD}>
          <div className="border-b border-line px-4 py-3">
            <h2 className="text-sm font-semibold text-ink">Publish new thresholds</h2>
            <p className="mt-1 text-xs leading-relaxed text-ink-muted">
              A change publishes a new rule set and supersedes the one in force; it never edits
              it, because every figure already published cites the rule that produced it. What is
              published takes effect at once across the platform — the antibiogram, the
              breakdowns, the map, the trends and the reports are recomputed from the isolates
              under it, whatever period the data covers.
            </p>
          </div>

          {thresholds.can_edit ? (
            <ThresholdForm thresholds={thresholds} />
          ) : (
            <p className="px-4 py-5 text-sm text-ink-muted">
              Thresholds are set nationally, so that a withheld cell means the same thing in
              every region. You can see them here; changing them is national authority.
            </p>
          )}
        </section>
      </div>
    </Shell>
  );
}

function Row({
  term,
  reading,
  format,
  detail,
  setOn,
}: {
  term: string;
  reading: ThresholdReading;
  format: (value: number) => string;
  detail: string;
  setOn?: { href: string; label: string };
}) {
  return (
    <div className="grid gap-2 px-4 py-4 sm:grid-cols-[14rem_7rem_1fr] sm:items-baseline">
      <dt className="text-sm font-medium text-ink">{term}</dt>
      <dd className="font-mono text-sm text-ink">{format(reading.value)}</dd>
      <dd className="text-xs leading-relaxed text-ink-muted">
        {detail}
        <span className="mt-1 block">
          {reading.is_default ? (
            <>Shipped default — no decision has been recorded against it.</>
          ) : (
            <>
              {reading.source}
              {/* "Published on", never "in force from". A threshold is not
                  dated to a period of data: the one in force governs every
                  figure on the platform, whenever the isolates were collected. */}
              {reading.effective_from ? `, published ${formatDate(reading.effective_from)}` : ""}
              {reading.approved_by ? ` by ${reading.approved_by}` : ""}.
            </>
          )}
          {setOn ? (
            <>
              {" "}
              Set on{" "}
              <Link href={setOn.href} className="text-brand-700 underline underline-offset-2">
                {setOn.label}
              </Link>
              .
            </>
          ) : null}
        </span>
      </dd>
    </div>
  );
}
