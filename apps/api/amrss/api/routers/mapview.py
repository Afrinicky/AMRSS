"""The surveillance map.

One endpoint, because the map is one picture. A client that had to fetch
regions, then districts, then facilities would draw three times and show the
country assembling itself on every load; and the three would be computed from
three separate loads of the same isolates.

What a caller gets back is bounded by the same ``resolve`` the antibiogram
uses, so the map can never show a place the figures behind it would refuse. The
*ceiling* — the widest level this caller may zoom out to — is returned
explicitly rather than inferred by the client from what happens to be in the
lists, because an empty district list means "no districts in scope", not "you
are national".
"""

import uuid
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel
from sqlalchemy import Row, func, select
from sqlalchemy.orm import Session

from amrss import platform_settings
from amrss.analytics import deduplication, mapping, query
from amrss.analytics import methodology as methodology_engine
from amrss.analytics.phenotype import OrganismInfo
from amrss.analytics.records import IsolateRecord
from amrss.api.deps import CurrentPrincipal, DbSession
from amrss.api.scope_resolution import resolve
from amrss.models import (
    CanonicalAntibiotic,
    CanonicalOrganism,
    District,
    Facility,
    RegionalBlock,
    UploadBatch,
)
from amrss.models.enums import BatchStatus, FacilityStatus, ViewScope
from amrss.security.scope import (
    Principal,
    read_block_id,
    read_district_id,
    visible_facility_ids,
)

router = APIRouter(prefix="/map", tags=["surveillance"])


class MapBands(BaseModel):
    amber_at: float
    red_at: float
    minimum_isolates: int


class MapAlert(BaseModel):
    code: str
    label: str
    count: int
    organisms: list[str]


class MapArea(BaseModel):
    """A region or a district, as one shape on the map."""

    id: uuid.UUID
    name: str
    #: Key into the bundled geometry. Null where an administrator has not yet
    #: linked this row to a boundary, in which case the client has a row with
    #: figures and nowhere to draw it — which is the honest state, and the
    #: admin screen is where it gets fixed.
    boundary_code: str | None
    #: Districts carry their region's key so the client can nest without a
    #: second lookup. Null on a region.
    region_boundary_code: str | None = None
    isolate_count: int
    interpretable: int
    resistant_percent: float | None
    tone: str
    facilities: int
    reporting_facilities: int
    alerts: list[MapAlert]
    is_syncing: bool


class MapOrganismShare(BaseModel):
    """One organism behind a laboratory's figure, for the card's bar chart."""

    name: str
    interpretable: int
    resistant_percent: float


class MapTrendPoint(BaseModel):
    """One month of a laboratory's non-susceptibility.

    Null where the month is too thin to report. The client draws a gap, which
    is what a month nobody can speak for looks like."""

    month: str
    interpretable: int
    resistant_percent: float | None


class MapPatterns(BaseModel):
    """What the card shows when somebody points at a pin."""

    susceptible: int
    intermediate: int
    resistant: int
    organisms: list[MapOrganismShare]
    trend: list[MapTrendPoint]


class MapFacility(BaseModel):
    id: uuid.UUID
    code: str
    name: str
    #: Where in enrollment this laboratory is. On the map from the moment it is
    #: enrolled — a laboratory that exists and is not yet sending is a fact a
    #: surveillance officer needs, and leaving it off made the map a drawing of
    #: who had finished their paperwork.
    status: FacilityStatus
    district_id: uuid.UUID
    district_boundary_code: str | None
    region_boundary_code: str | None
    #: Null where nobody has recorded where this laboratory is. The client
    #: places it at its district's centroid and says so; it does not drop it,
    #: because a laboratory missing from the map reads as a laboratory that
    #: does not exist.
    latitude: float | None
    longitude: float | None
    isolate_count: int
    interpretable: int
    resistant_percent: float | None
    tone: str
    alerts: list[MapAlert]
    is_syncing: bool
    last_upload_at: datetime | None
    #: The detail behind the dot. Sent with the map rather than fetched per
    #: hover: a request every time the pointer crosses a pin is a request per
    #: flick of the wrist, and the card would always arrive after the pointer
    #: had moved on.
    patterns: MapPatterns


class MapResponse(BaseModel):
    #: The widest level this caller may view. The client opens here and refuses
    #: to zoom out past it.
    ceiling: str
    #: Where this caller belongs, for the view they land on. A regional
    #: administrator opens on its own region rather than on a country it cannot
    #: read.
    home_region_boundary_code: str | None
    home_district_boundary_code: str | None
    #: The caller's own laboratory, so the client can mark it among its
    #: neighbours. Where the account *sits*, not how far it reads: a scientist
    #: reading their district still has one bench, and marking it is the point.
    home_facility_id: uuid.UUID | None
    bands: MapBands
    regions: list[MapArea]
    districts: list[MapArea]
    facilities: list[MapFacility]


@router.get("", response_model=MapResponse)
def get_map(db: DbSession, principal: CurrentPrincipal) -> MapResponse:
    scope = resolve(db, principal)
    # The read boundary, not the administrative one: an account granted a wider
    # view sees the map its figures come from, or the map contradicts the
    # figures beside it.
    block_id = read_block_id(db, principal)
    visible = visible_facility_ids(db, principal)

    bands_value = platform_settings.resolve(db, platform_settings.RESISTANCE_BANDS, block_id)
    bands = mapping.Bands(
        amber_at=float(bands_value["amber_at"]),
        red_at=float(bands_value["red_at"]),
        minimum_isolates=int(bands_value["minimum_isolates"]),
    )
    phenotype_value = platform_settings.resolve(db, platform_settings.ALERT_PHENOTYPES, block_id)

    methodology = methodology_engine.resolve(db, regional_block_id=block_id)
    records = query.load_isolates(db, scope.filters)
    # The same retained population the antibiogram reports on. A map drawn from
    # raw isolates and an antibiogram drawn from deduplicated ones would put two
    # different denominators on one screen.
    retained, _ = deduplication.deduplicate(
        records, window_days=methodology.dedup_window_days, scope=methodology.dedup_scope
    )

    places = mapping.summarise_facilities(retained)
    organisms, antibiotic_codes = _phenotype_dictionaries(db)
    patterns = mapping.summarise_patterns(
        retained,
        _organism_names(db),
        minimum_isolates=bands.minimum_isolates,
    )

    overlay = mapping.alert_overlay(
        _within_window(retained, int(phenotype_value["window_days"])),
        methodology.phenotype_rules,
        organisms,
        antibiotic_codes,
        phenotype_value["codes"],
        _watched_organisms(db),
    )
    for facility_id, alerts in overlay.items():
        places.setdefault(facility_id, mapping.Place()).alerts.update(alerts)

    rows = _facility_rows(db, block_id, visible)
    sync = _sync_state(db, [row.id for row in rows])

    facilities: list[MapFacility] = []
    by_district: dict[uuid.UUID, mapping.Place] = {}
    for row in rows:
        place = places.get(row.id) or mapping.Place()
        # Every active laboratory counts towards its district's denominator,
        # including one that has reported nothing. "Three of eleven reporting"
        # is the number a surveillance officer needs; counting only the three
        # would make silence invisible.
        place.total_facilities = 1
        place.reporting_facilities = 1 if place.isolate_count > 0 else 0
        staged, last_accepted = sync.get(row.id, (0, None))
        place.is_syncing = mapping.is_syncing(staged_batches=staged, last_accepted_at=last_accepted)
        place.last_upload_at = last_accepted

        facilities.append(
            MapFacility(
                id=row.id,
                code=row.code,
                name=row.name,
                status=row.status,
                district_id=row.district_id,
                district_boundary_code=row.district_boundary_code,
                region_boundary_code=row.region_boundary_code,
                latitude=row.latitude,
                longitude=row.longitude,
                isolate_count=place.isolate_count,
                interpretable=place.interpretable,
                resistant_percent=place.resistant_percent,
                tone=place.tone(bands),
                alerts=_alerts(place),
                is_syncing=place.is_syncing,
                last_upload_at=place.last_upload_at,
                patterns=_patterns(patterns.get(row.id)),
            )
        )
        by_district.setdefault(row.district_id, mapping.Place()).absorb(place)

    # A facility-bounded caller is given only the district its own laboratory
    # sits in. The alternative is five neighbouring districts drawn grey and
    # labelled "0 of 0 laboratories", which is not withholding — it is a false
    # statement about districts this caller cannot see into.
    only_districts = (
        {row.district_id for row in rows} if principal.read_facility_id is not None else None
    )
    districts, regions = _areas(db, block_id, principal, by_district, bands, only_districts)

    return MapResponse(
        ceiling=_ceiling(principal),
        home_region_boundary_code=_home_region_code(db, block_id),
        home_district_boundary_code=_home_district_code(db, principal),
        home_facility_id=principal.facility_id,
        bands=MapBands(
            amber_at=bands.amber_at,
            red_at=bands.red_at,
            minimum_isolates=bands.minimum_isolates,
        ),
        regions=regions,
        districts=districts,
        facilities=facilities,
    )


def _ceiling(principal: Principal) -> str:
    """How far the map may zoom out, which is how far this account reads.

    Taken from the view scope rather than from the role, so a scientist granted
    a regional view can pull back to the region whose figures they are being
    shown. "region" rather than "regional" because the client has used that
    word since the first version of the map.
    """
    return {
        ViewScope.NATIONAL: "national",
        ViewScope.REGIONAL: "region",
        ViewScope.DISTRICT: "district",
        ViewScope.FACILITY: "facility",
    }[principal.view_scope]


def _alerts(place: mapping.Place) -> list[MapAlert]:
    return [
        MapAlert(
            code=alert.code,
            label=alert.label,
            count=alert.count,
            organisms=list(alert.organisms),
        )
        for alert in place.alert_list
    ]


def _patterns(found: mapping.Patterns | None) -> MapPatterns:
    """The card's content, or an empty one for a laboratory with no isolates.

    Empty rather than absent, so the client has no second shape to handle: a
    newly enrolled laboratory gets a card that says what it has sent, which is
    nothing."""
    if found is None:
        return MapPatterns(susceptible=0, intermediate=0, resistant=0, organisms=[], trend=[])
    return MapPatterns(
        susceptible=found.susceptible,
        intermediate=found.intermediate,
        resistant=found.resistant,
        organisms=[
            MapOrganismShare(
                name=share.name,
                interpretable=share.interpretable,
                resistant_percent=share.resistant_percent,
            )
            for share in found.organisms
        ],
        trend=[
            MapTrendPoint(
                month=point.month,
                interpretable=point.interpretable,
                resistant_percent=point.resistant_percent,
            )
            for point in found.trend
        ],
    )


def _organism_names(db: Session) -> dict[uuid.UUID, str]:
    """Organism names, for the card's bars. The dictionary's own names, never
    a code dressed up as one."""
    return {
        row.id: row.name
        for row in db.execute(select(CanonicalOrganism.id, CanonicalOrganism.name)).all()
    }


def _watched_organisms(db: Session) -> dict[uuid.UUID, str]:
    """The programme's own watch list, by organism id.

    ``is_organism_of_special_importance`` and not ``surveillance_tier``: the
    tier records what WHO published, the flag records what this programme
    decided to watch, and the map answers to the decision.
    """
    rows = db.execute(
        select(CanonicalOrganism.id, CanonicalOrganism.name).where(
            CanonicalOrganism.is_organism_of_special_importance.is_(True)
        )
    ).all()
    return {row.id: row.name for row in rows}


def _phenotype_dictionaries(
    db: Session,
) -> tuple[dict[uuid.UUID, OrganismInfo], dict[uuid.UUID, str]]:
    organisms = {
        row.id: OrganismInfo(
            id=row.id,
            code=row.code,
            is_enterobacterales=row.is_enterobacterales,
            genus=row.genus,
        )
        for row in db.execute(
            select(
                CanonicalOrganism.id,
                CanonicalOrganism.code,
                CanonicalOrganism.is_enterobacterales,
                CanonicalOrganism.genus,
            )
        ).all()
    }
    codes = {
        row.id: row.code
        for row in db.execute(select(CanonicalAntibiotic.id, CanonicalAntibiotic.code)).all()
    }
    return organisms, codes


def _within_window(records: Sequence[IsolateRecord], window_days: int) -> list[IsolateRecord]:
    """Isolates recent enough for an alert to still mean "now".

    An MRSA isolate from three years ago is history, not a reason to draw a
    laboratory red today. The overall proportion is computed over the whole
    period; only the alert overlay is narrowed.
    """
    if window_days <= 0:
        return list(records)
    cutoff = (datetime.now(UTC) - timedelta(days=window_days)).date()
    return [record for record in records if record.specimen_date >= cutoff]


def _facility_rows(
    db: Session, block_id: uuid.UUID | None, visible: list[uuid.UUID] | None
) -> list[Row[Any]]:
    stmt = (
        select(
            Facility.id,
            Facility.code,
            Facility.name,
            Facility.district_id,
            Facility.latitude,
            Facility.longitude,
            Facility.status,
            District.boundary_code.label("district_boundary_code"),
            RegionalBlock.boundary_code.label("region_boundary_code"),
        )
        .join(District, District.id == Facility.district_id)
        .join(RegionalBlock, RegionalBlock.id == District.regional_block_id)
        # Everything but a laboratory that has left the programme. Restricting
        # this to ACTIVE meant a laboratory enrolled this morning was absent
        # from the map until somebody finished verifying it, so the one view
        # that should answer "who is in this programme" answered "who has
        # finished their paperwork". A laboratory that is not yet reporting is
        # drawn exactly as one that is reporting nothing — grey, below the
        # floor — which is the truth about both.
        .where(Facility.status != FacilityStatus.RETIRED)
        .order_by(Facility.name)
    )
    if block_id is not None:
        stmt = stmt.where(District.regional_block_id == block_id)
    # An empty list is a real scope — a district with no laboratories — and must
    # not be confused with None, which means unrestricted within the block.
    if visible is not None:
        stmt = stmt.where(Facility.id.in_(visible))
    return list(db.execute(stmt).all())


def _sync_state(
    db: Session, facility_ids: Sequence[uuid.UUID]
) -> dict[uuid.UUID, tuple[int, datetime | None]]:
    """Staged batches and the latest acceptance, per facility."""
    if not facility_ids:
        return {}
    staged: dict[uuid.UUID, int] = {
        facility_id: count
        for facility_id, count in db.execute(
            select(UploadBatch.facility_id, func.count())
            .where(
                UploadBatch.facility_id.in_(facility_ids),
                UploadBatch.status == BatchStatus.STAGED,
            )
            .group_by(UploadBatch.facility_id)
        ).all()
    }
    accepted: dict[uuid.UUID, datetime] = {
        facility_id: uploaded_at
        for facility_id, uploaded_at in db.execute(
            select(UploadBatch.facility_id, func.max(UploadBatch.uploaded_at))
            .where(
                UploadBatch.facility_id.in_(facility_ids),
                UploadBatch.status == BatchStatus.ACCEPTED,
            )
            .group_by(UploadBatch.facility_id)
        ).all()
    }
    return {
        facility_id: (staged.get(facility_id, 0), accepted.get(facility_id))
        for facility_id in facility_ids
    }


def _areas(
    db: Session,
    block_id: uuid.UUID | None,
    principal: Principal,
    by_district: dict[uuid.UUID, mapping.Place],
    bands: mapping.Bands,
    only_districts: set[uuid.UUID] | None,
) -> tuple[list[MapArea], list[MapArea]]:
    district_stmt = (
        select(
            District.id,
            District.name,
            District.boundary_code,
            District.regional_block_id,
            RegionalBlock.boundary_code.label("region_boundary_code"),
        )
        .join(RegionalBlock, RegionalBlock.id == District.regional_block_id)
        .order_by(District.name)
    )
    if block_id is not None:
        district_stmt = district_stmt.where(District.regional_block_id == block_id)
    view_district = read_district_id(db, principal)
    if view_district is not None:
        district_stmt = district_stmt.where(District.id == view_district)
    # Not folded into the clause above: a district administrator whose district
    # holds no laboratory must still get its own outline, so that filter stays
    # keyed to the account rather than to what the facility query returned.
    if only_districts is not None:
        district_stmt = district_stmt.where(District.id.in_(only_districts))

    by_region: dict[uuid.UUID, mapping.Place] = {}
    districts: list[MapArea] = []
    for row in db.execute(district_stmt).all():
        place = by_district.get(row.id) or mapping.Place()
        districts.append(
            MapArea(
                id=row.id,
                name=row.name,
                boundary_code=row.boundary_code,
                region_boundary_code=row.region_boundary_code,
                isolate_count=place.isolate_count,
                interpretable=place.interpretable,
                resistant_percent=place.resistant_percent,
                tone=place.tone(bands),
                facilities=place.total_facilities,
                reporting_facilities=place.reporting_facilities,
                alerts=_alerts(place),
                is_syncing=place.is_syncing,
            )
        )
        by_region.setdefault(row.regional_block_id, mapping.Place()).absorb(place)

    region_stmt = select(
        RegionalBlock.id, RegionalBlock.name, RegionalBlock.boundary_code
    ).order_by(RegionalBlock.name)
    if block_id is not None:
        region_stmt = region_stmt.where(RegionalBlock.id == block_id)

    regions: list[MapArea] = []
    for region in db.execute(region_stmt).all():
        place = by_region.get(region.id) or mapping.Place()
        regions.append(
            MapArea(
                id=region.id,
                name=region.name,
                boundary_code=region.boundary_code,
                isolate_count=place.isolate_count,
                interpretable=place.interpretable,
                resistant_percent=place.resistant_percent,
                tone=place.tone(bands),
                facilities=place.total_facilities,
                reporting_facilities=place.reporting_facilities,
                alerts=_alerts(place),
                is_syncing=place.is_syncing,
            )
        )
    return districts, regions


def _home_region_code(db: Session, block_id: uuid.UUID | None) -> str | None:
    if block_id is None:
        return None
    return db.scalar(select(RegionalBlock.boundary_code).where(RegionalBlock.id == block_id))


def _home_district_code(db: Session, principal: Principal) -> str | None:
    district_id = read_district_id(db, principal)
    if district_id is None:
        return None
    return db.scalar(select(District.boundary_code).where(District.id == district_id))
