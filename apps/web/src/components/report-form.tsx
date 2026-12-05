"use client";

import { useState } from "react";

import { SubmitButton } from "@/components/submit-button";
import type { Scope } from "@/lib/api";

/**
 * Asking for a report.
 *
 * The period is the whole difficulty. A reporting cadence is a calendar period
 * — a month, a quarter, a year — and the API derives its bounds from any date
 * inside it, so the honest control for "which quarter?" is a quarter, not two
 * date fields a reader has to get the boundaries of right. Asking for 1 April
 * to 30 June and silently correcting 31 June would be worse than either.
 *
 * So the controls change with the cadence: a month picker, a quarter, a year,
 * or — for a period that is nobody's calendar — two dates. Each resolves to one
 * value the API can place, and the arithmetic that turns it into a title and a
 * range stays in one place, at the API.
 *
 * The scope defaults to wherever the console is currently pointed, because a
 * report asked for while looking at one district is almost always that
 * district's. It can be changed here, and the API refuses anything the caller
 * may not read whatever this offers.
 */
export function ReportForm({
  action,
  scope,
  districtId,
  facilityId,
}: {
  action: (form: FormData) => void;
  scope: Scope;
  districtId?: string;
  facilityId?: string;
}) {
  const [period, setPeriod] = useState<"monthly" | "quarterly" | "annual" | "ad_hoc">("monthly");
  const [year, setYear] = useState(LAST_QUARTER.year);
  const [quarter, setQuarter] = useState(LAST_QUARTER.quarter);

  return (
    <form action={action} className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <label htmlFor="period" className={LABEL}>
            Period
          </label>
          <select
            id="period"
            name="period"
            value={period}
            onChange={(event) => setPeriod(event.target.value as typeof period)}
            className={FIELD}
          >
            <option value="monthly">Monthly</option>
            <option value="quarterly">Quarterly</option>
            <option value="annual">Annual</option>
            <option value="ad_hoc">Chosen dates</option>
          </select>
        </div>

        {period === "monthly" ? (
          <div>
            <label htmlFor="anchor" className={LABEL}>
              Month
            </label>
            <input
              id="anchor"
              name="anchor"
              type="month"
              defaultValue={LAST_MONTH}
              max={THIS_MONTH}
              required
              className={FIELD}
            />
          </div>
        ) : null}

        {period === "quarterly" ? (
          <>
            <div>
              <label htmlFor="quarter" className={LABEL}>
                Quarter
              </label>
              <select
                id="quarter"
                value={quarter}
                onChange={(event) => setQuarter(Number(event.target.value))}
                className={FIELD}
              >
                {[1, 2, 3, 4].map((number) => (
                  <option key={number} value={number}>
                    Q{number} ({QUARTER_MONTHS[number - 1]})
                  </option>
                ))}
              </select>
            </div>
            <YearField year={year} setYear={setYear} />
            {/* One date inside the quarter: the API decides which quarter that
                is, with the same function that titles the report. */}
            <input type="hidden" name="anchor" value={`${year}-${QUARTER_START[quarter - 1]}-01`} />
          </>
        ) : null}

        {period === "annual" ? (
          <>
            <YearField year={year} setYear={setYear} />
            <input type="hidden" name="anchor" value={`${year}-01-01`} />
          </>
        ) : null}

        {period === "ad_hoc" ? (
          <>
            <div>
              <label htmlFor="period_start" className={LABEL}>
                From
              </label>
              <input
                id="period_start"
                name="period_start"
                type="date"
                required
                className={FIELD}
              />
            </div>
            <div>
              <label htmlFor="period_end" className={LABEL}>
                To
              </label>
              <input id="period_end" name="period_end" type="date" required className={FIELD} />
            </div>
          </>
        ) : null}

        <div>
          <label htmlFor="report_district" className={LABEL}>
            District
          </label>
          <select
            id="report_district"
            name="district_id"
            defaultValue={districtId ?? ""}
            className={FIELD}
          >
            <option value="">Everywhere I read</option>
            {scope.districts.map((district) => (
              <option key={district.id} value={district.id}>
                {district.name}
              </option>
            ))}
          </select>
        </div>

        {scope.can_select_facility ? (
          <div>
            <label htmlFor="report_facility" className={LABEL}>
              Facility
            </label>
            <select
              id="report_facility"
              name="facility_id"
              defaultValue={facilityId ?? ""}
              className={FIELD}
            >
              <option value="">All facilities</option>
              {scope.districts.map((district) => {
                const facilities = scope.facilities.filter(
                  (facility) => facility.district_id === district.id,
                );
                if (facilities.length === 0) return null;
                return (
                  <optgroup key={district.id} label={district.name}>
                    {facilities.map((facility) => (
                      <option key={facility.id} value={facility.id}>
                        {facility.name}
                      </option>
                    ))}
                  </optgroup>
                );
              })}
            </select>
          </div>
        ) : null}

        <div className="sm:col-span-2">
          <label htmlFor="notes" className={LABEL}>
            Note
          </label>
          <input
            id="notes"
            name="notes"
            maxLength={2000}
            placeholder="Optional — travels with the report"
            className={FIELD}
          />
        </div>
      </div>

      <SubmitButton
        pendingLabel="Generating…"
        className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-70"
      >
        Generate report
      </SubmitButton>
    </form>
  );
}

function YearField({ year, setYear }: { year: number; setYear: (value: number) => void }) {
  return (
    <div>
      <label htmlFor="report_year" className={LABEL}>
        Year
      </label>
      <select
        id="report_year"
        value={year}
        onChange={(event) => setYear(Number(event.target.value))}
        className={FIELD}
      >
        {YEARS.map((value) => (
          <option key={value} value={value}>
            {value}
          </option>
        ))}
      </select>
    </div>
  );
}

const FIELD = "mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink";
const LABEL = "block text-xs font-medium uppercase tracking-wide text-ink-muted";

const QUARTER_MONTHS = ["Jan–Mar", "Apr–Jun", "Jul–Sep", "Oct–Dec"];
const QUARTER_START = ["01", "04", "07", "10"];

/** The last *complete* period is the default, for both the month and the
 * quarter: a report for a period still running is a partial count presented as
 * a period's figure, which is the one thing a published series must not do. */
const NOW = new Date();
const THIS_MONTH = `${NOW.getFullYear()}-${String(NOW.getMonth() + 1).padStart(2, "0")}`;
const PREVIOUS = new Date(NOW.getFullYear(), NOW.getMonth() - 1, 1);
const LAST_MONTH = `${PREVIOUS.getFullYear()}-${String(PREVIOUS.getMonth() + 1).padStart(2, "0")}`;

const LAST_QUARTER = (() => {
  const index = Math.floor(NOW.getMonth() / 3);
  return index === 0
    ? { year: NOW.getFullYear() - 1, quarter: 4 }
    : { year: NOW.getFullYear(), quarter: index };
})();

const YEARS = Array.from({ length: 6 }, (_, offset) => NOW.getFullYear() - offset);
