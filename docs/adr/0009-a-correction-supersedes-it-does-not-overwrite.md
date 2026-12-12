# ADR-0009 — A correction supersedes the record it corrects; nothing is overwritten

**Status:** Accepted
**Relates to:** ADR-0003, ADR-0004, SDD §6.4, SDD §9.6

## Context

A record arriving from a laboratory is identified by `source_record_hash`: a
hash over the patient's linkage key, the specimen number, the specimen date and
the organism. Ingestion skips a record whose hash it already holds, which is
right for a retransmission — delivery is at-least-once, and a reset last-sync
marker or a lost reply makes a facility send what it has already sent.

It is wrong for a correction. None of the four things in that hash change when
a laboratory fixes a susceptibility reading, an age or a specimen type in
WHONET. The platform therefore had no way to learn that a figure it had
published was no longer what the bench book said, and no mechanism by which a
laboratory could tell it. A surveillance system whose national aggregate cannot
be brought into agreement with its own source records is not auditable, and the
first time a district queried a resistance percentage against the laboratory
that produced it, the two would differ with no way to reconcile them.

Three options were considered.

1. **Update the row in place.** Cheapest, and the figure corrects itself. But a
   published national figure would change with nothing recording that it had,
   or why, which is the same objection ADR-0003 raised against editing a
   methodology version in place.
2. **Let the facility retract and resubmit.** Already possible at batch
   granularity, and far too blunt: retracting a batch of 500 records to correct
   one removes 499 correct ones from every aggregate until the batch is sent
   again.
3. **Supersede.** The correction is a new row; the row it replaces is kept and
   marked.

## Decision

**A correction is a new revision of the record, and the version it replaces is
retained.** `isolate` carries `revision`, `superseded_at` and
`superseded_by_id`. Ingesting an amendment marks the current row superseded and
inserts the correction beside it with the next revision number. No column on
the earlier row is otherwise touched.

**Eligibility excludes superseded rows, in one place.** `analytics/query.py`
already enforced "accepted batch, active facility" for every computation in the
system; `superseded_at IS NULL` joins it there. A correction therefore
recomputes every figure that rested on the old value, for the same reason that
retracting a batch does, and no downstream computation has to know that
revisions exist.

**One current revision per record, enforced by the database.** The unique
constraint on `(facility_id, source_record_hash)` becomes a partial unique index
with `WHERE superseded_at IS NULL`. The history beside it is unconstrained.

**An amendment is declared by the uploader, not inferred by the platform.** The
payload carries `content_hash` — a hash over what the record says, as opposed to
which record it is — and an explicit `amends_previous` flag. The platform does
not diff a record against what it holds and decide for itself, for two reasons:
rows ingested before this ADR have no content hash to compare against, and an
amendment is consequential enough that it should be something a facility stated
rather than something a server deduced.

**The content hash is also the uploader's own test.** It keeps the content hash
of every record it has sent, so it can tell a corrected record from an untouched
one without asking the server, and send only what has actually changed.

**A correction requires the sign-off, whatever the facility's settings say.** A
facility may waive the approval requirement for new results. It may not waive it
for rewriting what it has already told the programme: `evaluateUploadGate`
requires a current approval whenever the batch contains an amendment.

## Consequences

- A figure that changed can be traced to the correction that changed it: the
  superseded row names the revision that replaced it and the batch that carried
  it, and `RECORD_AMENDED` appears on that batch's QC findings.
- `isolate` grows by one row per correction. Corrections are rare relative to
  new results; the cost is bounded by how often a laboratory revises its own
  bench book.
- A record whose previous content the uploader does not know — a ledger line
  written before content hashes existed — is treated as unchanged. The
  alternative, resending a laboratory's whole history to find out what differs,
  reaches the platform as a duplicate storm and parks the batch for review.
- Deleting isolates must clear `superseded_by_id` first; `admin/purge.py` does.
- An amendment naming a record the platform does not currently hold — retracted
  with its batch, or purged — is ingested as a new record rather than refused.
