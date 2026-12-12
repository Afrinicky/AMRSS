"""Turning a request plus a principal into an analysis scope.

Every surveillance endpoint routes through here so the rules that decide *what a
caller may see* live in one reviewable place. Scattering them across handlers is
how one endpoint ends up honouring suppression while its export counterpart does
not — the exact failure SDD 7 warns about when it requires enforcement at the API
layer rather than in the UI.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import date

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from amrss.analytics.antibiogram import AggregationLevel
from amrss.analytics.query import SurveillanceFilter
from amrss.models import District, Facility, RegionalBlock
from amrss.models.enums import AgeBand, CareSetting, OrganismKingdom
from amrss.security.permissions import Permission
from amrss.security.scope import (
    Principal,
    district_in_scope,
    facility_in_scope,
    facility_readable,
    read_block_id,
    read_district_id,
    resolve_block_id,
)

#: No default period. A surveillance record is cumulative: it spans months and
#: years, and every figure defaults to the whole of it. A rolling default window
#: would quietly drop the earliest data out of the default view as time passed,
#: which is the opposite of what a longitudinal record is for. Callers that want
#: a period pass ``date_from``/``date_to`` explicitly.


def default_public_block_id(db: Session) -> uuid.UUID | None:
    """The regional block the public dashboard speaks for.

    A public deployment shows one region's aggregate. Where a single block is
    active — every deployment so far — that is the one; if several are active the
    earliest-activated is chosen, deterministically, rather than silently pooling
    regions that report separately. ``None`` (no block yet) yields an empty but
    valid picture rather than an error.
    """
    return db.scalar(
        select(RegionalBlock.id)
        .where(RegionalBlock.status == "active")
        .order_by(RegionalBlock.activated_at.asc().nulls_last(), RegionalBlock.code.asc())
    )


def _band_values(bands: list[AgeBand] | None) -> list[str] | None:
    """The bands as the query layer takes them.

    The endpoints declare the enum, so an unknown band is a 422 at the edge
    rather than a filter that silently matches nothing.
    """
    return [band.value for band in bands] if bands else None


def public_regional_scope(
    db: Session,
    *,
    care_setting: CareSetting | None = None,
    organism_kingdom: OrganismKingdom | None = None,
    organism_ids: list[uuid.UUID] | None = None,
    specimen_type_ids: list[uuid.UUID] | None = None,
    age_bands: list[AgeBand] | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> ResolvedScope:
    """The scope the unauthenticated public dashboard sees, and the only one.

    It is regional and nothing finer — there is no facility or district parameter
    to pass — so no arrangement of query strings can make a public request return
    a single facility's numbers. Suppression is always on, exactly as the
    signed-in regional view computes it; publishing a figure the authenticated
    aggregate would have withheld is precisely what this must never do.

    Both date bounds are optional and default to open, so the public view covers
    the whole accumulated record unless a period is asked for.
    """
    if date_from is not None and date_to is not None and date_from > date_to:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="date_from is after date_to.",
        )

    block_id = default_public_block_id(db)
    return ResolvedScope(
        filters=SurveillanceFilter(
            regional_block_id=block_id,
            district_ids=None,
            facility_ids=None,
            organism_ids=organism_ids,
            specimen_type_ids=specimen_type_ids,
            care_setting=care_setting,
            organism_kingdom=organism_kingdom,
            age_bands=_band_values(age_bands),
            date_from=date_from,
            date_to=date_to,
        ),
        level=AggregationLevel.REGIONAL,
        regional_block_id=block_id,
        apply_suppression=True,
    )


@dataclass(frozen=True)
class ResolvedScope:
    filters: SurveillanceFilter
    level: AggregationLevel
    regional_block_id: uuid.UUID | None
    apply_suppression: bool


def resolve(
    db: Session,
    principal: Principal,
    *,
    regional_block_id: uuid.UUID | None = None,
    district_id: uuid.UUID | None = None,
    facility_id: uuid.UUID | None = None,
    organism_ids: list[uuid.UUID] | None = None,
    specimen_type_ids: list[uuid.UUID] | None = None,
    care_setting: CareSetting | None = None,
    organism_kingdom: OrganismKingdom | None = None,
    age_bands: list[AgeBand] | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> ResolvedScope:
    if not (
        principal.has(Permission.VIEW_REGIONAL)
        or principal.has(Permission.VIEW_CROSS_FACILITY)
        or principal.has(Permission.VIEW_OWN_FACILITY)
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This role has no surveillance data access.",
        )

    # The *read* boundary, which is the account's view scope and not its role.
    # ``read_block_id`` returns None for a national view, so an account granted
    # one is not silently re-bounded by the block it happens to sit in.
    block_id = read_block_id(db, principal)

    # A national caller may narrow to one block — that is what clicking a
    # region on the map does. It can only ever narrow: a caller already bounded
    # to a block and asking for another gets the same 404 a district outside
    # their own would give, because confirming that a block exists is itself a
    # disclosure to somebody who cannot read it.
    if regional_block_id is not None:
        if block_id is not None and block_id != regional_block_id:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
        if db.get(RegionalBlock, regional_block_id) is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
        block_id = regional_block_id

    # A facility-wide view is pinned to its own facility whatever the request
    # asks for. Honouring the parameter would let it read a neighbouring
    # laboratory by editing a URL.
    #
    # ``read_facility_id`` rather than ``facility_id``: an account with a wider
    # view still *sits* at a facility, and pinning it there would undo the
    # widening — which is the whole reason a scientist can read their district.
    pinned_facility = principal.read_facility_id
    if pinned_facility is not None:
        if facility_id is not None and facility_id != pinned_facility:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You may only view your own facility's data.",
            )
        facility_id = pinned_facility
    elif facility_id is not None and not principal.has(Permission.VIEW_CROSS_FACILITY):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Requires permission: surveillance:view_cross_facility",
        )

    # A district-wide view is pinned to its district exactly as a facility-wide
    # one is pinned to its facility, and for the same reason: without this,
    # omitting ``district_id`` would widen the answer to the whole block, so the
    # default view would be the one thing the account must not see.
    #
    # Resolved from the view scope, so it now covers a laboratory scientist and
    # a clinician with a district view as well as a district administrator.
    view_district = read_district_id(db, principal)
    if view_district is not None:
        if district_id is not None and district_id != view_district:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Not found",
            )
        district_id = view_district
        if facility_id is not None and not facility_readable(db, principal, facility_id):
            # 404 rather than 403: confirming a facility exists in a district
            # beside yours is itself a disclosure.
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")

    if facility_id is not None:
        _assert_in_block(db, block_id, facility_id=facility_id)
        level = AggregationLevel.FACILITY
    elif district_id is not None:
        _assert_in_block(db, block_id, district_id=district_id)
        level = AggregationLevel.DISTRICT
    else:
        level = AggregationLevel.REGIONAL

    if date_from is not None and date_to is not None and date_from > date_to:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="date_from is after date_to.",
        )

    # Suppression is lifted only when every facility in scope belongs to the
    # caller. A regional administrator viewing one facility still gets it, since
    # breadth of access is what makes small-cell inference possible.
    own_facility_only = facility_id is not None and principal.sees_unsuppressed(facility_id)

    return ResolvedScope(
        filters=SurveillanceFilter(
            regional_block_id=block_id,
            district_ids=[district_id] if district_id else None,
            facility_ids=[facility_id] if facility_id else None,
            organism_ids=organism_ids,
            specimen_type_ids=specimen_type_ids,
            care_setting=care_setting,
            organism_kingdom=organism_kingdom,
            age_bands=_band_values(age_bands),
            date_from=date_from,
            date_to=date_to,
        ),
        level=level,
        regional_block_id=block_id,
        apply_suppression=not own_facility_only,
    )


def _assert_in_block(
    db: Session,
    block_id: uuid.UUID | None,
    *,
    facility_id: uuid.UUID | None = None,
    district_id: uuid.UUID | None = None,
) -> None:
    """Reject a facility or district outside the caller's block.

    Without this, a caller scoped to one block could read another block's data by
    supplying its identifier — the multi-region schema makes cross-block reads
    expressible, so they have to be explicitly refused.
    """
    if block_id is None:
        return

    target: uuid.UUID | None
    if facility_id is not None:
        owner = db.scalar(
            select(District.regional_block_id)
            .join(Facility, Facility.district_id == District.id)
            .where(Facility.id == facility_id)
        )
        target = facility_id
    else:
        owner = db.scalar(select(District.regional_block_id).where(District.id == district_id))
        target = district_id

    if owner is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
    if owner != block_id:
        # Deliberately 404, not 403: confirming that an identifier exists in
        # another block is itself a disclosure.
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Not found: {target}")


def assert_facility_in_scope(db: Session, principal: Principal, facility_id: uuid.UUID) -> None:
    """Refuse an act aimed at a facility outside the caller's scope.

    A permission says what kind of thing an administrator may do; it says
    nothing about where. ``ENROLL_FACILITY`` and ``REVIEW_BATCH`` are held by a
    regional administrator and by a district one alike, and without this every
    endpoint that loads a facility by the identifier in its path would act on
    any facility in the country for either of them.

    404 rather than 403, as everywhere in this layer: confirming that a facility
    exists in a region or a district beside yours is itself a disclosure.
    """
    if not facility_in_scope(db, principal, facility_id):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown facility")


def assert_district_in_scope(db: Session, principal: Principal, district_id: uuid.UUID) -> None:
    """The same rule one level up: a district the caller may act in.

    Two boundaries, checked in order — a district administrator's own district,
    then the block, which bounds everyone who is not national.
    """
    if not district_in_scope(db, principal, district_id):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown district")
    block_id = resolve_block_id(db, principal)
    if block_id is None:
        return
    owner = db.scalar(select(District.regional_block_id).where(District.id == district_id))
    if owner != block_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown district")


def assert_block_in_scope(db: Session, principal: Principal, regional_block_id: uuid.UUID) -> None:
    """Refuse an act aimed at somebody else's region.

    ``resolve_block_id`` returning ``None`` means national authority, which is
    unbounded. Anything else is a boundary, and reaching past it is refused with
    404 rather than 403: confirming that a block exists is itself a disclosure
    to an administrator who has no business in it.
    """
    scope = resolve_block_id(db, principal)
    if scope is not None and scope != regional_block_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Unknown regional block",
        )
