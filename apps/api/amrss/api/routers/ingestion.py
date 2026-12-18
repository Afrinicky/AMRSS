import uuid
from typing import Any

from fastapi import APIRouter, Header, HTTPException, Request, status
from pydantic import BaseModel
from sqlalchemy import func, select

from amrss.api.deps import ClientContext, CurrentPrincipal, DbSession
from amrss.api.scope_resolution import assert_facility_in_scope
from amrss.config import get_settings
from amrss.ingestion import service, standing
from amrss.ingestion.contract import build_contract
from amrss.models import Facility, UploadBatch, UploadQcFinding
from amrss.models.enums import BatchStatus, FacilityStatus, QcFindingSeverity
from amrss.security.permissions import Permission
from amrss.security.scope import Principal, facility_in_scope, scope_facility_ids

router = APIRouter(prefix="/ingestion", tags=["ingestion"])


@router.get("/contract", summary="What an uploader's payload may contain")
def read_contract(principal: CurrentPrincipal) -> dict[str, Any]:
    """The vocabulary the ingestion schema accepts, for a client to read first.

    Any signed-in account may read it: it is the same list the schema enforces,
    and an uploader needs it before its first upload. See
    ``amrss.ingestion.contract`` for why it is published at all.
    """
    del principal
    return build_contract(get_settings().minimum_uploader_version)


def _resolve_upload_facility(
    db: DbSession, principal: Principal, payload_facility_code: str
) -> Facility:
    """Which facility a submitted batch belongs to.

    A facility-scoped account (laboratory staff) can only be one laboratory, and
    the payload must agree with it. A non-scoped authority — the regional AMR
    administrator uploading on a laboratory's behalf — names the facility in the
    payload instead, and may reach any facility within its own block; the
    national authority reaches any facility at all. Either way the batch lands
    against a real, in-scope facility rather than wherever the payload asked.
    """
    if principal.home_facility_id is not None:
        facility = db.get(Facility, principal.facility_id)
        if facility is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Facility not found")
        if payload_facility_code != facility.code:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=(
                    "The payload declares a different facility than the authenticated "
                    "account is scoped to."
                ),
            )
        return facility

    # Not tied to one facility: an administrator uploading on a laboratory's
    # behalf. What bounds it is the *act* scope, never the view scope — an
    # account whose reading was widened to a district has not been given
    # anything to write with, and gating this on a view permission would mean
    # exactly that.
    facility = db.scalar(select(Facility).where(Facility.code == payload_facility_code))
    if facility is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"No facility with code {payload_facility_code!r}",
        )
    if not facility_in_scope(db, principal, facility.id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="That facility is outside the scope you may submit for.",
        )
    return facility


class FacilityStandingResponse(BaseModel):
    facility_code: str
    facility_name: str
    facility_status: str
    whonet_config_version: str | None
    in_figures: int
    held_new: int
    held_corrections: int
    batches_awaiting_review: int
    coverage_start: str | None
    coverage_end: str | None
    last_accepted_upload_at: str | None


@router.get(
    "/facility-standing",
    response_model=FacilityStandingResponse,
    summary="What the platform holds and counts for one laboratory",
)
def read_facility_standing(
    db: DbSession,
    principal: CurrentPrincipal,
    facility_code: str | None = None,
) -> FacilityStandingResponse:
    """The uploader's answer to "what does the platform have of ours?".

    Counts only, for the one facility the caller uploads for, resolved exactly
    as a submitted batch is: a laboratory account reads its own laboratory, an
    authority uploading on a laboratory's behalf names it.
    """
    if not principal.has(Permission.UPLOAD_SUBMIT):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Requires permission: upload:submit",
        )
    if principal.home_facility_id is None and not facility_code:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Name the facility: facility_code is required for an account not tied to one.",
        )
    if principal.home_facility_id is not None and not facility_code:
        own = db.get(Facility, principal.facility_id)
        if own is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Facility not found")
        facility_code = own.code
    facility = _resolve_upload_facility(db, principal, facility_code or "")
    found = standing.facility_standing(db, facility)
    return FacilityStandingResponse(
        facility_code=found.facility_code,
        facility_name=found.facility_name,
        facility_status=found.facility_status,
        whonet_config_version=found.whonet_config_version,
        in_figures=found.in_figures,
        held_new=found.held_new,
        held_corrections=found.held_corrections,
        batches_awaiting_review=found.batches_awaiting_review,
        coverage_start=found.coverage_start.isoformat() if found.coverage_start else None,
        coverage_end=found.coverage_end.isoformat() if found.coverage_end else None,
        last_accepted_upload_at=(
            found.last_accepted_upload_at.isoformat() if found.last_accepted_upload_at else None
        ),
    )


class FindingResponse(BaseModel):
    code: str
    severity: QcFindingSeverity
    message: str
    affected_record_count: int


class IngestionResponse(BaseModel):
    batch_id: uuid.UUID
    status: BatchStatus
    isolates_accepted: int
    message: str
    findings: list[FindingResponse]


@router.post(
    "/batches",
    response_model=IngestionResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Submit a de-identified surveillance batch",
)
async def submit_batch(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    client: ClientContext,
    x_amrss_checksum: str = Header(..., description="SHA-256 of the compressed payload"),
) -> IngestionResponse:
    """Accept one transmission from a facility's offline uploader.

    The body is gzip-compressed JSON matching ``UploadPayload``. The checksum
    header covers the compressed bytes as sent, so it verifies exactly what
    crossed the network.
    """
    if not principal.has(Permission.UPLOAD_SUBMIT):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Requires permission: upload:submit",
        )

    settings = get_settings()
    body = await request.body()
    source_ip, _ = client

    # Decode first: the facility the batch belongs to may be named in the payload
    # (a regional authority uploading for a laboratory), not carried on the token.
    try:
        payload = service.decode_envelope(body, x_amrss_checksum, settings.max_upload_bytes)
        service.check_uploader_version(payload.uploader_version, settings.minimum_uploader_version)
    except service.IngestionError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    facility = _resolve_upload_facility(db, principal, payload.facility_code)

    # A suspended or retired facility must not be able to keep contributing.
    # Enrollment status gates submission, not just aggregation.
    if facility.status not in (FacilityStatus.ACTIVE, FacilityStatus.UNDER_VERIFICATION):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"Facility status is '{facility.status.value}'. Only active or "
                "under-verification facilities may submit data."
            ),
        )

    # A payload naming a data header the platform does not sanction is refused
    # here rather than staged: there is nothing to review and nothing to retain.
    try:
        result = service.ingest(
            db,
            facility=facility,
            payload=payload,
            raw_bytes=len(body),
            checksum=x_amrss_checksum,
            principal=principal,
            source_ip=source_ip,
        )
    except service.IngestionError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    return IngestionResponse(
        batch_id=result.batch_id,
        status=result.status,
        isolates_accepted=result.isolates_accepted,
        message=result.message,
        findings=[
            FindingResponse(
                code=finding.code,
                severity=finding.severity,
                message=finding.message,
                affected_record_count=finding.affected_record_count,
            )
            for finding in result.findings
        ],
    )


class BatchSummary(BaseModel):
    id: uuid.UUID
    facility_code: str
    facility_name: str
    uploaded_at: str
    status: BatchStatus
    record_count: int
    accepted_isolate_count: int
    uploader_version: str
    coverage_start: str | None
    coverage_end: str | None
    finding_count: int
    decision_reason: str | None
    decided_at: str | None
    #: Which decisions this caller may record on this batch, now. Computed here
    #: rather than in each client: a reviewer screen that offers a transition
    #: the server will refuse is worse than one that offers none.
    available_transitions: list[BatchStatus]


#: Where a batch may go from where it is.
#:
#: Settled states are absent rather than empty-listed as a reminder that they
#: are settled: a rejected batch holds no data to accept later, and a retracted
#: one was withdrawn on purpose. Accepted appears as a source because a batch
#: already counted can still be found wrong — that is what retraction is for,
#: and the figures it fed drop it on the next computation.
NEXT_STATES: dict[BatchStatus, tuple[BatchStatus, ...]] = {
    BatchStatus.STAGED: (BatchStatus.ACCEPTED, BatchStatus.QUARANTINED, BatchStatus.REJECTED),
    BatchStatus.QC_HOLD: (BatchStatus.ACCEPTED, BatchStatus.QUARANTINED, BatchStatus.REJECTED),
    BatchStatus.QUARANTINED: (BatchStatus.ACCEPTED, BatchStatus.RETRACTED),
    BatchStatus.ACCEPTED: (BatchStatus.QUARANTINED, BatchStatus.RETRACTED),
    BatchStatus.RETRACTED: (),
    BatchStatus.REJECTED: (),
}


def _available_transitions(current: BatchStatus, principal: Principal) -> list[BatchStatus]:
    """What this caller may do with a batch in this state.

    Mirrors exactly what ``transition_batch`` enforces, so the two cannot drift
    into a screen that offers a button the server then refuses.
    """
    if not principal.has(Permission.REVIEW_BATCH):
        return []
    may_retract = principal.has(Permission.RETRACT_BATCH)
    return [
        state
        for state in NEXT_STATES.get(current, ())
        if state is not BatchStatus.RETRACTED or may_retract
    ]


class BatchFinding(BaseModel):
    id: uuid.UUID
    code: str
    severity: QcFindingSeverity
    message: str
    affected_record_count: int
    resolved_at: str | None
    resolution_note: str | None


class BatchDetail(BatchSummary):
    findings: list[BatchFinding]


@router.get("/batches", response_model=list[BatchSummary])
def list_batches(
    db: DbSession,
    principal: CurrentPrincipal,
    batch_status: BatchStatus | None = None,
    limit: int = 50,
) -> list[BatchSummary]:
    """Upload history, bounded by what the caller may review.

    ``REVIEW_BATCH`` says a reviewer may act on batches; it does not say whose.
    A facility account sees its own, a district administrator its district's, a
    regional one its region's, and only a national account sees every one — so
    the filter is a list of facilities rather than a single special case for the
    narrowest role.
    """
    statement = (
        select(UploadBatch, Facility.code, Facility.name)
        .join(Facility, Facility.id == UploadBatch.facility_id)
        .order_by(UploadBatch.uploaded_at.desc())
        .limit(min(limit, 200))
    )

    if principal.home_facility_id is None and not principal.has(Permission.REVIEW_BATCH):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Requires permission: batch:review"
        )
    permitted = scope_facility_ids(db, principal)
    if permitted is not None:
        statement = statement.where(UploadBatch.facility_id.in_(permitted))

    if batch_status is not None:
        statement = statement.where(UploadBatch.status == batch_status)

    rows = db.execute(statement).all()

    # How many findings each batch carries, in one query rather than one per
    # batch. The old code asked only whether there were any and reported 1, so
    # a batch held on nine problems and one held on a single problem looked the
    # same on the queue a reviewer works from.
    counts: dict[uuid.UUID, int] = {}
    if rows:
        counts = {
            batch_id: total
            for batch_id, total in db.execute(
                select(UploadQcFinding.upload_batch_id, func.count(UploadQcFinding.id))
                .where(UploadQcFinding.upload_batch_id.in_([batch.id for batch, _, _ in rows]))
                .group_by(UploadQcFinding.upload_batch_id)
            ).all()
        }

    return [
        _summarise(batch, facility_code, facility_name, counts.get(batch.id, 0), principal)
        for batch, facility_code, facility_name in rows
    ]


def _summarise(
    batch: UploadBatch,
    facility_code: str,
    facility_name: str,
    finding_count: int,
    principal: Principal,
) -> BatchSummary:
    return BatchSummary(
        id=batch.id,
        facility_code=facility_code,
        facility_name=facility_name,
        uploaded_at=batch.uploaded_at.isoformat(),
        status=batch.status,
        record_count=batch.record_count,
        accepted_isolate_count=batch.accepted_isolate_count,
        uploader_version=batch.uploader_version,
        coverage_start=batch.coverage_start.isoformat() if batch.coverage_start else None,
        coverage_end=batch.coverage_end.isoformat() if batch.coverage_end else None,
        finding_count=finding_count,
        decision_reason=batch.decision_reason,
        decided_at=batch.decided_at.isoformat() if batch.decided_at else None,
        available_transitions=_available_transitions(batch.status, principal),
    )


@router.get("/batches/{batch_id}", response_model=BatchDetail)
def read_batch(batch_id: uuid.UUID, db: DbSession, principal: CurrentPrincipal) -> BatchDetail:
    """One batch and the quality findings that held it.

    Accepting a held batch is what puts its isolates into the regional
    antibiogram, so a reviewer has to be able to read what the quality checks
    actually said before deciding. Until this endpoint existed there was no way
    to: the list reported only that findings existed, and the uploader's own
    decision dialogue told a reviewer to go and read them in the web console,
    where no screen showed them either.
    """
    batch = db.get(UploadBatch, batch_id)
    if batch is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Batch not found")
    # Same bound as the list: a batch is a facility's, and its findings name
    # that facility's data quality.
    assert_facility_in_scope(db, principal, batch.facility_id)

    facility = db.get(Facility, batch.facility_id)
    findings = list(
        db.scalars(
            select(UploadQcFinding)
            .where(UploadQcFinding.upload_batch_id == batch.id)
            .order_by(UploadQcFinding.severity, UploadQcFinding.code)
        ).all()
    )
    summary = _summarise(
        batch,
        facility.code if facility else "",
        facility.name if facility else "",
        len(findings),
        principal,
    )
    return BatchDetail(
        **summary.model_dump(),
        findings=[
            BatchFinding(
                id=finding.id,
                code=finding.code,
                severity=finding.severity,
                message=finding.message,
                affected_record_count=finding.affected_record_count,
                resolved_at=finding.resolved_at.isoformat() if finding.resolved_at else None,
                resolution_note=finding.resolution_note,
            )
            for finding in findings
        ],
    )


class TransitionRequest(BaseModel):
    to_status: BatchStatus
    reason: str


@router.post("/batches/{batch_id}/transition", response_model=BatchSummary)
def transition_batch(
    batch_id: uuid.UUID,
    payload: TransitionRequest,
    db: DbSession,
    principal: CurrentPrincipal,
) -> BatchSummary:
    """Move a held batch to accepted, or quarantine and retract a faulty one.

    Retraction is a state change, never a delete. Because analytics filters on
    ACCEPTED, the aggregates the batch fed drop it automatically on the next
    computation (SDD 9.6).
    """
    if not principal.has(Permission.REVIEW_BATCH):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Requires permission: batch:review"
        )
    if payload.to_status is BatchStatus.RETRACTED and not principal.has(Permission.RETRACT_BATCH):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Requires permission: batch:retract"
        )
    if not payload.reason.strip():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="A reason is required: every lifecycle transition is auditable.",
        )

    batch = db.get(UploadBatch, batch_id)
    if batch is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Batch not found")
    # A batch belongs to the facility that submitted it, so accepting or
    # retracting one is an act on that facility — and retracting a neighbouring
    # district's upload would change figures its own administrator answers for.
    assert_facility_in_scope(db, principal, batch.facility_id)

    # A settled batch stays settled, and a state cannot be reached from one it
    # does not follow. Without this the endpoint took any status at all, so a
    # stale screen could re-accept a batch that had already been retracted and
    # silently put withdrawn isolates back into the figures.
    if payload.to_status not in _available_transitions(batch.status, principal):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"A batch that is {batch.status.value.replace('_', ' ')} cannot be moved to "
                f"{payload.to_status.value.replace('_', ' ')}."
            ),
        )

    service.transition(
        db, batch=batch, to_status=payload.to_status, principal=principal, reason=payload.reason
    )

    facility = db.get(Facility, batch.facility_id)
    finding_count = db.scalar(
        select(func.count(UploadQcFinding.id)).where(UploadQcFinding.upload_batch_id == batch.id)
    )
    return _summarise(
        batch,
        facility.code if facility else "",
        facility.name if facility else "",
        finding_count or 0,
        principal,
    )
