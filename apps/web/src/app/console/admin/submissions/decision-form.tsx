"use client";

import { useActionState, useEffect } from "react";
import { useFormStatus } from "react-dom";
import { useRouter } from "next/navigation";

import type { BatchStatus } from "@/lib/api";

import { decideBatch, type Outcome } from "./actions";

const FIELD = "mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink";
const LABEL = "block text-xs font-medium uppercase tracking-wide text-ink-muted";

const IDLE: Outcome = { ok: false, message: "" };

/** What each decision does, in the words of its consequence rather than its
 * database value. "Accepted" says nothing about what accepting causes. */
const DECISION: Record<string, { label: string; help: string }> = {
  accepted: {
    label: "Accept",
    help: "Counts these isolates in every antibiogram and regional figure.",
  },
  quarantined: {
    label: "Quarantine",
    help: "Holds the data out of the figures. It stays, and can be accepted later.",
  },
  rejected: {
    label: "Reject",
    help: "Refuses the batch. The laboratory corrects the records and sends again.",
  },
  retracted: {
    label: "Retract",
    help: "Withdraws data already counted. Every figure drops it at the next computation.",
  },
};

/**
 * The decision, with its reason, where the batch is.
 *
 * One form rather than a button per outcome: the reason is recorded against
 * whichever decision is taken, and a single note box between four buttons
 * attaches whatever was typed to whichever was pressed.
 *
 * On success the list behind this refreshes, so a decided batch moves out of
 * the queue without the reviewer reloading to find out whether anything
 * happened.
 */
export function DecisionForm({
  batchId,
  transitions,
}: {
  batchId: string;
  transitions: BatchStatus[];
}) {
  const router = useRouter();
  const [outcome, submit] = useActionState(decideBatch, IDLE);

  useEffect(() => {
    if (outcome.ok) router.refresh();
  }, [outcome, router]);

  if (transitions.length === 0) return null;

  return (
    <form action={submit} className="mt-4 border-t border-line pt-4">
      <input type="hidden" name="batch_id" value={batchId} />
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor={`decision-${batchId}`} className={LABEL}>
            Decision
          </label>
          <select id={`decision-${batchId}`} name="to_status" className={`${FIELD} sm:w-48`}>
            {transitions.map((value) => (
              <option key={value} value={value}>
                {DECISION[value]?.label ?? value}
              </option>
            ))}
          </select>
        </div>
        <div className="min-w-[16rem] flex-1">
          <label htmlFor={`reason-${batchId}`} className={LABEL}>
            What you checked, and what you concluded
          </label>
          <input id={`reason-${batchId}`} name="reason" maxLength={2000} className={FIELD} />
        </div>
        <Submit />
      </div>

      <ul className="mt-2 space-y-0.5 text-xs text-ink-muted">
        {transitions.map((value) => (
          <li key={value}>
            <span className="font-medium text-ink">{DECISION[value]?.label ?? value}</span>
            {DECISION[value] ? ` — ${DECISION[value].help}` : null}
          </li>
        ))}
      </ul>

      {outcome.message ? (
        <p
          role="status"
          className={`mt-2 text-xs ${outcome.ok ? "text-brand-700" : "text-accent-strong"}`}
        >
          {outcome.message}
        </p>
      ) : null}
    </form>
  );
}

/** Disabled while the decision is in flight, so it cannot be sent twice. */
function Submit() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-60"
    >
      {pending ? "Recording…" : "Record the decision"}
    </button>
  );
}
