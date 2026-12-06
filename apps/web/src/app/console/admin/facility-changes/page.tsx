import { AdminStat, EmptyState, formatDateTime } from "@/components/admin";
import { BannerFigure, PageHeading, Shell } from "@/components/shell";
import { api } from "@/lib/api";
import { requireProfile } from "@/lib/session";
import type { FacilityChangeRequest } from "@/lib/api";

import { DecisionForms } from "./decision-forms";

export const metadata = { title: "Facility register changes" };

const LABEL = "block text-xs font-medium uppercase tracking-wide text-ink-muted";

/** Column name to the words an administrator reads. The API keys these
 * dictionaries by column, which is right for a payload and wrong for a page. */
const FIELD_LABEL: Record<string, string> = {
  name: "Facility name",
  contact_name: "Contact person",
  contact_email: "Contact email",
  contact_phone: "Contact telephone",
  latitude: "Latitude",
  longitude: "Longitude",
  whonet_config_version: "WHONET configuration version",
};

/**
 * Corrections laboratories have proposed to their own entry in the register.
 *
 * A laboratory knows its own name, its contact and where it stands better than
 * head office does — and until now had no way to say so, because the register
 * is programme infrastructure: regional and national figures are grouped by it
 * and the map is drawn from it. So the laboratory proposes and a district,
 * regional or national administrator rules.
 *
 * The decision is shown as a diff rather than as a new value on its own. "Name:
 * St. Elizabeth Catholic Hospital" tells an approver nothing; "District
 * Hospital → St. Elizabeth Catholic Hospital" tells them what is actually being
 * asked. Where the register has moved since the request was made, the diff is
 * against a value that is no longer there, and the request is flagged: what is
 * on screen is not the change that would be applied.
 *
 * The facility code is absent from every request here, and not by omission. It
 * is the identity every batch ever submitted is tied to, so it is issued by the
 * programme and is not proposable at all.
 */
export default async function FacilityChangesPage() {
  const profile = await requireProfile();

  const mayDecide = profile.permissions.includes("facility:approve_details");
  const requests = await api.facilityChangeRequests().catch(() => [] as FacilityChangeRequest[]);

  const pending = requests.filter((request) => request.status === "pending");
  const settled = requests.filter((request) => request.status !== "pending");
  const stale = pending.filter((request) => request.stale).length;

  return (
    <Shell profile={profile} current="/console/admin">
      <PageHeading
        title="Facility register changes"
        description="Corrections laboratories have proposed to their own entry — name, contact, position and WHONET configuration."
        aside={
          <>
            <BannerFigure label="Awaiting a decision" value={pending.length} />
            <BannerFigure
              label="Decided"
              value={settled.length}
              detail="Applied, rejected or withdrawn"
            />
          </>
        }
      />

      <div className="space-y-6">
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          <AdminStat
            label="Awaiting a decision"
            value={pending.length}
            detail="Nothing changes in the register until one is made"
            emphasis={pending.length > 0}
          />
          <AdminStat
            label="Overtaken by the register"
            value={stale}
            detail="The value moved after the request was sent"
            emphasis={stale > 0}
          />
          <AdminStat
            label="Decided"
            value={settled.length}
            detail="Kept with their reasons"
          />
        </div>

        <p className="measure-wide rounded-[--radius-card] border border-line bg-surface-tint px-4 py-3 text-sm text-ink-muted">
          Approving writes the proposed values straight into the register, and every uploader
          attached to that laboratory takes them at its next sign-in. The facility code is never
          among them: it identifies the laboratory on every batch it has ever sent, so it is issued
          when the facility is enrolled and is not proposable.
        </p>

        <section aria-labelledby="pending-heading">
          <h2 id="pending-heading" className="heading-rule mb-3 text-lg font-semibold text-ink">
            Awaiting a decision
          </h2>
          {pending.length === 0 ? (
            <EmptyState>
              No laboratory is waiting on a decision. Corrections proposed from an uploader appear
              here.
            </EmptyState>
          ) : (
            <ul className="space-y-4">
              {pending.map((request) => (
                <li key={request.id}>
                  <PendingCard request={request} mayDecide={mayDecide} />
                </li>
              ))}
            </ul>
          )}
        </section>

        {settled.length > 0 ? (
          <section aria-labelledby="decided-heading">
            <h2 id="decided-heading" className="heading-rule mb-3 text-lg font-semibold text-ink">
              Decided
            </h2>
            <ul className="space-y-3">
              {settled.map((request) => (
                <li key={request.id}>
                  <SettledCard request={request} />
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </Shell>
  );
}

function PendingCard({
  request,
  mayDecide,
}: {
  request: FacilityChangeRequest;
  mayDecide: boolean;
}) {
  return (
    <article className="rounded-[--radius-card] border border-line bg-surface p-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-base font-semibold text-ink">
          {request.facility_name}{" "}
          <code className="rounded bg-surface-muted px-1.5 py-0.5 text-xs font-normal">
            {request.facility_code}
          </code>
        </h3>
        <p className="text-xs text-ink-muted">
          {request.requested_by ?? "Unknown"} · {formatDateTime(request.requested_at)}
        </p>
      </header>

      <Diff request={request} />

      <p className="mt-3 max-w-2xl text-sm text-ink">
        <span className={LABEL}>Reason given</span>
        {request.reason}
      </p>

      {request.stale ? (
        <p className="mt-3 rounded-lg border border-accent-strong/45 bg-accent/10 px-3 py-2 text-sm text-ink">
          The register has changed since this was sent, so at least one value above is no longer
          what it would be replacing. Check it still says what the laboratory meant before applying
          it.
        </p>
      ) : null}

      {mayDecide ? (
        <DecisionForms requestId={request.id} />
      ) : (
        <p className="mt-4 border-t border-line pt-3 text-xs text-ink-muted">
          Your account can see this queue but not decide on it. A district, regional or national
          administrator rules on corrections.
        </p>
      )}
    </article>
  );
}

function SettledCard({ request }: { request: FacilityChangeRequest }) {
  return (
    <article className="rounded-[--radius-card] border border-line bg-surface px-4 py-3">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-ink">
          {request.facility_name}{" "}
          <code className="rounded bg-surface-muted px-1.5 py-0.5 text-xs font-normal">
            {request.facility_code}
          </code>
        </h3>
        <p className="text-xs text-ink-muted">
          <OutcomeLabel status={request.status} /> · {request.decided_by ?? "—"} ·{" "}
          {formatDateTime(request.decided_at)}
        </p>
      </header>
      <Diff request={request} />
      {request.decision_reason ? (
        <p className="mt-2 text-sm text-ink-muted">{request.decision_reason}</p>
      ) : null}
    </article>
  );
}

/** What the request would change, field by field, old beside new. */
function Diff({ request }: { request: FacilityChangeRequest }) {
  const fields = Object.keys(request.proposed);
  return (
    <dl className="mt-3 space-y-1.5">
      {fields.map((field) => (
        <div key={field} className="flex flex-wrap items-baseline gap-x-2 text-sm">
          <dt className="min-w-[14rem] text-ink-muted">{FIELD_LABEL[field] ?? field}</dt>
          <dd className="text-ink">
            <span className="text-ink-muted line-through decoration-ink-muted/50">
              {show(request.previous[field])}
            </span>{" "}
            <span aria-hidden="true" className="text-ink-muted">
              →
            </span>{" "}
            <span className="font-medium">{show(request.proposed[field])}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

function show(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "not set";
  return String(value);
}

function OutcomeLabel({ status }: { status: FacilityChangeRequest["status"] }) {
  const label =
    status === "approved" ? "Applied" : status === "rejected" ? "Rejected" : "Withdrawn";
  const tone =
    status === "approved"
      ? "text-brand-700"
      : status === "rejected"
        ? "text-accent-strong"
        : "text-ink-muted";
  return <span className={`font-medium ${tone}`}>{label}</span>;
}
