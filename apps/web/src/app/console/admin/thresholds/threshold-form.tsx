"use client";

import { useActionState, useEffect, useState } from "react";
import { useFormStatus } from "react-dom";
import { useRouter } from "next/navigation";

import type { ReportingThresholds } from "@/lib/api";

import { saveThresholds, type Outcome } from "./actions";

const FIELD = "mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink";
const LABEL = "block text-xs font-medium uppercase tracking-wide text-ink-muted";
const HELP = "mt-1.5 text-xs leading-relaxed text-ink-muted";

/** Declared here rather than beside the action: a "use server" module may
 * export async functions and nothing else. */
const IDLE: Outcome = { ok: false, message: "", notes: [] };

/**
 * The two thresholds a published figure cites, edited together.
 *
 * Together because they constrain one another: the privacy floor may not sit
 * above the reporting threshold, and a form that let one be moved out from
 * under the other would be a form whose only purpose was to produce a 422.
 *
 * The consequence of each number is shown live as it is typed. A threshold is
 * an abstraction until somebody sees that lowering it to 10 means a cell of
 * eleven isolates starts being published as a percentage.
 */
export function ThresholdForm({ thresholds }: { thresholds: ReportingThresholds }) {
  const router = useRouter();
  const [outcome, submit] = useActionState(saveThresholds, IDLE);
  const [reporting, setReporting] = useState(thresholds.reporting.value);
  const [smallCell, setSmallCell] = useState(thresholds.small_cell.value);

  useEffect(() => {
    if (outcome.ok) router.refresh();
  }, [outcome, router]);

  const [reportingMin, reportingMax] = thresholds.reporting_range;
  const [floorMin, floorMax] = thresholds.small_cell_range;
  const floorAboveReporting = smallCell > reporting;
  const floorLowered = smallCell < thresholds.recommended_small_cell;
  const unchanged =
    reporting === thresholds.reporting.value && smallCell === thresholds.small_cell.value;

  return (
    <form action={submit} className="space-y-6 px-4 py-5">
      <div className="grid gap-6 lg:grid-cols-2">
        <div>
          <label htmlFor="reporting" className={LABEL}>
            Reporting threshold (isolates)
          </label>
          <input
            id="reporting"
            name="reporting"
            type="number"
            min={reportingMin}
            max={reportingMax}
            value={reporting}
            onChange={(event) => setReporting(Number(event.target.value))}
            className={FIELD}
          />
          <p className={HELP}>
            An organism and agent are reported as a percentage only once {reporting} isolates
            have been tested. Below it the antibiogram, empiric guidance, trends and organism
            profiles withhold the figure and say so.
          </p>
        </div>

        <div>
          <label htmlFor="small_cell" className={LABEL}>
            Small-cell privacy floor (isolates)
          </label>
          <input
            id="small_cell"
            name="small_cell"
            type="number"
            min={floorMin}
            max={floorMax}
            value={smallCell}
            onChange={(event) => setSmallCell(Number(event.target.value))}
            className={FIELD}
          />
          <p className={HELP}>
            District and regional breakdowns withhold any cell holding fewer than {smallCell}{" "}
            isolates. This one protects a patient rather than a conclusion: a facility always
            sees its own data in full.
          </p>
        </div>
      </div>

      {floorAboveReporting ? (
        <Notice tone="warn">
          The privacy floor cannot sit above the reporting threshold — the antibiogram would
          publish a percentage for a cell the breakdowns refuse to count.
        </Notice>
      ) : null}

      {floorLowered && !floorAboveReporting ? (
        <Notice tone="warn">
          A floor below {thresholds.recommended_small_cell} publishes cells small enough to
          identify a patient to someone who knows who was admitted that week. Lower it only on a
          decision the programme is prepared to defend.
        </Notice>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-[1fr_12rem]">
        <div>
          <label htmlFor="reason" className={LABEL}>
            Why this is changing
          </label>
          <input
            id="reason"
            name="reason"
            maxLength={2000}
            className={FIELD}
            placeholder="Recorded against the rule set, with your name"
          />
          <p className={HELP}>
            Written into the published version. It is what an epidemiologist reads when a figure
            moves between two reports.
          </p>
        </div>
        <div>
          <label htmlFor="effective_from" className={LABEL}>
            In force from
          </label>
          <input id="effective_from" name="effective_from" type="date" className={FIELD} />
          <p className={HELP}>
            Today, unless a date is given. A past date is allowed and records when the programme
            considers the rule to apply from; either way it governs every figure from now.
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
        <Submit disabled={floorAboveReporting || unchanged} />
        {/* Not shown after a publish: the form matches what is in force again,
            so the hint is true and reads as a contradiction of the success
            line directly beneath it. */}
        {unchanged && !outcome.ok ? (
          <span className="text-xs text-ink-muted">
            Nothing has been changed, so there is nothing to publish.
          </span>
        ) : null}
      </div>

      {outcome.message ? (
        <div role="status" className="space-y-2">
          <p className={`text-sm ${outcome.ok ? "text-brand-700" : "text-accent-strong"}`}>
            {outcome.message}
          </p>
          {outcome.notes.map((note) => (
            <Notice key={note} tone="warn">
              {note}
            </Notice>
          ))}
        </div>
      ) : null}
    </form>
  );
}

function Submit({ disabled }: { disabled: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending || disabled}
      className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-50"
    >
      {pending ? "Publishing…" : "Publish new thresholds"}
    </button>
  );
}

function Notice({ tone, children }: { tone: "warn" | "info"; children: React.ReactNode }) {
  // Matches the Settings page's notice, so a warning looks the same wherever
  // the console raises one.
  const styles =
    tone === "warn"
      ? "border-accent-strong/45 bg-accent/10 text-ink"
      : "border-line bg-surface-muted text-ink-muted";
  return (
    <p className={`rounded-lg border px-3 py-2 text-xs leading-relaxed ${styles}`}>{children}</p>
  );
}
