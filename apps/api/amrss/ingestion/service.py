"""Batch ingestion: stage, gate, promote or hold.

The lifecycle (SDD 9.6) is staged → qc_hold → accepted → quarantined → retracted.
Two properties are non-negotiable:

- **Accepted data is never hard-deleted.** A batch found faulty after acceptance
  is quarantined and retracted, preserving the audit trail. Because the analytics
  query filters on ACCEPTED status, retraction removes the data from every
  aggregate automatically — recomputation is a consequence of the state change,
  not a separate cleanup that could be forgotten.
- **Nothing is silently dropped or silently accepted.** Every batch ends in a
  recorded state with a reason, and every state transition is audited.
"""

import gzip
import hashlib
import json
import uuid
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any

from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from amrss import audit
from amrss.analytics import interpretation as interpretation_engine
from amrss.analytics import methodology
from amrss.analytics import methodology as methodology_engine
from amrss.analytics.query import invalidate_record_cache
from amrss.audit import AuditAction
from amrss.ingestion import qc
from amrss.ingestion.payload import UploadPayload
from amrss.ingestion.whonet_aliases import aliased_codes, whonet_alias
from amrss.models import (
    AstResult,
    CanonicalAntibiotic,
    CanonicalOrganism,
    CanonicalSpecimenType,
    District,
    Facility,
    FacilityCodeMapping,
    Isolate,
    IsolateFieldValue,
    PlatformField,
    QcAttestation,
    RegionalBlock,
    UploadBatch,
    UploadQcFinding,
)
from amrss.models.enums import (
    BatchStatus,
    DictionaryEntityType,
    FieldTransmission,
    MappingStatus,
    MethodologyComponent,
    QcFindingSeverity,
)
from amrss.quality import gating
from amrss.security.scope import Principal


class IngestionError(Exception):
    """Rejection before a batch record exists — malformed envelope, bad checksum,
    unsupported client. These never reach the database as a batch because there is
    nothing trustworthy to record."""


@dataclass
class IngestionResult:
    batch_id: uuid.UUID
    status: BatchStatus
    isolates_accepted: int
    findings: list[qc.Finding]

    @property
    def message(self) -> str:
        if self.status is BatchStatus.ACCEPTED:
            noun = "isolate" if self.isolates_accepted == 1 else "isolates"
            return f"Accepted {self.isolates_accepted} {noun}."
        if self.status is BatchStatus.QC_HOLD:
            return (
                "Held for review by your Regional AMR administrator. The data is "
                "retained and will be included once the findings are resolved."
            )
        return "Rejected. No data from this batch has been retained."


def decode_envelope(body: bytes, declared_checksum: str, max_bytes: int) -> UploadPayload:
    """Verify and decode a transmitted payload.

    The checksum is computed over the *compressed* bytes as received, so it
    verifies exactly what crossed the network rather than something derived after
    parsing.
    """
    if len(body) > max_bytes:
        raise IngestionError(f"Payload exceeds the maximum accepted size of {max_bytes} bytes")

    actual = hashlib.sha256(body).hexdigest()
    if actual != declared_checksum:
        raise IngestionError(
            "Checksum mismatch: the payload does not match the checksum declared by the "
            "uploader, so it may have been altered or truncated in transit."
        )

    try:
        decompressed = gzip.decompress(body)
    except (OSError, EOFError) as exc:
        raise IngestionError("Payload is not valid gzip data") from exc

    try:
        document: Any = json.loads(decompressed)
    except json.JSONDecodeError as exc:
        raise IngestionError(f"Payload is not valid JSON: {exc}") from exc

    try:
        return UploadPayload.model_validate(document)
    except ValidationError as exc:
        raise IngestionError(
            f"Payload does not match the expected schema: {describe_schema_errors(exc)}"
        ) from exc
    except ValueError as exc:
        raise IngestionError(f"Payload does not match the expected schema: {exc}") from exc


def describe_schema_errors(error: ValidationError, *, limit: int = 6) -> str:
    """The schema's complaint, once per kind of problem rather than once per row.

    Pydantic reports every failing isolate separately, so a batch of five
    hundred with one wrong vocabulary produced five hundred near-identical
    paragraphs, and the screen that showed them to a laboratory was unreadable
    — the one thing anybody needed to know, which field and which value, was
    buried at the end of each. Grouped by field path (with the isolate index
    taken out) and by the value sent, the same failure reads as one line that
    names how many records it affected.
    """
    groups: dict[tuple[str, str], dict[str, object]] = {}
    for item in error.errors():
        path = ".".join("*" if isinstance(part, int) else str(part) for part in item.get("loc", ()))
        sent = item.get("input")
        shown = repr(sent) if isinstance(sent, (str, int, float, bool)) else ""
        key = (path, shown)
        group = groups.setdefault(key, {"count": 0, "message": item.get("msg", "")})
        group["count"] = int(group["count"]) + 1  # type: ignore[call-overload]

    lines: list[str] = []
    for (path, shown), group in list(groups.items())[:limit]:
        value = f" (sent {shown})" if shown else ""
        count = int(group["count"])  # type: ignore[call-overload]
        records = f" — {count} record(s)" if count > 1 or path.startswith("isolates") else ""
        lines.append(f"{path}{value}: {group['message']}{records}")
    remaining = len(groups) - limit
    if remaining > 0:
        lines.append(f"and {remaining} other problem(s)")
    return "; ".join(lines)


def transmissible_fields(db: Session) -> dict[str, PlatformField]:
    """The programme-defined headers a payload may carry a value for.

    Three conditions, and each one is a decision somebody made deliberately:
    the header exists in the registry, it has not been retired, and a superadmin
    marked it for transmission. A header left at its default stays inside the
    laboratory, so the absence of a decision is a refusal.

    Built-in reader fields are excluded outright. They have their own payload
    members, and ``governance.fields`` gives every programme-added key the
    ``custom_`` prefix a built-in can never hold, so this filter is a second
    lock on a door the payload schema has already bolted.
    """
    return {
        field.key: field
        for field in db.scalars(
            select(PlatformField).where(
                PlatformField.is_builtin.is_(False),
                PlatformField.is_active.is_(True),
                PlatformField.transmission == FieldTransmission.SURVEILLANCE,
            )
        )
    }


def check_custom_fields(db: Session, payload: UploadPayload) -> None:
    """Refuse a payload that carries a value the registry does not sanction.

    Refuse, not drop. A client that transmitted a value, was told "accepted" and
    had the value discarded would have no way to learn it went nowhere — the
    laboratory would believe it was reporting a field the platform never stored.
    The payload schema already rejects an unexpected key for the same reason;
    this is that rule applied to the one member whose keys it cannot know.
    """
    allowed = transmissible_fields(db)
    for entry in payload.isolates:
        for key in entry.custom_fields:
            field = allowed.get(key)
            if field is not None:
                continue
            existing = db.scalars(
                select(PlatformField).where(PlatformField.key == key)
            ).one_or_none()
            if existing is None:
                raise IngestionError(
                    f"'{key}' is not a data header on this platform. Review the data "
                    "headers in the uploader and map again."
                )
            if not existing.is_active:
                raise IngestionError(
                    f"The data header '{existing.label}' has been retired and no longer "
                    "accepts values. Review the mapping in the uploader."
                )
            raise IngestionError(
                f"The data header '{existing.label}' is held at the laboratory and is not "
                "transmitted. Remove it from the mapping, or ask the programme to mark it "
                "for transmission."
            )


def _version_tuple(version: str) -> tuple[int, ...]:
    parts = []
    for chunk in version.split("."):
        digits = "".join(character for character in chunk if character.isdigit())
        parts.append(int(digits) if digits else 0)
    return tuple(parts)


def check_uploader_version(declared: str, minimum: str) -> None:
    """SDD 8.4: reject clients below the minimum supported version.

    An outdated uploader may carry de-identification logic that a later release
    corrected, so accepting its data would import the defect the fix addressed.
    """
    if _version_tuple(declared) < _version_tuple(minimum):
        raise IngestionError(
            f"Uploader version {declared} is below the minimum supported version "
            f"{minimum}. Update the AMRSS uploader before submitting."
        )


def _build_qc_context(db: Session, facility: Facility, payload: UploadPayload) -> qc.QcContext:
    organisms = {
        code
        for (code,) in db.execute(
            select(CanonicalOrganism.code).where(CanonicalOrganism.is_active.is_(True))
        )
    }
    antibiotic_rows = db.execute(
        select(CanonicalAntibiotic.code, CanonicalAntibiotic.target_kingdom).where(
            CanonicalAntibiotic.is_active.is_(True)
        )
    ).all()
    specimens = {
        code
        for (code,) in db.execute(
            select(CanonicalSpecimenType.code).where(CanonicalSpecimenType.is_active.is_(True))
        )
    }

    # Approved facility mappings extend the set of codes the facility may use, so
    # a laboratory keeping its own local codes is not permanently in the warning
    # queue once a steward has mapped them.
    for entity_type, target in (
        (DictionaryEntityType.ORGANISM, organisms),
        (DictionaryEntityType.SPECIMEN_TYPE, specimens),
    ):
        for (local_code,) in db.execute(
            select(FacilityCodeMapping.local_code).where(
                FacilityCodeMapping.facility_id == facility.id,
                FacilityCodeMapping.entity_type == entity_type,
                FacilityCodeMapping.status == MappingStatus.APPROVED,
            )
        ):
            target.add(local_code)

    antibiotic_kingdoms = {code: kingdom for code, kingdom in antibiotic_rows}
    antibiotics = set(antibiotic_kingdoms)
    for (local_code,) in db.execute(
        select(FacilityCodeMapping.local_code).where(
            FacilityCodeMapping.facility_id == facility.id,
            FacilityCodeMapping.entity_type == DictionaryEntityType.ANTIBIOTIC,
            FacilityCodeMapping.status == MappingStatus.APPROVED,
        )
    ):
        antibiotics.add(local_code)

    # Built-in WHONET aliases resolve to a canonical entry too, so a file using
    # them must not be flagged as carrying unknown codes.
    organisms |= aliased_codes(DictionaryEntityType.ORGANISM)
    specimens |= aliased_codes(DictionaryEntityType.SPECIMEN_TYPE)
    antibiotics |= aliased_codes(DictionaryEntityType.ANTIBIOTIC)

    # Current revisions only. A superseded row shares its successor's hash, so
    # counting it would say nothing new, and the set is what decides whether an
    # arriving record is already held.
    existing_hashes = {
        record_hash
        for (record_hash,) in db.execute(
            select(Isolate.source_record_hash).where(
                Isolate.facility_id == facility.id,
                Isolate.superseded_at.is_(None),
            )
        )
    }

    recent_mean = db.scalar(
        select(func.avg(UploadBatch.accepted_isolate_count)).where(
            UploadBatch.facility_id == facility.id,
            UploadBatch.status == BatchStatus.ACCEPTED,
        )
    )

    block_id, expected_config = db.execute(
        select(RegionalBlock.id, RegionalBlock.whonet_config_standard)
        .join(District, District.regional_block_id == RegionalBlock.id)
        .where(District.id == facility.district_id)
    ).one()

    rules = methodology.resolve(
        db,
        regional_block_id=block_id,
        components=[MethodologyComponent.QC_RULES],
    ).get(MethodologyComponent.QC_RULES)

    return qc.QcContext(
        known_organism_codes=organisms,
        known_antibiotic_codes=antibiotics,
        known_specimen_codes=specimens,
        antibiotic_kingdoms=antibiotic_kingdoms,
        existing_record_hashes=existing_hashes,
        expected_whonet_config=expected_config,
        recent_mean_isolate_count=float(recent_mean) if recent_mean is not None else None,
        rules=dict(rules.parameters) if rules else {},
        today=date.today(),
    )


def _already_received(db: Session, *, facility: Facility, checksum: str) -> IngestionResult | None:
    """The same batch, arriving a second time.

    Delivery is at-least-once, not exactly-once. If the server commits a batch
    and the reply is lost — a reset, a timeout, a laptop lid closing — the
    uploader cannot tell that from a batch that never arrived, and sends it
    again. Ingesting it a second time would not duplicate any isolate, because
    every record is deduplicated on its hash, but it would raise
    RECORD_ALREADY_ACCEPTED against 100% of the payload, cross the duplicate-rate
    threshold, and park a second batch in QC_HOLD: an administrator asked to
    review a submission whose data is already accepted, and a facility told its
    upload is held when it is not.

    So a repeat of a batch whose data was retained returns that batch's own
    outcome. The checksum is over the compressed payload, so an identical
    checksum from one facility is the identical submission.

    Only ACCEPTED and QC_HOLD are replayed. A REJECTED batch retained nothing,
    so re-sending it is a genuinely new attempt — and the reason it was rejected
    may since have been resolved.
    """
    existing = db.execute(
        select(UploadBatch)
        .where(
            UploadBatch.facility_id == facility.id,
            UploadBatch.checksum == checksum,
            UploadBatch.status.in_((BatchStatus.ACCEPTED, BatchStatus.QC_HOLD)),
        )
        .order_by(UploadBatch.uploaded_at.desc())
        .limit(1)
    ).scalar_one_or_none()
    if existing is None:
        return None

    findings = [
        qc.Finding(
            code=f.code,
            severity=f.severity,
            message=f.message,
            affected_record_count=f.affected_record_count,
            detail=f.detail or {},
        )
        for f in existing.qc_findings
    ]
    return IngestionResult(existing.id, existing.status, existing.accepted_isolate_count, findings)


def ingest(
    db: Session,
    *,
    facility: Facility,
    payload: UploadPayload,
    raw_bytes: int,
    checksum: str,
    principal: Principal,
    source_ip: str | None = None,
) -> IngestionResult:
    """Stage a batch, run Tier-3 QC, and either accept it or hold it."""
    # Before a batch record exists: a payload naming a header the registry does
    # not sanction is refused outright, like a malformed envelope.
    check_custom_fields(db, payload)

    replayed = _already_received(db, facility=facility, checksum=checksum)
    if replayed is not None:
        return replayed

    batch = UploadBatch(
        facility_id=facility.id,
        submitted_by_id=principal.user_id,
        uploaded_at=datetime.now(UTC),
        record_count=len(payload.isolates),
        checksum=checksum,
        payload_bytes=raw_bytes,
        status=BatchStatus.STAGED,
        uploader_version=payload.uploader_version,
        whonet_config_version=payload.whonet_config_version,
        ast_breakpoint_standard=payload.ast_breakpoint_standard,
        coverage_start=payload.coverage_start,
        coverage_end=payload.coverage_end,
    )
    db.add(batch)
    db.flush()

    audit.record(
        db,
        action=AuditAction.UPLOAD_SUBMITTED,
        entity="upload_batch",
        entity_id=batch.id,
        principal=principal,
        source_ip=source_ip,
        after={"record_count": len(payload.isolates), "facility": facility.code},
    )

    context = _build_qc_context(db, facility, payload)
    outcome = qc.run(payload, context)

    for finding in outcome.findings:
        db.add(
            UploadQcFinding(
                upload_batch_id=batch.id,
                code=finding.code,
                severity=finding.severity,
                message=finding.message,
                affected_record_count=finding.affected_record_count,
                detail=finding.detail or None,
            )
        )

    if outcome.has_error:
        batch.status = BatchStatus.REJECTED
        batch.decided_at = datetime.now(UTC)
        batch.decision_reason = "; ".join(
            f.message for f in outcome.findings if f.severity is QcFindingSeverity.ERROR
        )
        audit.record(
            db,
            action=AuditAction.UPLOAD_REJECTED,
            entity="upload_batch",
            entity_id=batch.id,
            principal=principal,
            source_ip=source_ip,
            note=batch.decision_reason,
        )
        db.commit()
        return IngestionResult(batch.id, batch.status, 0, outcome.findings)

    accepted = _persist_isolates(
        db,
        batch=batch,
        facility=facility,
        payload=payload,
        already_accepted=context.existing_record_hashes,
    )
    batch.accepted_isolate_count = accepted
    db.flush()
    _interpret_what_just_arrived(db, facility=facility)

    if payload.qc_attestation is not None:
        _record_attestation(
            db, batch=batch, facility=facility, payload=payload, principal=principal
        )

    if outcome.has_warning:
        batch.status = BatchStatus.QC_HOLD
        batch.decision_reason = "Held for Regional AMR administrator review; see QC findings."
        action = AuditAction.UPLOAD_HELD
    else:
        batch.status = BatchStatus.ACCEPTED
        batch.decided_at = datetime.now(UTC)
        facility.last_accepted_upload_at = batch.uploaded_at
        action = AuditAction.UPLOAD_ACCEPTED
        # New isolates are now eligible; anything loaded before this is stale.
        invalidate_record_cache()

    audit.record(
        db,
        action=action,
        entity="upload_batch",
        entity_id=batch.id,
        principal=principal,
        source_ip=source_ip,
        after={"status": batch.status.value, "isolates": accepted},
    )
    db.commit()
    return IngestionResult(batch.id, batch.status, accepted, outcome.findings)


def _interpret_what_just_arrived(db: Session, *, facility: Facility) -> int:
    """Turn this upload's measurements into categories, now rather than later.

    Real WHONET exports frequently carry only zone diameters and MICs; those
    arrive as ``PENDING_INTERPRETATION`` and count towards nothing until the
    breakpoint table is applied to them. Leaving that to a button someone has to
    remember to press is how a platform accepts a laboratory's whole history and
    then shows every figure as withheld — the upload says "accepted" and the
    antibiogram stays empty, with nothing on either screen to connect the two.

    Scoped to the uploading facility, so a large deployment is not reinterpreted
    on every upload. Failures are swallowed deliberately: an upload that passed
    every check is accepted whether or not a breakpoint table exists to read it
    with, and the pending count already reports the gap.
    """
    try:
        report = interpretation_engine.interpret_pending(
            db,
            methodology_engine.resolve(db, regional_block_id=facility.district.regional_block_id),
            facility_id=facility.id,
            commit=False,
        )
    except interpretation_engine.BreakpointsNotConfiguredError:
        return 0
    return report.interpreted


def _persist_isolates(
    db: Session,
    *,
    batch: UploadBatch,
    facility: Facility,
    payload: UploadPayload,
    already_accepted: set[str],
) -> int:
    """Persist the isolates a batch contributes.

    Records this facility already sent are skipped rather than re-inserted. Under
    incremental sync a resend is a normal client-side condition — a reset
    last-sync marker, a retried transmission — not corruption, so it is reported
    as a QC finding and the surviving records are still accepted. Attempting the
    insert would abort the whole batch on a unique-constraint violation and lose
    the genuinely new records alongside the repeats.

    An amendment is the exception, and the one case where a record already held
    is written again. A laboratory that corrects a susceptibility reading in
    WHONET is saying the figure the platform published is wrong; refusing it as
    a duplicate would leave the national aggregate disagreeing with the bench
    book that produced it. So the row held is superseded — kept, marked, and
    dropped from every aggregate at once — and the correction is inserted beside
    it as the next revision. Nothing is updated in place: a figure that changed
    has to be traceable to the correction that changed it.
    """
    organisms = {o.code: o for o in db.scalars(select(CanonicalOrganism))}
    antibiotics = {a.code: a for a in db.scalars(select(CanonicalAntibiotic))}
    specimens = {s.code: s for s in db.scalars(select(CanonicalSpecimenType))}
    custom_headers = transmissible_fields(db)

    mappings: dict[tuple[DictionaryEntityType, str], str] = {}
    for mapping in db.scalars(
        select(FacilityCodeMapping).where(
            FacilityCodeMapping.facility_id == facility.id,
            FacilityCodeMapping.status == MappingStatus.APPROVED,
        )
    ):
        if mapping.canonical_code:
            mappings[(mapping.entity_type, mapping.local_code)] = mapping.canonical_code

    def canonical(entity_type: DictionaryEntityType, local_code: str) -> str:
        # A steward-approved facility mapping wins (it is a deliberate local
        # decision); then a built-in WHONET alias; then the code stands for
        # itself, which is the common case now the dictionary is seeded with
        # WHONET codes.
        if (entity_type, local_code) in mappings:
            return mappings[(entity_type, local_code)]
        return whonet_alias(entity_type, local_code) or local_code

    seen: set[str] = set(already_accepted)
    accepted = 0

    for entry in payload.isolates:
        superseded: Isolate | None = None
        if entry.source_record_hash in seen:
            if not entry.amends_previous:
                continue
            superseded = db.scalar(
                select(Isolate).where(
                    Isolate.facility_id == facility.id,
                    Isolate.source_record_hash == entry.source_record_hash,
                    Isolate.superseded_at.is_(None),
                )
            )
            # Declared as an amendment but there is nothing current to amend:
            # the record was retracted with its batch, or purged. Treated as
            # the new record it now is, rather than refused.
            if superseded is not None and superseded.content_hash == entry.content_hash:
                # The same content arriving again is a resend, not a
                # correction, whatever the client called it.
                continue
        seen.add(entry.source_record_hash)

        organism = organisms.get(canonical(DictionaryEntityType.ORGANISM, entry.organism_code))
        specimen = specimens.get(
            canonical(DictionaryEntityType.SPECIMEN_TYPE, entry.specimen_type_code)
        )
        # Unmapped codes were already reported as a QC finding; the isolate is not
        # persisted because it has nothing to aggregate against, and inventing a
        # placeholder canonical entry would corrupt every future statistic.
        if organism is None or specimen is None:
            continue

        iso_year, iso_week, _ = entry.specimen_date.isocalendar()
        isolate = Isolate(
            facility_id=facility.id,
            upload_batch_id=batch.id,
            specimen_date=entry.specimen_date,
            specimen_iso_year=iso_year,
            specimen_iso_week=iso_week,
            age_band=entry.age_band,
            age_exact_years=entry.age_exact_years,
            sex=entry.sex,
            care_setting=entry.care_setting,
            canonical_specimen_type_id=specimen.id,
            canonical_organism_id=organism.id,
            organism_kingdom=organism.kingdom,
            patient_linkage_key=bytes.fromhex(entry.patient_linkage_key),
            source_record_hash=entry.source_record_hash,
            content_hash=entry.content_hash,
            revision=(superseded.revision + 1) if superseded is not None else 1,
        )
        if superseded is not None:
            # Marked before the successor is flushed, not after: only one
            # revision of a record may be current, and the index that says so
            # would refuse the insert while both still were.
            superseded.superseded_at = datetime.now(UTC)
            db.flush()

        db.add(isolate)
        db.flush()

        if superseded is not None:
            superseded.superseded_by_id = isolate.id

        for key, value in entry.custom_fields.items():
            header = custom_headers.get(key)
            # ingest() already refused a payload naming a header the registry
            # does not sanction, so this guard only covers a direct caller.
            if header is None or not value.strip():
                continue
            db.add(
                IsolateFieldValue(
                    isolate_id=isolate.id,
                    platform_field_id=header.id,
                    value=value.strip()[:512],
                )
            )

        for result in entry.ast_results:
            antibiotic = antibiotics.get(
                canonical(DictionaryEntityType.ANTIBIOTIC, result.antibiotic_code)
            )
            if antibiotic is None:
                continue
            db.add(
                AstResult(
                    isolate_id=isolate.id,
                    canonical_antibiotic_id=antibiotic.id,
                    result=result.result,
                    mic_value=result.mic_value,
                    mic_operator=result.mic_operator,
                    zone_diameter_mm=result.zone_diameter_mm,
                    test_method=result.test_method,
                )
            )
        accepted += 1

    return accepted


def _record_attestation(
    db: Session,
    *,
    batch: UploadBatch,
    facility: Facility,
    payload: UploadPayload,
    principal: Principal,
) -> None:
    attestation = payload.qc_attestation
    assert attestation is not None

    existing = db.scalar(
        select(QcAttestation).where(
            QcAttestation.facility_id == facility.id,
            QcAttestation.period_start == attestation.period_start,
        )
    )
    if existing is not None:
        return

    db.add(
        QcAttestation(
            facility_id=facility.id,
            period_start=attestation.period_start,
            period_end=attestation.period_end,
            status=attestation.status,
            corrective_action=attestation.corrective_action,
            notes=attestation.notes,
            submitted_at=datetime.now(UTC),
            submitted_by_id=principal.user_id,
            upload_batch_id=batch.id,
        )
    )
    audit.record(
        db,
        action=AuditAction.QC_ATTESTATION_SUBMITTED,
        entity="qc_attestation",
        entity_id=batch.id,
        principal=principal,
        after={"status": attestation.status.value},
    )

    # An attestation arriving with an upload changes the facility's compliance
    # state, so recompute it now. Deferring to a later job would leave the quality
    # dashboard reporting a gap the laboratory has just closed.
    db.flush()
    gating.refresh(
        db,
        facility,
        methodology_engine.resolve(db, regional_block_id=facility.district.regional_block_id),
    )


def transition(
    db: Session,
    *,
    batch: UploadBatch,
    to_status: BatchStatus,
    principal: Principal,
    reason: str,
) -> UploadBatch:
    """Move a batch to a new lifecycle state.

    Retraction is a state change rather than a delete: the rows stay, the audit
    trail stays, and every aggregate the batch fed drops it on the next
    computation because the analytics query filters on ACCEPTED.
    """
    before = batch.status
    actions = {
        BatchStatus.ACCEPTED: AuditAction.UPLOAD_ACCEPTED,
        BatchStatus.QUARANTINED: AuditAction.UPLOAD_QUARANTINED,
        BatchStatus.RETRACTED: AuditAction.UPLOAD_RETRACTED,
        BatchStatus.REJECTED: AuditAction.UPLOAD_REJECTED,
        BatchStatus.QC_HOLD: AuditAction.UPLOAD_HELD,
    }

    batch.status = to_status
    batch.decided_at = datetime.now(UTC)
    batch.decided_by_id = principal.user_id
    batch.decision_reason = reason

    # Any move into or out of ACCEPTED changes which isolates the aggregates may
    # count — a retraction most of all, which has to stop being reported now
    # rather than whenever a cache window happens to close.
    if BatchStatus.ACCEPTED in (before, to_status):
        invalidate_record_cache()

    if to_status is BatchStatus.ACCEPTED:
        facility = db.get(Facility, batch.facility_id)
        # Also the moment a held or quarantined batch's measurements become
        # countable, and the only moment for a batch stored before interpretation
        # ran on arrival.
        if facility is not None:
            _interpret_what_just_arrived(db, facility=facility)
        if facility is not None and (
            facility.last_accepted_upload_at is None
            or facility.last_accepted_upload_at < batch.uploaded_at
        ):
            facility.last_accepted_upload_at = batch.uploaded_at

    audit.record(
        db,
        action=actions[to_status],
        entity="upload_batch",
        entity_id=batch.id,
        principal=principal,
        before={"status": before.value},
        after={"status": to_status.value},
        note=reason,
    )
    db.commit()
    return batch
