"use client";

import { useActionState, useEffect } from "react";
import { useFormStatus } from "react-dom";
import { useRouter } from "next/navigation";

import { decideFacilityChange, type Outcome } from "./actions";

const FIELD = "mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink";
const LABEL = "block text-xs font-medium uppercase tracking-wide text-ink-muted";

const IDLE: Outcome = { ok: false, message: "" };

/**
 * Apply and Reject, with the answer where the question was asked.
 *
 * Two forms rather than one with two buttons: each carries its own note, and a
 * single note box between two buttons attaches whatever was typed to whichever
 * was pressed — which on a rejection is the text the laboratory reads.
 *
 * On success the list behind this is refreshed, so the request moves from
 * "awaiting a decision" to "decided" without the administrator reloading to
 * find out whether anything happened.
 */
export function DecisionForms({ requestId }: { requestId: string }) {
  return (
    <div className="mt-4 flex flex-wrap gap-3 border-t border-line pt-4">
      <DecisionForm requestId={requestId} decision="approve" />
      <DecisionForm requestId={requestId} decision="reject" />
    </div>
  );
}

function DecisionForm({
  requestId,
  decision,
}: {
  requestId: string;
  decision: "approve" | "reject";
}) {
  const router = useRouter();
  const [outcome, submit] = useActionState(decideFacilityChange, IDLE);
  const approving = decision === "approve";

  useEffect(() => {
    if (outcome.ok) router.refresh();
  }, [outcome, router]);

  return (
    <form action={submit} className="rounded-lg border border-line px-3 py-2">
      <input type="hidden" name="request_id" value={requestId} />
      <input type="hidden" name="decision" value={decision} />
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <label htmlFor={`${decision}-${requestId}`} className={LABEL}>
            {approving ? "Note (optional)" : "Why it is being rejected"}
          </label>
          <input
            id={`${decision}-${requestId}`}
            name="reason"
            maxLength={2000}
            className={`${FIELD} sm:w-72`}
          />
        </div>
        <Submit
          label={approving ? "Apply" : "Reject"}
          className={
            approving
              ? "bg-brand-600 text-white hover:bg-brand-700"
              : "border border-line text-ink hover:bg-surface-muted"
          }
        />
      </div>
      {outcome.message ? (
        <p
          role="status"
          className={`mt-2 max-w-sm text-xs ${outcome.ok ? "text-brand-700" : "text-accent-strong"}`}
        >
          {outcome.message}
        </p>
      ) : null}
    </form>
  );
}

/** Disabled while the decision is in flight, so it cannot be sent twice. */
function Submit({ label, className }: { label: string; className: string }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className={`rounded-lg px-3 py-2 text-sm font-medium disabled:opacity-60 ${className}`}
    >
      {pending ? "Working…" : label}
    </button>
  );
}
