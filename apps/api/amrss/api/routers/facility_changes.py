"""Changes a laboratory proposes to its own register entry.

A laboratory knows its own name, who to ring there and where the building
stands better than head office ever will. But the facility register is not its
private record: regional and national figures are grouped by it, the map is
drawn from it, and every batch ever submitted is tied to one row in it. So the
laboratory proposes and the tier above it rules — district, regional or
national, whichever sees that facility.

Three rules shape everything here.

**The code is not proposable.** It is the identity batches carry; changing it
would orphan every isolate already submitted. It is absent from
``PROPOSABLE_FIELDS`` and there is no second route to it.

**An approver editing does not need approving.** Someone who already holds
``facility:approve_details`` for a facility is the person a request would be
sent to, so their change applies directly and is audited as approved by them.
Routing it into a queue they would immediately clear themselves is theatre, and
theatre in an approval trail devalues the entries that mean something.

**A request carries both sides.** What is proposed, and what those same fields
held when it was proposed. An approver weeks later can see what the change
actually was, and a request the register has moved on underneath is visible as
stale rather than silently overwriting work somebody else did.
"""

import uuid
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from amrss import audit
from amrss.api.deps import CurrentPrincipal, DbSession, client_context
from amrss.audit import AuditAction
from amrss.models import AppUser, Facility, FacilityChangeRequest
from amrss.models.enums import FacilityChangeStatus
from amrss.security.permissions import Permission
from amrss.security.scope import Principal, scope_facility_ids

router = APIRouter(tags=["facility-changes"])

#: What a laboratory may propose, and nothing else.
#:
#: Note what is missing. The code, because it is the identity. Status, because
#: a laboratory suspending or reactivating itself is not a correction. The MOU
#: fields and the upload schedule, because those are the programme's side of
#: the agreement, not the laboratory's description of itself.
PROPOSABLE_FIELDS: tuple[str, ...] = (
    "name",
    "contact_name",
    "contact_email",
    "contact_phone",
    "latitude",
    "longitude",
    "whonet_config_version",
)


class ChangeProposal(BaseModel):
    """A proposed correction. Every field optional; omitted means unchanged.

    ``None`` is a value here, not an omission — clearing a contact number that
    is no longer anybody's is a legitimate correction — so the fields actually
    being changed are taken from what the caller sent, not from what is
    non-null. ``model_fields_set`` is what makes that distinction.
    """

    name: str | None = None
    contact_name: str | None = None
    contact_email: str | None = None
    contact_phone: str | None = None
    latitude: float | None = None
    longitude: float | None = None
    whonet_config_version: str | None = None
    reason: str = Field(min_length=3, max_length=2000)

    #: Which facility, for an account that is not one laboratory's.
    #:
    #: A laboratory account omits it: there is exactly one facility it could
    #: mean. An administrator editing a facility it oversees has no home
    #: facility at all, so it names one — bounded, like everything else here,
    #: by what that account may act on.
    facility_id: uuid.UUID | None = None

    @field_validator("name")
    @classmethod
    def _name_is_not_blank(cls, value: str | None) -> str | None:
        """A facility with no name is unidentifiable on every screen that lists
        one, so the one field that cannot be cleared is this."""
        if value is not None and not value.strip():
            raise ValueError("A facility must have a name.")
        return value.strip() if value else value

    @field_validator("latitude")
    @classmethod
    def _latitude_is_on_earth(cls, value: float | None) -> float | None:
        if value is not None and not -90 <= value <= 90:
            raise ValueError("Latitude must be between -90 and 90 degrees.")
        return value

    @field_validator("longitude")
    @classmethod
    def _longitude_is_on_earth(cls, value: float | None) -> float | None:
        if value is not None and not -180 <= value <= 180:
            raise ValueError("Longitude must be between -180 and 180 degrees.")
        return value


class Decision(BaseModel):
    reason: str = Field(default="", max_length=2000)


class ChangeRequestResponse(BaseModel):
    id: str
    facility_id: str
    facility_code: str
    facility_name: str
    status: FacilityChangeStatus
    reason: str
    requested_at: datetime
    requested_by: str | None
    proposed: dict[str, Any]
    previous: dict[str, Any]
    decided_at: datetime | None
    decided_by: str | None
    decision_reason: str | None
    #: True when the register moved under this request: one of the fields it
    #: proposes no longer holds the value it was proposed against. The approver
    #: is then looking at a different change from the one submitted.
    stale: bool


def _summarise(db: Session, request_row: FacilityChangeRequest) -> ChangeRequestResponse:
    facility = request_row.facility
    requester = (
        db.get(AppUser, request_row.requested_by_id) if request_row.requested_by_id else None
    )
    decider = db.get(AppUser, request_row.decided_by_id) if request_row.decided_by_id else None
    return ChangeRequestResponse(
        id=str(request_row.id),
        facility_id=str(facility.id),
        facility_code=facility.code,
        facility_name=facility.name,
        status=request_row.status,
        reason=request_row.reason,
        requested_at=request_row.requested_at,
        requested_by=requester.full_name if requester else None,
        proposed=request_row.proposed,
        previous=request_row.previous,
        decided_at=request_row.decided_at,
        decided_by=decider.full_name if decider else None,
        decision_reason=request_row.decision_reason,
        stale=(
            request_row.status is FacilityChangeStatus.PENDING
            and any(getattr(facility, field) != was for field, was in request_row.previous.items())
        ),
    )


def _may_approve_for(db: Session, principal: Principal, facility_id: uuid.UUID) -> bool:
    if not principal.has(Permission.APPROVE_FACILITY_DETAILS):
        return False
    permitted = scope_facility_ids(db, principal)
    return permitted is None or facility_id in permitted


def _apply(facility: Facility, proposed: dict[str, Any]) -> None:
    for field, value in proposed.items():
        if field not in PROPOSABLE_FIELDS:  # pragma: no cover - guarded on the way in
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{field} cannot be changed here.")
        setattr(facility, field, value)


@router.post(
    "/facility/change-requests",
    response_model=ChangeRequestResponse,
    status_code=status.HTTP_201_CREATED,
)
def propose(
    payload: ChangeProposal,
    request: Request,
    principal: CurrentPrincipal,
    db: DbSession,
) -> ChangeRequestResponse:
    """Propose a correction to one's own facility.

    Applied immediately when the caller could have approved it anyway; queued
    otherwise.
    """
    target_id = payload.facility_id or principal.facility_id
    if target_id is None:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "This account is not tied to one facility, so name the facility to correct.",
        )
    # Naming a facility other than one's own is an administrative act, and is
    # allowed only where the account could approve the change anyway. 404
    # rather than 403 outside scope, like every other administrative endpoint
    # here: whether a facility exists elsewhere is itself information.
    if target_id != principal.facility_id and not _may_approve_for(db, principal, target_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Facility not found")
    if not principal.has(Permission.PROPOSE_FACILITY_DETAILS) and not _may_approve_for(
        db, principal, target_id
    ):
        raise HTTPException(
            status.HTTP_403_FORBIDDEN,
            "Proposing a change to facility details needs facility:propose_details.",
        )

    facility = db.get(Facility, target_id)
    if facility is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Facility not found")

    changed = payload.model_fields_set - {"reason", "facility_id"}
    proposed = {field: getattr(payload, field) for field in sorted(changed)}
    # Sending a field back unchanged is not a change, and a queue full of
    # requests that alter nothing is a queue nobody reads.
    proposed = {k: v for k, v in proposed.items() if getattr(facility, k) != v}
    if not proposed:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "Nothing was changed: every value sent already matches the register.",
        )

    previous = {field: getattr(facility, field) for field in proposed}
    now = datetime.now(UTC)
    decides_now = _may_approve_for(db, principal, facility.id)

    row = FacilityChangeRequest(
        facility_id=facility.id,
        requested_by_id=principal.user_id,
        requested_at=now,
        reason=payload.reason.strip(),
        proposed=proposed,
        previous=previous,
        status=(FacilityChangeStatus.APPROVED if decides_now else FacilityChangeStatus.PENDING),
        decided_by_id=principal.user_id if decides_now else None,
        decided_at=now if decides_now else None,
        decision_reason="Applied directly: the account may approve this facility."
        if decides_now
        else None,
    )
    db.add(row)

    if decides_now:
        _apply(facility, proposed)

    source_ip, user_agent = client_context(request)
    audit.record(
        db,
        action=(
            AuditAction.FACILITY_CHANGE_APPROVED
            if decides_now
            else AuditAction.FACILITY_CHANGE_REQUESTED
        ),
        entity="facility",
        entity_id=facility.id,
        principal=principal,
        source_ip=source_ip,
        user_agent=user_agent,
        before=previous,
        after=proposed,
        note=payload.reason.strip(),
    )
    db.commit()
    db.refresh(row)
    return _summarise(db, row)


@router.get("/facility/change-requests", response_model=list[ChangeRequestResponse])
def list_requests(
    principal: CurrentPrincipal,
    db: DbSession,
    pending_only: bool = False,
) -> list[ChangeRequestResponse]:
    """Requests this account may see: its own facility's, or every facility in
    its administrative scope."""
    query = select(FacilityChangeRequest).order_by(FacilityChangeRequest.requested_at.desc())

    if principal.has(Permission.APPROVE_FACILITY_DETAILS):
        permitted = scope_facility_ids(db, principal)
        if permitted is not None:
            query = query.where(FacilityChangeRequest.facility_id.in_(permitted))
    elif principal.facility_id is not None:
        query = query.where(FacilityChangeRequest.facility_id == principal.facility_id)
    else:
        return []

    if pending_only:
        query = query.where(FacilityChangeRequest.status == FacilityChangeStatus.PENDING)

    return [_summarise(db, row) for row in db.scalars(query).all()]


def _pending(db: Session, request_id: uuid.UUID) -> FacilityChangeRequest:
    row = db.get(FacilityChangeRequest, request_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Change request not found")
    if row.status is not FacilityChangeStatus.PENDING:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            f"This request was already {row.status.value}.",
        )
    return row


@router.post("/facility/change-requests/{request_id}/approve", response_model=ChangeRequestResponse)
def approve(
    request_id: uuid.UUID,
    payload: Decision,
    request: Request,
    principal: CurrentPrincipal,
    db: DbSession,
) -> ChangeRequestResponse:
    row = _pending(db, request_id)
    if not _may_approve_for(db, principal, row.facility_id):
        # 404 rather than 403 across a scope boundary, as every other
        # administrative endpoint here does: whether a facility outside your
        # scope has a pending request is itself information.
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Change request not found")

    facility = row.facility
    before = {field: getattr(facility, field) for field in row.proposed}
    _apply(facility, row.proposed)
    row.status = FacilityChangeStatus.APPROVED
    row.decided_by_id = principal.user_id
    row.decided_at = datetime.now(UTC)
    row.decision_reason = payload.reason.strip() or None

    source_ip, user_agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.FACILITY_CHANGE_APPROVED,
        entity="facility",
        entity_id=facility.id,
        principal=principal,
        source_ip=source_ip,
        user_agent=user_agent,
        before=before,
        after=row.proposed,
        note=row.decision_reason,
    )
    db.commit()
    db.refresh(row)
    return _summarise(db, row)


@router.post("/facility/change-requests/{request_id}/reject", response_model=ChangeRequestResponse)
def reject(
    request_id: uuid.UUID,
    payload: Decision,
    request: Request,
    principal: CurrentPrincipal,
    db: DbSession,
) -> ChangeRequestResponse:
    row = _pending(db, request_id)
    if not _may_approve_for(db, principal, row.facility_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Change request not found")

    row.status = FacilityChangeStatus.REJECTED
    row.decided_by_id = principal.user_id
    row.decided_at = datetime.now(UTC)
    row.decision_reason = payload.reason.strip() or None

    source_ip, user_agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.FACILITY_CHANGE_REJECTED,
        entity="facility",
        entity_id=row.facility_id,
        principal=principal,
        source_ip=source_ip,
        user_agent=user_agent,
        after=row.proposed,
        note=row.decision_reason,
    )
    db.commit()
    db.refresh(row)
    return _summarise(db, row)


@router.post(
    "/facility/change-requests/{request_id}/withdraw", response_model=ChangeRequestResponse
)
def withdraw(
    request_id: uuid.UUID,
    principal: CurrentPrincipal,
    db: DbSession,
) -> ChangeRequestResponse:
    """Taken back by the laboratory that raised it, before anybody ruled."""
    row = _pending(db, request_id)
    if row.requested_by_id != principal.user_id and row.facility_id != principal.facility_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Change request not found")

    row.status = FacilityChangeStatus.WITHDRAWN
    row.decided_at = datetime.now(UTC)
    db.commit()
    db.refresh(row)
    return _summarise(db, row)
