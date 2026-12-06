import { AdminStat, EmptyState, formatDateTime } from "@/components/admin";
import { BannerFigure, PageHeading, Shell } from "@/components/shell";
import { api } from "@/lib/api";
import { requireProfile } from "@/lib/session";
import type { BatchFinding, BatchStatus, UploadBatchDetail, UploadBatchSummary } from "@/lib/api";

import { DecisionForm } from "./decision-form";

export const metadata = { title: "Submissions" };

/** Database value to the words a reviewer reads, with the tone it deserves. */
const STATUS: Record<BatchStatus, { label: string; tone: string }> = {
  qc_hold: { label: "Held for review", tone: "bg-accent/15 text-accent-strong" },
  staged: { label: "Staged", tone: "bg-surface-muted text-ink-muted" },
  accepted: { label: "Accepted", tone: "bg-brand-50 text-brand-700" },
  quarantined: { label: "Quarantined", tone: "bg-accent/15 text-accent-strong" },
  retracted: { label: "Retracted", tone: "bg-surface-muted text-ink-muted" },
  rejected: { label: "Rejected", tone: "bg-surface-muted text-ink-muted" },
};

/**
 * What laboratories have sent, and what is waiting on a decision.
 *
 * A batch the quality checks could not clear by itself is parked at
 * ``qc_hold`` — retained in full, counted in nothing — until a district,
 * regional or national administrator rules on it. That is the design, and
 * until this page existed there was nowhere to do it: the uploader's own queue
 * failed to draw, and the console had no screen at all. A laboratory could
 * watch its upload say "held for review by your Regional AMR administrator"
 * with no administrator anywhere able to review it.
 *
 * The findings are on the page rather than behind a link. Accepting is what
 * puts these isolates into every antibiogram the region publishes, so what the
 * checks objected to belongs in front of the person deciding.
 *
 * Scope is the API's: a district administrator sees its district, a regional
 * one its region, and only a national account sees every laboratory. The page
 * shows what it is given and gates nothing itself.
 */
export default async function SubmissionsPage() {
  const profile = await requireProfile();
  const mayReview = profile.permissions.includes("batch:review");

  // Asked for by state rather than taken off the top of one list. A single
  // capped list would quietly drop a held batch once a busy region had more
  // recent uploads than the cap, and a held batch nobody sees is data counted
  // in nothing with no one aware of it.
  const [held, staged, recent] = await Promise.all([
    api.batches({ batch_status: "qc_hold", limit: "200" }).catch(() => [] as UploadBatchSummary[]),
    api.batches({ batch_status: "staged", limit: "200" }).catch(() => [] as UploadBatchSummary[]),
    api.batches({ limit: "60" }).catch(() => [] as UploadBatchSummary[]),
  ]);

  const waiting = [...held, ...staged].sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at));

  // Settled batches are context, not a queue. A laboratory uploading weekly
  // settles hundreds, and listing every one pushes the batches that actually
  // need a decision off the screen. No total is claimed, because this is the
  // most recent page and not a count of everything ever decided.
  const settled = recent
    .filter((batch) => batch.status !== "qc_hold" && batch.status !== "staged")
    .slice(0, 20);

  // Findings for the batches somebody has to decide on, and only those: a
  // reviewer needs the reasons in front of them, and a settled batch from
  // eight months ago does not need a query.
  const detailed = await Promise.all(
    waiting.map(async (batch) =>
      batch.finding_count > 0
        ? await api.batch(batch.id).catch(() => ({ ...batch, findings: [] as BatchFinding[] }))
        : ({ ...batch, findings: [] as BatchFinding[] } satisfies UploadBatchDetail),
    ),
  );

  const records = waiting.reduce((total, batch) => total + batch.record_count, 0);

  return (
    <Shell profile={profile} current="/console/admin">
      <PageHeading
        title="Submissions"
        description="What laboratories have sent, and what is waiting on a decision."
        aside={
          <>
            <BannerFigure label="Awaiting a decision" value={waiting.length} />
            <BannerFigure
              label="Records held"
              value={records}
              detail="Retained, counted in nothing"
            />
          </>
        }
      />

      <div className="space-y-6">
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          <AdminStat
            label="Held for review"
            value={held.length}
            detail="Quality checks could not clear these alone"
            emphasis={held.length > 0}
          />
          <AdminStat
            label="Records waiting"
            value={records}
            detail="In no antibiogram until a decision is made"
            emphasis={records > 0}
          />
          <AdminStat
            label="Laboratories waiting"
            value={new Set(waiting.map((batch) => batch.facility_code)).size}
            detail="Each one is waiting on you, not on itself"
            emphasis={waiting.length > 0}
          />
        </div>

        <section aria-labelledby="waiting-heading">
          <h2 id="waiting-heading" className="heading-rule mb-3 text-lg font-semibold text-ink">
            Awaiting a decision
          </h2>
          {detailed.length === 0 ? (
            <EmptyState>
              Nothing is waiting. A batch the quality checks hold appears here, with what they
              objected to.
            </EmptyState>
          ) : (
            <ul className="space-y-4">
              {detailed.map((batch) => (
                <li key={batch.id}>
                  <WaitingCard batch={batch} mayReview={mayReview} />
                </li>
              ))}
            </ul>
          )}
        </section>

        {settled.length > 0 ? (
          <section aria-labelledby="settled-heading">
            <h2 id="settled-heading" className="heading-rule mb-3 text-lg font-semibold text-ink">
              Settled
            </h2>
            <p className="mb-3 text-sm text-ink-muted">
              The most recent decisions, with the reason each was given.
            </p>
            <ul className="space-y-3">
              {settled.map((batch) => (
                <li key={batch.id}>
                  <SettledCard batch={batch} mayReview={mayReview} />
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </Shell>
  );
}

function WaitingCard({ batch, mayReview }: { batch: UploadBatchDetail; mayReview: boolean }) {
  return (
    <article className="rounded-[--radius-card] border border-line bg-surface p-4">
      <Header batch={batch} />
      <Facts batch={batch} />

      {batch.findings.length > 0 ? (
        <div className="mt-3">
          <h4 className="text-xs font-medium uppercase tracking-wide text-ink-muted">
            Why it was held
          </h4>
          <ul className="mt-1.5 space-y-1.5">
            {batch.findings.map((finding) => (
              <li key={finding.id} className="text-sm">
                <Severity severity={finding.severity} />{" "}
                <span className="font-medium text-ink">{finding.code.replaceAll("_", " ")}</span>{" "}
                <span className="text-ink-muted">{finding.message}</span>
                {finding.affected_record_count > 0 ? (
                  <span className="text-ink-muted">
                    {" "}
                    ({finding.affected_record_count.toLocaleString()} records)
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : batch.finding_count > 0 ? (
        <p className="mt-3 text-sm text-ink-muted">
          {batch.finding_count} finding{batch.finding_count === 1 ? "" : "s"} on this batch could
          not be read just now.
        </p>
      ) : null}

      {mayReview ? (
        <DecisionForm batchId={batch.id} transitions={batch.available_transitions} />
      ) : (
        <p className="mt-4 border-t border-line pt-3 text-xs text-ink-muted">
          Your account can see this queue but not decide on it. A district, regional or national
          administrator rules on a held batch.
        </p>
      )}
    </article>
  );
}

function SettledCard({ batch, mayReview }: { batch: UploadBatchSummary; mayReview: boolean }) {
  return (
    <article className="rounded-[--radius-card] border border-line bg-surface px-4 py-3">
      <Header batch={batch} />
      <Facts batch={batch} />
      {batch.decision_reason ? (
        <p className="mt-2 text-sm text-ink-muted">{batch.decision_reason}</p>
      ) : null}
      {mayReview && batch.available_transitions.length > 0 ? (
        // Folded away rather than shown. A batch already decided on needs no
        // decision; the reason it can still be acted on is that an accepted
        // batch can later be found wrong, and withdrawing it is deliberate.
        <details className="mt-2">
          <summary className="cursor-pointer text-xs font-medium text-ink-muted hover:text-ink">
            Change this decision
          </summary>
          <DecisionForm batchId={batch.id} transitions={batch.available_transitions} />
        </details>
      ) : null}
    </article>
  );
}

function Header({ batch }: { batch: UploadBatchSummary }) {
  const status = STATUS[batch.status];
  return (
    <header className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="text-base font-semibold text-ink">
        {batch.facility_name}{" "}
        <code className="rounded bg-surface-muted px-1.5 py-0.5 text-xs font-normal">
          {batch.facility_code}
        </code>
      </h3>
      <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${status.tone}`}>
        {status.label}
      </span>
    </header>
  );
}

function Facts({ batch }: { batch: UploadBatchSummary }) {
  const counted =
    batch.status === "accepted" && batch.accepted_isolate_count !== batch.record_count
      ? `${batch.accepted_isolate_count.toLocaleString()} of ${batch.record_count.toLocaleString()} counted`
      : `${batch.record_count.toLocaleString()} records`;

  return (
    <p className="mt-1 text-xs text-ink-muted">
      {counted}
      {batch.coverage_start && batch.coverage_end
        ? ` · covering ${batch.coverage_start} to ${batch.coverage_end}`
        : null}
      {` · sent ${formatDateTime(batch.uploaded_at)}`}
      {batch.decided_at ? ` · decided ${formatDateTime(batch.decided_at)}` : null}
      {` · uploader ${batch.uploader_version}`}
    </p>
  );
}

function Severity({ severity }: { severity: BatchFinding["severity"] }) {
  const tone =
    severity === "error"
      ? "bg-accent/20 text-accent-strong"
      : severity === "warning"
        ? "bg-accent/10 text-accent-strong"
        : "bg-surface-muted text-ink-muted";
  return (
    <span className={`rounded px-1.5 py-0.5 text-[0.6875rem] font-medium uppercase ${tone}`}>
      {severity}
    </span>
  );
}
