"""Administrative endpoints: enrollment, blocks, stewardship, audit.

Everything here changes configuration rather than computing over data, and every
write is audited. The distinction matters because these actions have no visible
effect at the moment they happen — activating a facility changes what next
month's antibiogram says, and without a trail there is no way to answer "why did
this figure move" a quarter later.

Adding a regional block is an endpoint, not a migration (ADR-0002, SDD 9.3).
That is the whole reason a second Ghanaian region is an afternoon of data entry
rather than a release.
"""

import uuid
from datetime import UTC, date, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import false, func, or_, select

from amrss import audit
from amrss.admin import enrollment, purge
from amrss.analytics import coverage
from amrss.api.deps import (
    CurrentPrincipal,
    DbSession,
    NationalPrincipal,
    client_context,
    requires,
    requires_any,
)
from amrss.api.scope_resolution import (
    assert_block_in_scope,
    assert_district_in_scope,
    assert_facility_in_scope,
)
from amrss.audit import AuditAction
from amrss.models import (
    AppUser,
    AuditLog,
    CanonicalOrganism,
    District,
    Facility,
    FacilityCodeMapping,
    MethodologyVersion,
    RegionalBlock,
)
from amrss.models.enums import (
    FacilityStatus,
    MappingStatus,
    MethodologyComponent,
    UploadSchedule,
)
from amrss.security.permissions import Permission
from amrss.security.scope import facility_in_scope, resolve_block_id, scope_facility_ids

router = APIRouter(prefix="/admin", tags=["admin"])


# ---- Regional blocks -------------------------------------------------------


class BlockResponse(BaseModel):
    id: uuid.UUID
    code: str
    name: str
    governing_body: str
    status: str
    activated_on: date | None
    whonet_config_standard: str | None
    district_count: int
    facility_count: int
    #: Which published administrative boundary this block is drawn as, if any.
    boundary_code: str | None


class BlockCreate(BaseModel):
    code: str = Field(max_length=16)
    name: str = Field(max_length=128)
    governing_body: str = Field(max_length=256)
    whonet_config_standard: str | None = Field(default=None, max_length=64)
    boundary_code: str | None = Field(default=None, max_length=16)
    #: Districts to create alongside the block. A block with no districts cannot
    #: enrol anybody, and creating them in one call keeps onboarding a single
    #: administrative act rather than a checklist someone half-finishes.
    districts: list[str] = Field(default_factory=list)


class DistrictResponse(BaseModel):
    id: uuid.UUID
    name: str
    regional_block_id: uuid.UUID
    facility_count: int
    boundary_code: str | None


class BoundaryLink(BaseModel):
    """Which published shape a block or district is drawn as.

    Separate from every other edit because it is a different kind of statement.
    Renaming a district describes the programme; linking it to a boundary
    asserts that this district *is* that polygon — and a wrong link is close to
    undetectable, because the map still looks like a map. It gets its own
    endpoint, its own audit entry, and null to unlink.
    """

    boundary_code: str | None = Field(default=None, max_length=64)


def _block_response(db: DbSession, block: RegionalBlock) -> BlockResponse:
    districts = db.scalars(select(District.id).where(District.regional_block_id == block.id)).all()
    facilities = (
        db.scalar(select(func.count(Facility.id)).where(Facility.district_id.in_(districts))) or 0
        if districts
        else 0
    )
    return BlockResponse(
        id=block.id,
        code=block.code,
        name=block.name,
        governing_body=block.governing_body,
        status=block.status,
        activated_on=block.activated_at,
        whonet_config_standard=block.whonet_config_standard,
        district_count=len(districts),
        facility_count=facilities,
        boundary_code=block.boundary_code,
    )


@router.get(
    "/blocks",
    response_model=list[BlockResponse],
    dependencies=[Depends(requires(Permission.MANAGE_BLOCK))],
)
def list_blocks(db: DbSession, principal: CurrentPrincipal) -> list[BlockResponse]:
    """Every block, or the one the caller administers.

    A regional administrator listing all blocks would be listing the regions it
    has no authority over — and the console builds its block selector from this,
    so what is listed is what can be acted on.
    """
    query = select(RegionalBlock).order_by(RegionalBlock.name)
    scope = resolve_block_id(db, principal)
    if scope is not None:
        query = query.where(RegionalBlock.id == scope)
    return [_block_response(db, block) for block in db.scalars(query)]


class RegionOversight(BaseModel):
    """One region as national authority needs to see it.

    Not the block's own dashboard in miniature. A national programme office is
    not asking which organism is resistant in a given region — that question
    belongs to the people running it, who have the context. It is asking which
    regions are *functioning*: who is reporting, who has gone quiet, whose
    laboratories are failing their quality checks, and which region has
    facilities enrolled that have never submitted anything.
    """

    id: uuid.UUID
    code: str
    name: str
    governing_body: str
    status: str
    activated_on: date | None
    district_count: int
    districts_reporting: int
    facility_count: int
    active_facilities: int
    reporting_this_week: int
    overdue_facilities: int
    quality_noncompliant: int
    isolates_this_month: int
    last_submission_at: datetime | None
    account_count: int


class NationalOverview(BaseModel):
    regions: list[RegionOversight]
    #: Accounts that belong to no region. The national programme office itself,
    #: and — if any appear here unexpectedly — accounts whose scope was never
    #: set, which is worth seeing rather than discovering through a support call.
    unscoped_accounts: int


@router.get("/national", response_model=NationalOverview)
def national_overview(db: DbSession, principal: NationalPrincipal) -> NationalOverview:
    """Every region at once (SDD 9.3).

    The one screen that cannot be assembled from a regional view, because a
    regional view is bounded by construction. ``national_only`` rather than a
    permission: a regional administrator holds ``block:manage`` for its own
    block, so a permission gate here would hand it the whole country.
    """
    regions: list[RegionOversight] = []

    for block in db.scalars(select(RegionalBlock).order_by(RegionalBlock.name)):
        summary = coverage.summarise_coverage(db, regional_block_id=block.id)
        district_ids = list(
            db.scalars(select(District.id).where(District.regional_block_id == block.id)).all()
        )
        last_submission = (
            db.scalar(
                select(func.max(Facility.last_accepted_upload_at)).where(
                    Facility.district_id.in_(district_ids)
                )
            )
            if district_ids
            else None
        )
        # Accounts belonging to the region: its own staff, its districts'
        # administrators and its facilities' accounts. Counted through the
        # geography rather than from regional_block_id alone, which only the
        # block-scoped roles carry.
        facility_ids = (
            list(
                db.scalars(select(Facility.id).where(Facility.district_id.in_(district_ids))).all()
            )
            if district_ids
            else []
        )
        account_count = (
            db.scalar(
                select(func.count(AppUser.id)).where(
                    or_(
                        AppUser.regional_block_id == block.id,
                        AppUser.district_id.in_(district_ids) if district_ids else false(),
                        AppUser.facility_id.in_(facility_ids) if facility_ids else false(),
                    )
                )
            )
            or 0
        )

        regions.append(
            RegionOversight(
                id=block.id,
                code=block.code,
                name=block.name,
                governing_body=block.governing_body,
                status=block.status,
                activated_on=block.activated_at,
                district_count=summary.districts_total,
                districts_reporting=summary.districts_covered,
                facility_count=summary.enrolled_facilities,
                active_facilities=summary.active_facilities,
                reporting_this_week=summary.reporting_this_week,
                overdue_facilities=summary.overdue_facilities,
                quality_noncompliant=summary.facilities_quality_noncompliant,
                isolates_this_month=summary.isolates_this_month,
                last_submission_at=last_submission,
                account_count=account_count,
            )
        )

    unscoped = (
        db.scalar(
            select(func.count(AppUser.id)).where(
                AppUser.regional_block_id.is_(None),
                AppUser.district_id.is_(None),
                AppUser.facility_id.is_(None),
            )
        )
        or 0
    )
    return NationalOverview(regions=regions, unscoped_accounts=unscoped)


@router.post(
    "/blocks",
    response_model=BlockResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(requires(Permission.CREATE_BLOCK))],
)
def create_block(
    request: Request, db: DbSession, principal: CurrentPrincipal, payload: BlockCreate
) -> BlockResponse:
    """Create a surveillance block. Configuration, never a code change (ADR-0002).

    National authority only. A regional administrator runs the block it belongs
    to; deciding that another region exists is a different act, and a role able
    to perform it could give itself a second region — with itself already
    installed as its administrator.
    """
    if db.scalar(select(RegionalBlock).where(RegionalBlock.code == payload.code)):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"A regional block with code {payload.code!r} already exists.",
        )

    block = RegionalBlock(
        code=payload.code,
        name=payload.name,
        governing_body=payload.governing_body,
        whonet_config_standard=payload.whonet_config_standard,
        boundary_code=payload.boundary_code,
        status="active",
        activated_at=date.today(),
    )
    db.add(block)
    db.flush()

    for name in payload.districts:
        if name.strip():
            db.add(District(regional_block_id=block.id, name=name.strip()))

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.BLOCK_CREATED,
        entity="regional_block",
        entity_id=block.id,
        principal=principal,
        after={
            "code": block.code,
            "name": block.name,
            "governing_body": block.governing_body,
            "districts": payload.districts,
        },
        source_ip=ip,
        user_agent=agent,
    )
    db.commit()
    db.refresh(block)
    return _block_response(db, block)


@router.get(
    "/districts",
    response_model=list[DistrictResponse],
    dependencies=[Depends(requires_any(Permission.MANAGE_BLOCK, Permission.ENROLL_FACILITY))],
)
def list_districts(
    db: DbSession,
    principal: CurrentPrincipal,
    regional_block_id: uuid.UUID | None = None,
) -> list[DistrictResponse]:
    """The districts the caller may act in.

    Two authorities read this and neither holds the other's permission: a
    regional administrator because it runs the block, a district administrator
    because it enrolls laboratories into one district. Gated on either, and
    then narrowed — the district administrator is cut to its own district here,
    not merely to its region, because the list is what the console builds an
    enrollment selector from and a selector is a statement about what may be
    chosen.
    """
    query = select(District).order_by(District.name)
    if principal.home_district_id is not None:
        query = query.where(District.id == principal.home_district_id)
    scope = resolve_block_id(db, principal)
    if scope is not None:
        query = query.where(District.regional_block_id == scope)
    if regional_block_id is not None:
        assert_block_in_scope(db, principal, regional_block_id)
        query = query.where(District.regional_block_id == regional_block_id)

    return [
        DistrictResponse(
            id=district.id,
            name=district.name,
            regional_block_id=district.regional_block_id,
            facility_count=db.scalar(
                select(func.count(Facility.id)).where(Facility.district_id == district.id)
            )
            or 0,
            boundary_code=district.boundary_code,
        )
        for district in db.scalars(query)
    ]


@router.post(
    "/districts",
    response_model=DistrictResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(requires(Permission.MANAGE_BLOCK))],
)
def create_district(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    regional_block_id: Annotated[uuid.UUID, Query()],
    name: Annotated[str, Query(max_length=128)],
    boundary_code: Annotated[str | None, Query(max_length=64)] = None,
) -> DistrictResponse:
    assert_block_in_scope(db, principal, regional_block_id)
    if db.get(RegionalBlock, regional_block_id) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown regional block")

    district = District(
        regional_block_id=regional_block_id, name=name.strip(), boundary_code=boundary_code
    )
    db.add(district)
    db.flush()

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.BLOCK_UPDATED,
        entity="district",
        entity_id=district.id,
        principal=principal,
        after={
            "name": district.name,
            "regional_block_id": str(regional_block_id),
            "boundary_code": district.boundary_code,
        },
        source_ip=ip,
        user_agent=agent,
    )
    db.commit()
    return DistrictResponse(
        id=district.id,
        name=district.name,
        regional_block_id=district.regional_block_id,
        facility_count=0,
        boundary_code=district.boundary_code,
    )


@router.patch(
    "/blocks/{block_id}/boundary",
    response_model=BlockResponse,
    dependencies=[Depends(requires(Permission.MANAGE_BLOCK))],
)
def set_block_boundary(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    block_id: uuid.UUID,
    payload: BoundaryLink,
) -> BlockResponse:
    """Draw this block as a published administrative region, or stop doing so."""
    assert_block_in_scope(db, principal, block_id)
    block = db.get(RegionalBlock, block_id)
    if block is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown regional block")

    before = block.boundary_code
    block.boundary_code = payload.boundary_code
    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.BLOCK_UPDATED,
        entity="regional_block",
        entity_id=block.id,
        principal=principal,
        before={"boundary_code": before},
        after={"boundary_code": block.boundary_code},
        source_ip=ip,
        user_agent=agent,
        note="Map boundary link changed",
    )
    db.commit()
    db.refresh(block)
    return _block_response(db, block)


@router.patch(
    "/districts/{district_id}/boundary",
    response_model=DistrictResponse,
    dependencies=[Depends(requires(Permission.MANAGE_BLOCK))],
)
def set_district_boundary(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    district_id: uuid.UUID,
    payload: BoundaryLink,
) -> DistrictResponse:
    """Draw this district as a published administrative district, or stop.

    Gated on block management rather than facility enrollment, so a district
    administrator cannot redraw its own district. Where a district sits is a
    statement about the region's shape, and the region's administrator owns it.
    """
    district = db.get(District, district_id)
    if district is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown district")
    assert_block_in_scope(db, principal, district.regional_block_id)

    before = district.boundary_code
    district.boundary_code = payload.boundary_code
    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.BLOCK_UPDATED,
        entity="district",
        entity_id=district.id,
        principal=principal,
        before={"boundary_code": before},
        after={"boundary_code": district.boundary_code},
        source_ip=ip,
        user_agent=agent,
        note="Map boundary link changed",
    )
    db.commit()
    db.refresh(district)
    return DistrictResponse(
        id=district.id,
        name=district.name,
        regional_block_id=district.regional_block_id,
        facility_count=db.scalar(
            select(func.count(Facility.id)).where(Facility.district_id == district.id)
        )
        or 0,
        boundary_code=district.boundary_code,
    )


# ---- Facility enrollment ---------------------------------------------------


class FacilityResponse(BaseModel):
    id: uuid.UUID
    code: str
    name: str
    district_id: uuid.UUID
    district_name: str
    regional_block_id: uuid.UUID
    status: FacilityStatus
    whonet_config_version: str | None
    upload_schedule: UploadSchedule
    upload_interval_days: int | None
    mou_signed_on: date | None
    mou_reference: str | None
    enrollment_notes: str | None
    last_accepted_upload_at: datetime | None
    qc_status: str
    eqa_status: str
    #: Which lifecycle moves this facility can make right now, so an
    #: administrator is offered the legal options rather than discovering the
    #: rules by being refused.
    available_transitions: list[FacilityStatus]
    #: Enrollment fields still outstanding before activation is possible.
    blocking_activation: list[str]
    #: Whether this facility may hold its own breakpoint table rather than
    #: reading the national one, and on what stated grounds.
    breakpoint_override_granted: bool
    breakpoint_override_note: str | None
    breakpoint_override_granted_at: datetime | None
    #: Where the laboratory is, in decimal degrees. Both null together: a
    #: facility either has a position or it does not.
    latitude: float | None
    longitude: float | None


class Coordinates(BaseModel):
    """A position, validated as a pair.

    Declared once and reused by create and update so the pairing rule cannot
    hold on one path and not the other — which is how a facility ends up at
    latitude 6.8, longitude nothing, drawn on the prime meridian in the Gulf of
    Guinea with nobody able to say why.
    """

    latitude: float | None = Field(default=None, ge=-90, le=90)
    longitude: float | None = Field(default=None, ge=-180, le=180)

    @model_validator(mode="after")
    def _both_or_neither(self) -> "Coordinates":
        if (self.latitude is None) != (self.longitude is None):
            raise ValueError("Give both a latitude and a longitude, or neither.")
        return self


class FacilityCreate(Coordinates):
    code: str = Field(max_length=32)
    name: str = Field(max_length=256)
    district_id: uuid.UUID
    whonet_config_version: str | None = Field(default=None, max_length=64)
    upload_schedule: UploadSchedule = UploadSchedule.WEEKLY
    upload_interval_days: int | None = Field(default=None, ge=1, le=365)
    mou_signed_on: date | None = None
    mou_reference: str | None = Field(default=None, max_length=128)
    enrollment_notes: str | None = None


class FacilityUpdate(Coordinates):
    """Enrollment detail only. Status moves through /transition, which enforces
    the lifecycle; allowing it here would make the graph bypassable."""

    name: str | None = Field(default=None, max_length=256)
    whonet_config_version: str | None = Field(default=None, max_length=64)
    upload_schedule: UploadSchedule | None = None
    upload_interval_days: int | None = Field(default=None, ge=1, le=365)
    mou_signed_on: date | None = None
    mou_reference: str | None = Field(default=None, max_length=128)
    enrollment_notes: str | None = None


class TransitionRequest(BaseModel):
    target: FacilityStatus
    #: Required. A status change without a stated reason is unauditable, and
    #: suspension in particular is a decision someone has to own.
    reason: str = Field(min_length=3, max_length=512)


def _facility_response(facility: Facility) -> FacilityResponse:
    return FacilityResponse(
        id=facility.id,
        code=facility.code,
        name=facility.name,
        district_id=facility.district_id,
        district_name=facility.district.name,
        regional_block_id=facility.district.regional_block_id,
        status=facility.status,
        whonet_config_version=facility.whonet_config_version,
        upload_schedule=facility.upload_schedule,
        upload_interval_days=facility.upload_interval_days,
        mou_signed_on=facility.mou_signed_on,
        mou_reference=facility.mou_reference,
        enrollment_notes=facility.enrollment_notes,
        last_accepted_upload_at=facility.last_accepted_upload_at,
        qc_status=facility.qc_status.value,
        eqa_status=facility.eqa_status.value,
        breakpoint_override_granted=facility.breakpoint_override_granted,
        breakpoint_override_note=facility.breakpoint_override_note,
        breakpoint_override_granted_at=facility.breakpoint_override_granted_at,
        latitude=facility.latitude,
        longitude=facility.longitude,
        available_transitions=sorted(
            enrollment.ALLOWED_TRANSITIONS[facility.status], key=lambda s: s.value
        ),
        blocking_activation=enrollment.missing_for_activation(facility),
    )


@router.get(
    "/facilities",
    response_model=list[FacilityResponse],
    dependencies=[Depends(requires(Permission.ENROLL_FACILITY))],
)
def list_facilities(
    db: DbSession,
    principal: CurrentPrincipal,
    regional_block_id: uuid.UUID | None = None,
    facility_status: FacilityStatus | None = None,
) -> list[FacilityResponse]:
    query = select(Facility).join(District).order_by(District.name, Facility.name)
    # One list, one IN clause. A district administrator holds ENROLL_FACILITY
    # exactly as a regional one does, so a block filter alone would show it the
    # whole region's roster — the thing its boundary exists to prevent.
    permitted = scope_facility_ids(db, principal)
    if permitted is not None:
        query = query.where(Facility.id.in_(permitted))
    if regional_block_id is not None:
        assert_block_in_scope(db, principal, regional_block_id)
        query = query.where(District.regional_block_id == regional_block_id)
    if facility_status is not None:
        query = query.where(Facility.status == facility_status)
    return [_facility_response(f) for f in db.scalars(query)]


@router.post(
    "/facilities",
    response_model=FacilityResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(requires(Permission.ENROLL_FACILITY))],
)
def enroll_facility(
    request: Request, db: DbSession, principal: CurrentPrincipal, payload: FacilityCreate
) -> FacilityResponse:
    """Enrol a facility. It starts PENDING and contributes nothing until activated."""
    if db.get(District, payload.district_id) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown district")
    assert_district_in_scope(db, principal, payload.district_id)
    if db.scalar(select(Facility).where(Facility.code == payload.code)):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"A facility with code {payload.code!r} already exists.",
        )

    facility = Facility(status=FacilityStatus.PENDING, **payload.model_dump())
    db.add(facility)
    db.flush()

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.FACILITY_ENROLLED,
        entity="facility",
        entity_id=facility.id,
        principal=principal,
        after={"code": facility.code, "name": facility.name, "status": facility.status.value},
        source_ip=ip,
        user_agent=agent,
    )
    db.commit()
    db.refresh(facility)
    return _facility_response(facility)


@router.patch(
    "/facilities/{facility_id}",
    response_model=FacilityResponse,
    dependencies=[Depends(requires(Permission.ENROLL_FACILITY))],
)
def update_facility(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    facility_id: uuid.UUID,
    payload: FacilityUpdate,
) -> FacilityResponse:
    facility = db.get(Facility, facility_id)
    if facility is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown facility")
    assert_facility_in_scope(db, principal, facility_id)

    changes = payload.model_dump(exclude_unset=True)
    before = {key: _jsonable(getattr(facility, key)) for key in changes}
    for key, value in changes.items():
        setattr(facility, key, value)

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.FACILITY_STATUS_CHANGED,
        entity="facility",
        entity_id=facility.id,
        principal=principal,
        before=before,
        after={key: _jsonable(value) for key, value in changes.items()},
        source_ip=ip,
        user_agent=agent,
        note="Enrollment detail updated",
    )
    db.commit()
    db.refresh(facility)
    return _facility_response(facility)


@router.post(
    "/facilities/{facility_id}/transition",
    response_model=FacilityResponse,
    dependencies=[Depends(requires(Permission.ENROLL_FACILITY))],
)
def transition_facility(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    facility_id: uuid.UUID,
    payload: TransitionRequest,
) -> FacilityResponse:
    """Move a facility through the enrollment lifecycle (SDD 9.2).

    Refusals are 409 rather than 422: the request is well-formed, the facility is
    simply not in a state that permits it. Distinguishing the two lets a client
    show "you cannot suspend a pending facility" instead of "invalid input".
    """
    facility = db.get(Facility, facility_id)
    if facility is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown facility")
    assert_facility_in_scope(db, principal, facility_id)

    try:
        previous = enrollment.apply_transition(facility, payload.target)
    except enrollment.ActivationBlockedError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"message": str(exc), "missing": exc.missing},
        ) from exc
    except enrollment.TransitionNotAllowedError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.FACILITY_STATUS_CHANGED,
        entity="facility",
        entity_id=facility.id,
        principal=principal,
        before={"status": previous.value},
        after={"status": facility.status.value},
        source_ip=ip,
        user_agent=agent,
        note=payload.reason,
    )
    db.commit()
    db.refresh(facility)
    return _facility_response(facility)


# ---- Destructive data management -------------------------------------------
#
# The only endpoints in the platform that genuinely delete. Gated on PURGE_DATA,
# held solely by the overall regional authority, and each one requires the caller
# to type a confirmation so a reset is never a single misplaced click. The
# deletion logic lives in amrss.admin.purge; the audit record it writes outlives
# the data it removed.


class BreakpointOverrideRequest(BaseModel):
    """Permit — or withdraw — one facility's departure from the national table."""

    granted: bool
    #: Why. Required when granting: an exception nobody wrote a reason for is
    #: one nobody can review a year later, and this is the exception that lets a
    #: laboratory report a different S/I/R than the rest of the programme.
    reason: str = Field(default="", max_length=512)


@router.post(
    "/facilities/{facility_id}/breakpoint-override",
    response_model=FacilityResponse,
    dependencies=[Depends(requires(Permission.GRANT_BREAKPOINT_OVERRIDE))],
)
def set_breakpoint_override(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    facility_id: uuid.UUID,
    payload: BreakpointOverrideRequest,
) -> FacilityResponse:
    """Grant or revoke a facility's licence to keep its own breakpoints.

    National authority only, and that is the whole design: breakpoints are set
    once for the programme so that an S at one laboratory means what an S means
    at every other. A laboratory running a method the national table does not
    cover needs a documented exception rather than a quiet local edit, and this
    endpoint is where that document is written.

    Revoking does not delete anything the facility has already entered. It stops
    it being edited further, and the facility falls back to the national table
    at its next sync — which is recoverable, where discarding a laboratory's
    work on a suspicion would not be.
    """
    facility = db.get(Facility, facility_id)
    if facility is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown facility")
    assert_facility_in_scope(db, principal, facility_id)

    reason = payload.reason.strip()
    if payload.granted and not reason:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                "State why this facility may depart from the national breakpoint "
                "table. The reason is what makes the exception reviewable."
            ),
        )

    before = {
        "breakpoint_override_granted": facility.breakpoint_override_granted,
        "breakpoint_override_note": facility.breakpoint_override_note,
    }
    facility.breakpoint_override_granted = payload.granted
    facility.breakpoint_override_note = reason or None
    facility.breakpoint_override_granted_at = datetime.now(UTC) if payload.granted else None

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.PERMISSION_CHANGED,
        entity="facility",
        entity_id=facility.id,
        principal=principal,
        before=before,
        after={
            "breakpoint_override_granted": facility.breakpoint_override_granted,
            "breakpoint_override_note": facility.breakpoint_override_note,
        },
        source_ip=ip,
        user_agent=agent,
        note=(
            f"{facility.code}: local breakpoint override "
            f"{'granted' if payload.granted else 'revoked'}" + (f" — {reason}" if reason else "")
        ),
    )
    db.commit()
    db.refresh(facility)
    return _facility_response(facility)


class PurgeResult(BaseModel):
    #: Rows removed, per table, zero entries omitted.
    deleted: dict[str, int]
    total: int
    message: str


class FacilityDeletion(BaseModel):
    #: Must equal the facility's own code. A free-text confirmation that names
    #: the target is the cheapest guard against deleting the wrong laboratory.
    confirm: str = Field(min_length=1, max_length=32)


class DataReset(BaseModel):
    #: ``surveillance`` clears uploads and everything computed from them but
    #: keeps the facility roster; ``everything`` also removes the facilities and
    #: districts so the block starts from nothing.
    scope: Literal["surveillance", "everything"] = "surveillance"
    #: Must equal ``RESET``. Distinct from a facility code because this clears
    #: every facility at once, so the confirmation is a word, not a name.
    confirm: str = Field(min_length=1, max_length=32)


@router.post(
    "/facilities/{facility_id}/delete",
    response_model=PurgeResult,
    dependencies=[Depends(requires(Permission.PURGE_DATA))],
)
def delete_facility(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    facility_id: uuid.UUID,
    payload: FacilityDeletion,
) -> PurgeResult:
    """Delete a facility and every record it ever submitted (irreversible).

    Suspending or retiring a facility keeps its data; this removes it. Use it for
    a laboratory enrolled in error, or when clearing a pilot. The facility's
    accounts are detached and deactivated rather than deleted, so the audit trail
    stays attributable.
    """
    facility = db.get(Facility, facility_id)
    if facility is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown facility")
    assert_facility_in_scope(db, principal, facility_id)

    if payload.confirm.strip() != facility.code:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Type the facility code {facility.code!r} to confirm deletion.",
        )

    before = {"code": facility.code, "name": facility.name, "status": facility.status.value}
    counts = purge.summarise(purge.delete_facility(db, facility))
    total = purge.total_rows(counts)

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.FACILITY_DELETED,
        entity="facility",
        entity_id=facility_id,
        principal=principal,
        before=before,
        after={"deleted_rows": counts, "total": total},
        source_ip=ip,
        user_agent=agent,
        note=f"Facility {before['code']} deleted with all its data",
    )
    db.commit()
    return PurgeResult(
        deleted=counts,
        total=total,
        message=f"{before['name']} and {total} record(s) removed.",
    )


@router.post(
    "/data/reset",
    response_model=PurgeResult,
    dependencies=[Depends(requires(Permission.PURGE_DATA))],
)
def reset_data(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    payload: DataReset,
) -> PurgeResult:
    """Clear surveillance data so the block can begin a new cycle (irreversible).

    Keeps the canonical dictionary, methodology versions, regional blocks and
    user accounts — the configuration the next cycle is built on. With
    ``scope=everything`` it also removes the facilities and districts.
    """
    if payload.confirm.strip().upper() != "RESET":
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Type RESET to confirm clearing the surveillance data.",
        )

    include_facilities = payload.scope == "everything"
    counts = purge.summarise(purge.reset_surveillance(db, include_facilities=include_facilities))
    total = purge.total_rows(counts)

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.DATA_RESET,
        entity="surveillance",
        entity_id=None,
        principal=principal,
        before={"scope": payload.scope},
        after={"deleted_rows": counts, "total": total},
        source_ip=ip,
        user_agent=agent,
        note=f"Surveillance data reset (scope={payload.scope})",
    )
    db.commit()
    kept = "facilities kept" if not include_facilities else "facilities and districts removed"
    return PurgeResult(
        deleted=counts,
        total=total,
        message=f"Surveillance data cleared ({kept}); {total} record(s) removed.",
    )


class RegionDeletion(BaseModel):
    #: Must equal the block code (or the district name), so a delete names its
    #: target. Different from the reset word because this removes one thing.
    confirm: str = Field(min_length=1, max_length=128)


@router.post(
    "/districts/{district_id}/delete",
    response_model=PurgeResult,
    dependencies=[Depends(requires(Permission.PURGE_DATA))],
)
def delete_district(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    district_id: uuid.UUID,
    payload: RegionDeletion,
) -> PurgeResult:
    """Delete a district. Refused while it still holds facilities — those, and
    their data, are removed one at a time as a deliberate separate act."""
    district = db.get(District, district_id)
    if district is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown district")
    assert_district_in_scope(db, principal, district_id)

    facilities = db.scalar(
        select(func.count(Facility.id)).where(Facility.district_id == district_id)
    )
    if facilities:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"{district.name} still has {facilities} facility(ies). Delete or move them "
                "before deleting the district."
            ),
        )
    if payload.confirm.strip().lower() != district.name.strip().lower():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Type the district name {district.name!r} to confirm deletion.",
        )

    counts = purge.summarise(purge.delete_district(db, district))
    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.DISTRICT_DELETED,
        entity="district",
        entity_id=district_id,
        principal=principal,
        before={"name": district.name, "regional_block_id": str(district.regional_block_id)},
        after={"deleted_rows": counts},
        source_ip=ip,
        user_agent=agent,
        note=f"District {district.name} deleted",
    )
    db.commit()
    return PurgeResult(
        deleted=counts, total=purge.total_rows(counts), message=f"District {district.name} deleted."
    )


@router.post(
    "/blocks/{block_id}/delete",
    response_model=PurgeResult,
    dependencies=[Depends(requires(Permission.PURGE_DATA))],
)
def delete_block(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    block_id: uuid.UUID,
    payload: RegionDeletion,
) -> PurgeResult:
    """Delete a regional block. Refused while it still holds districts."""
    block = db.get(RegionalBlock, block_id)
    if block is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown regional block")

    districts = db.scalar(
        select(func.count(District.id)).where(District.regional_block_id == block_id)
    )
    if districts:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"{block.name} still has {districts} district(s). Delete them before deleting "
                "the block."
            ),
        )
    if payload.confirm.strip().lower() != block.code.strip().lower():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Type the block code {block.code!r} to confirm deletion.",
        )

    counts = purge.summarise(purge.delete_region(db, block))
    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.BLOCK_DELETED,
        entity="regional_block",
        entity_id=block_id,
        principal=principal,
        before={"code": block.code, "name": block.name},
        after={"deleted_rows": counts},
        source_ip=ip,
        user_agent=agent,
        note=f"Regional block {block.code} deleted",
    )
    db.commit()
    return PurgeResult(
        deleted=counts,
        total=purge.total_rows(counts),
        message=f"Regional block {block.name} deleted.",
    )


# ---- Dictionary mapping queue ----------------------------------------------


class MappingResponse(BaseModel):
    id: uuid.UUID
    facility_id: uuid.UUID
    facility_name: str
    entity_type: str
    local_code: str
    local_label: str | None
    canonical_code: str | None
    status: MappingStatus
    observed_record_count: int
    review_note: str | None


class MappingReview(BaseModel):
    status: MappingStatus
    canonical_code: str | None = Field(default=None, max_length=32)
    review_note: str | None = Field(default=None, max_length=512)


@router.get(
    "/mappings",
    response_model=list[MappingResponse],
    dependencies=[Depends(requires(Permission.REVIEW_MAPPING))],
)
def list_mappings(
    db: DbSession,
    principal: CurrentPrincipal,
    mapping_status: MappingStatus | None = MappingStatus.PROPOSED,
    facility_id: uuid.UUID | None = None,
) -> list[MappingResponse]:
    """The stewardship queue, busiest first.

    Ordered by how many records carry the unmapped code rather than
    alphabetically: a code appearing on four hundred isolates is holding four
    hundred isolates out of the antibiogram, and one appearing twice is not.
    """
    query = (
        select(FacilityCodeMapping, Facility.name)
        .join(Facility, FacilityCodeMapping.facility_id == Facility.id)
        .order_by(FacilityCodeMapping.observed_record_count.desc())
    )
    permitted = scope_facility_ids(db, principal)
    if permitted is not None:
        query = query.where(FacilityCodeMapping.facility_id.in_(permitted))
    if mapping_status is not None:
        query = query.where(FacilityCodeMapping.status == mapping_status)
    if facility_id is not None:
        assert_facility_in_scope(db, principal, facility_id)
        query = query.where(FacilityCodeMapping.facility_id == facility_id)

    return [
        MappingResponse(
            id=mapping.id,
            facility_id=mapping.facility_id,
            facility_name=facility_name,
            entity_type=mapping.entity_type.value,
            local_code=mapping.local_code,
            local_label=mapping.local_label,
            canonical_code=mapping.canonical_code,
            status=mapping.status,
            observed_record_count=mapping.observed_record_count,
            review_note=mapping.review_note,
        )
        for mapping, facility_name in db.execute(query)
    ]


@router.post(
    "/mappings/{mapping_id}/review",
    response_model=MappingResponse,
    dependencies=[Depends(requires(Permission.REVIEW_MAPPING))],
)
def review_mapping(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    mapping_id: uuid.UUID,
    payload: MappingReview,
) -> MappingResponse:
    """Approve, reject or park a proposed code mapping (SDD 3.4).

    An approved mapping needs a canonical code. Approving without one would let
    a facility's local code enter aggregates mapped to nothing, which is exactly
    the silent-miscombination failure the dictionary layer exists to prevent.
    """
    mapping = db.get(FacilityCodeMapping, mapping_id)
    if mapping is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown mapping")
    # A mapping belongs to the facility that proposed it, so reviewing one is an
    # act on that facility. 404 so the queue of a district beside yours cannot
    # be enumerated by identifier.
    if not facility_in_scope(db, principal, mapping.facility_id):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown mapping")

    target_code = payload.canonical_code or mapping.canonical_code
    if payload.status is MappingStatus.APPROVED and not target_code:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="An approved mapping must name the canonical code it maps to.",
        )

    before = {"status": mapping.status.value, "canonical_code": mapping.canonical_code}
    mapping.status = payload.status
    if payload.canonical_code is not None:
        mapping.canonical_code = payload.canonical_code
    if payload.review_note is not None:
        mapping.review_note = payload.review_note
    mapping.reviewed_by_id = principal.user_id

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.MAPPING_REVIEWED,
        entity="facility_code_mapping",
        entity_id=mapping.id,
        principal=principal,
        before=before,
        after={"status": mapping.status.value, "canonical_code": mapping.canonical_code},
        source_ip=ip,
        user_agent=agent,
        note=payload.review_note,
    )
    db.commit()
    db.refresh(mapping)

    facility = db.get(Facility, mapping.facility_id)
    return MappingResponse(
        id=mapping.id,
        facility_id=mapping.facility_id,
        facility_name=facility.name if facility else "",
        entity_type=mapping.entity_type.value,
        local_code=mapping.local_code,
        local_label=mapping.local_label,
        canonical_code=mapping.canonical_code,
        status=mapping.status,
        observed_record_count=mapping.observed_record_count,
        review_note=mapping.review_note,
    )


# ---- Methodology versions --------------------------------------------------


class MethodologyResponse(BaseModel):
    id: uuid.UUID
    component: MethodologyComponent
    version: str
    description: str
    effective_from: date
    is_provisional: bool
    regional_block_id: uuid.UUID | None
    #: Parameter keys only. The AST breakpoint component holds a whole CLSI
    #: table, and returning it inline would make the methodology list a
    #: multi-megabyte response nobody reads.
    parameter_keys: list[str]
    entry_count: int | None


@router.get(
    "/methodology",
    response_model=list[MethodologyResponse],
    dependencies=[Depends(requires(Permission.MANAGE_METHODOLOGY))],
)
def list_methodology(
    db: DbSession, regional_block_id: uuid.UUID | None = None
) -> list[MethodologyResponse]:
    query = select(MethodologyVersion).order_by(
        MethodologyVersion.component, MethodologyVersion.effective_from.desc()
    )
    if regional_block_id is not None:
        query = query.where(MethodologyVersion.regional_block_id == regional_block_id)

    versions = []
    for version in db.scalars(query):
        parameters: dict[str, Any] = version.parameters or {}
        breakpoints = parameters.get("breakpoints")
        versions.append(
            MethodologyResponse(
                id=version.id,
                component=version.component,
                version=version.version,
                description=version.description,
                effective_from=version.effective_from,
                is_provisional=version.is_provisional,
                regional_block_id=version.regional_block_id,
                parameter_keys=sorted(parameters),
                entry_count=len(breakpoints) if isinstance(breakpoints, list) else None,
            )
        )
    return versions


# ---- Audit trail -----------------------------------------------------------


class AuditEntry(BaseModel):
    id: uuid.UUID
    occurred_at: datetime
    actor_label: str
    actor_role: str | None
    action: str
    entity: str
    entity_id: str | None
    before_state: dict[str, Any] | None
    after_state: dict[str, Any] | None
    source_ip: str | None
    note: str | None


class AuditPage(BaseModel):
    entries: list[AuditEntry]
    total: int
    #: Every action name present in the trail, so a client can offer a filter
    #: built from what actually happened rather than the full enum.
    actions: list[str]


@router.get(
    "/audit",
    response_model=AuditPage,
    dependencies=[Depends(requires(Permission.READ_AUDIT))],
)
def read_audit(
    db: DbSession,
    action: str | None = None,
    entity: str | None = None,
    entity_id: str | None = None,
    since: datetime | None = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> AuditPage:
    """Read the append-only trail (SDD 10.2).

    Read-only by construction: there is no update or delete path to this table
    anywhere in application code, and none is added here.
    """
    query = select(AuditLog)
    if action:
        query = query.where(AuditLog.action == action)
    if entity:
        query = query.where(AuditLog.entity == entity)
    if entity_id:
        query = query.where(AuditLog.entity_id == entity_id)
    if since:
        query = query.where(AuditLog.occurred_at >= since)

    total = db.scalar(select(func.count()).select_from(query.subquery())) or 0
    rows = db.scalars(query.order_by(AuditLog.occurred_at.desc()).limit(limit).offset(offset)).all()
    actions = db.scalars(select(AuditLog.action).distinct().order_by(AuditLog.action)).all()

    return AuditPage(
        entries=[
            AuditEntry(
                id=row.id,
                occurred_at=row.occurred_at,
                actor_label=row.actor_label,
                actor_role=row.actor_role,
                action=row.action,
                entity=row.entity,
                entity_id=row.entity_id,
                before_state=row.before_state,
                after_state=row.after_state,
                source_ip=row.source_ip,
                note=row.note,
            )
            for row in rows
        ],
        total=total,
        actions=list(actions),
    )


# ---- Dictionary summary ----------------------------------------------------


class DictionarySummary(BaseModel):
    organisms: int
    organisms_of_special_importance: int
    organisms_without_clsi_groups: int
    antibiotics: int
    specimen_types: int
    pending_mappings: int


@router.get(
    "/dictionary/summary",
    response_model=DictionarySummary,
    dependencies=[Depends(requires(Permission.MANAGE_DICTIONARY))],
)
def dictionary_summary(db: DbSession) -> DictionarySummary:
    """Dictionary health at a glance.

    ``organisms_without_clsi_groups`` is the one worth watching: an organism with
    no CLSI group mapping can never have its measurements interpreted, so it
    silently contributes nothing to any antibiogram however many isolates it has.
    """
    from amrss.models import CanonicalAntibiotic, CanonicalSpecimenType

    organisms = list(db.scalars(select(CanonicalOrganism)))
    return DictionarySummary(
        organisms=len(organisms),
        organisms_of_special_importance=sum(
            1 for o in organisms if o.is_organism_of_special_importance
        ),
        organisms_without_clsi_groups=sum(1 for o in organisms if not o.clsi_organism_groups),
        antibiotics=db.scalar(select(func.count(CanonicalAntibiotic.id))) or 0,
        specimen_types=db.scalar(select(func.count(CanonicalSpecimenType.id))) or 0,
        pending_mappings=db.scalar(
            select(func.count(FacilityCodeMapping.id)).where(
                FacilityCodeMapping.status == MappingStatus.PROPOSED
            )
        )
        or 0,
    )


def _jsonable(value: Any) -> Any:
    """Audit states are JSONB; dates and enums must survive the round trip."""
    if isinstance(value, date | datetime):
        return value.isoformat()
    if hasattr(value, "value"):
        return value.value
    return value
