"""The district boundary, where it is actually enforced.

A permission answers *may this user do this kind of thing*; a scope answers
*over which facilities*. The district administrator is the role where the two
come apart furthest: read ``ROLE_PERMISSIONS`` alone and it is almost
indistinguishable from the regional administrator above it. Everything that
separates them is in this file.

These run against PostgreSQL because the boundary is a set of rows: "which
facilities are in my district" is a query, not a field, and a stub that answered
it would be testing the stub. The whole module works inside one transaction that
is rolled back, so a shared database is left as it was found.
"""

import os
import uuid
from dataclasses import replace
from datetime import UTC, date, datetime

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from amrss.analytics import coverage as coverage_engine
from amrss.api.deps import national_only
from amrss.api.routers import admin as admin_router
from amrss.api.routers import ingestion as ingestion_router
from amrss.api.routers import quality as quality_router
from amrss.api.routers import reports as reports_router
from amrss.api.routers import surveillance as surveillance_router
from amrss.api.scope_resolution import (
    assert_block_in_scope,
    assert_district_in_scope,
    assert_facility_in_scope,
)
from amrss.api.scope_resolution import resolve as resolve_scope
from amrss.models import (
    AppUser,
    District,
    Facility,
    FacilityCodeMapping,
    GeneratedReport,
    RegionalBlock,
    UploadBatch,
)
from amrss.models.enums import (
    DictionaryEntityType,
    FacilityStatus,
    MappingStatus,
    ReportPeriod,
    Role,
    ViewScope,
)
from amrss.security.passwords import hash_password
from amrss.security.scope import (
    Principal,
    district_in_scope,
    facility_in_scope,
    principal_from_user,
    resolve_block_id,
    scope_facility_ids,
    visible_facility_ids,
)
from amrss.seed import seed_reference_data

DATABASE_URL = os.environ.get("AMRSS_DATABASE_URL")


class Geography:
    """One region, two districts, three laboratories, five accounts.

    Two laboratories in the first district on purpose. A one-facility-per-
    district fixture lets a district filter pass for a facility filter, and
    every boundary below would still hold if the code confused the two.
    """

    def __init__(self, db: Session) -> None:
        self.block = RegionalBlock(
            code="DS1", name="District Scope Block", governing_body="Test", status="active"
        )
        self.other_block = RegionalBlock(
            code="DS2", name="Neighbouring Block", governing_body="Test", status="active"
        )
        db.add_all([self.block, self.other_block])
        db.flush()

        self.near = District(regional_block_id=self.block.id, name="Near District")
        self.far = District(regional_block_id=self.block.id, name="Far District")
        self.abroad = District(regional_block_id=self.other_block.id, name="Abroad District")
        db.add_all([self.near, self.far, self.abroad])
        db.flush()

        self.lab_one = Facility(
            district_id=self.near.id,
            code="DS-1",
            name="Near Lab One",
            status=FacilityStatus.ACTIVE,
        )
        self.lab_two = Facility(
            district_id=self.near.id,
            code="DS-2",
            name="Near Lab Two",
            status=FacilityStatus.ACTIVE,
        )
        self.lab_far = Facility(
            district_id=self.far.id,
            code="DS-3",
            name="Far Lab",
            status=FacilityStatus.ACTIVE,
        )
        self.lab_abroad = Facility(
            district_id=self.abroad.id,
            code="DS-4",
            name="Abroad Lab",
            status=FacilityStatus.ACTIVE,
        )
        db.add_all([self.lab_one, self.lab_two, self.lab_far, self.lab_abroad])
        db.flush()

        self.accounts = {
            "district": self._user(db, Role.DISTRICT_AMR_ADMINISTRATOR, district_id=self.near.id),
            "far_district": self._user(
                db, Role.DISTRICT_AMR_ADMINISTRATOR, district_id=self.far.id
            ),
            "regional": self._user(
                db, Role.REGIONAL_AMR_ADMINISTRATOR, regional_block_id=self.block.id
            ),
            "national": self._user(db, Role.SUPERADMIN),
            "lab": self._user(db, Role.LABORATORY_STAFF, facility_id=self.lab_one.id),
        }
        db.flush()

    @staticmethod
    def _user(db: Session, role: Role, **scope) -> AppUser:
        user = AppUser(
            email=f"{role.value}.{uuid.uuid4().hex[:8]}@test.example",
            full_name=role.value,
            password_hash=hash_password("x" * 12),
            role=role,
            **scope,
        )
        db.add(user)
        return user

    def principal(self, which: str) -> Principal:
        return principal_from_user(self.accounts[which])


@pytest.fixture(scope="module")
def connection():
    if not DATABASE_URL:
        pytest.skip("AMRSS_DATABASE_URL is not set; scope tests need a live database")
    engine = create_engine(DATABASE_URL)
    try:
        conn = engine.connect()
    except OperationalError as exc:  # pragma: no cover - environment-dependent
        pytest.skip(f"database unreachable: {exc}")
    transaction = conn.begin()
    try:
        yield conn
    finally:
        transaction.rollback()
        conn.close()


@pytest.fixture(scope="module")
def db(connection):
    session = Session(bind=connection, join_transaction_mode="create_savepoint")
    try:
        yield session
    finally:
        session.close()


@pytest.fixture(scope="module")
def geo(db: Session) -> Geography:
    # The quality dashboard computes a gate, and a gate needs the methodology
    # that defines it. Seeded here rather than stubbed so the dashboard test
    # exercises the real endpoint; idempotent by code, and rolled back with
    # everything else.
    seed_reference_data(db)
    return Geography(db)


class TestTheBoundaryIsASetOfRows:
    def test_a_district_administrators_block_is_read_from_its_district(
        self, db: Session, geo: Geography
    ) -> None:
        """Not from the account. A district reassigned to another block must
        carry its administrator with it, rather than leaving it reading the
        region it left."""
        assert resolve_block_id(db, geo.principal("district")) == geo.block.id

    def test_it_sees_its_own_districts_laboratories_and_no_others(
        self, db: Session, geo: Geography
    ) -> None:
        assert set(scope_facility_ids(db, geo.principal("district"))) == {
            geo.lab_one.id,
            geo.lab_two.id,
        }

    def test_the_regional_administrator_sees_its_whole_block_and_not_the_next(
        self, db: Session, geo: Geography
    ) -> None:
        assert set(scope_facility_ids(db, geo.principal("regional"))) == {
            geo.lab_one.id,
            geo.lab_two.id,
            geo.lab_far.id,
        }

    def test_the_national_role_is_unbounded(self, db: Session, geo: Geography) -> None:
        """``None`` rather than every identifier: the national list is the one
        case with no boundary to enumerate."""
        assert scope_facility_ids(db, geo.principal("national")) is None

    def test_a_laboratory_account_sees_one_facility(self, db: Session, geo: Geography) -> None:
        assert scope_facility_ids(db, geo.principal("lab")) == [geo.lab_one.id]

    def test_visible_facilities_are_explicit_for_a_district(
        self, db: Session, geo: Geography
    ) -> None:
        """``None`` from ``visible_facility_ids`` means "everything in the
        resolved block", and the block is wider than the district. A district
        administrator holds VIEW_REGIONAL, so returning ``None`` here — which
        the permission map alone would invite — hands it the whole region."""
        visible = visible_facility_ids(db, geo.principal("district"))
        assert visible is not None
        assert set(visible) == {geo.lab_one.id, geo.lab_two.id}
        assert visible_facility_ids(db, geo.principal("regional")) is None

    @pytest.mark.parametrize("which,inside", [("district", False), ("regional", True)])
    def test_a_facility_in_the_next_district(
        self, db: Session, geo: Geography, which: str, inside: bool
    ) -> None:
        assert facility_in_scope(db, geo.principal(which), geo.lab_far.id) is inside

    def test_nobody_but_the_national_role_reaches_another_block(
        self, db: Session, geo: Geography
    ) -> None:
        for which in ("district", "regional", "lab"):
            assert not facility_in_scope(db, geo.principal(which), geo.lab_abroad.id)
        assert facility_in_scope(db, geo.principal("national"), geo.lab_abroad.id)

    def test_a_district_is_in_scope_only_for_its_own_administrator(
        self, db: Session, geo: Geography
    ) -> None:
        assert district_in_scope(db, geo.principal("district"), geo.near.id)
        assert not district_in_scope(db, geo.principal("district"), geo.far.id)
        # Everyone else is bounded by their block, which this does not check —
        # see ``assert_district_in_scope``, which checks both.
        assert district_in_scope(db, geo.principal("regional"), geo.far.id)


class TestTheSharedGuards:
    def test_a_facility_outside_the_district_is_a_404(self, db: Session, geo: Geography) -> None:
        """404 and not 403 throughout this layer. Confirming that a facility
        exists in the district beside yours is itself a disclosure."""
        assert_facility_in_scope(db, geo.principal("district"), geo.lab_two.id)
        with pytest.raises(HTTPException) as caught:
            assert_facility_in_scope(db, geo.principal("district"), geo.lab_far.id)
        assert caught.value.status_code == 404

    def test_the_district_guard_checks_the_district_then_the_block(
        self, db: Session, geo: Geography
    ) -> None:
        assert_district_in_scope(db, geo.principal("district"), geo.near.id)
        for principal_name, district in (
            ("district", geo.far),
            ("district", geo.abroad),
            ("regional", geo.abroad),
        ):
            with pytest.raises(HTTPException) as caught:
                assert_district_in_scope(db, geo.principal(principal_name), district.id)
            assert caught.value.status_code == 404
        assert_district_in_scope(db, geo.principal("national"), geo.abroad.id)

    def test_the_block_guard_refuses_a_neighbours_region(self, db: Session, geo: Geography) -> None:
        assert_block_in_scope(db, geo.principal("regional"), geo.block.id)
        with pytest.raises(HTTPException) as caught:
            assert_block_in_scope(db, geo.principal("regional"), geo.other_block.id)
        assert caught.value.status_code == 404
        assert_block_in_scope(db, geo.principal("national"), geo.other_block.id)


class TestSurveillanceIsBoundedByDistrict:
    def test_omitting_the_district_does_not_widen_to_the_block(
        self, db: Session, geo: Geography
    ) -> None:
        """The case that matters most, because it is the default view. Without
        pinning, the screen a district administrator sees on signing in is the
        one thing its boundary exists to withhold."""
        scope = resolve_scope(db, geo.principal("district"))
        assert scope.filters.district_ids == [geo.near.id]

    def test_naming_the_next_district_is_refused(self, db: Session, geo: Geography) -> None:
        with pytest.raises(HTTPException) as caught:
            resolve_scope(db, geo.principal("district"), district_id=geo.far.id)
        assert caught.value.status_code == 404

    def test_a_national_caller_may_narrow_to_one_region(self, db: Session, geo: Geography) -> None:
        """What clicking a region on the map does. Narrowing is the only thing
        it can do: the parameter cannot reach past the caller's own
        boundary."""
        scope = resolve_scope(db, geo.principal("national"), regional_block_id=geo.block.id)
        assert scope.filters.regional_block_id == geo.block.id
        assert scope.regional_block_id == geo.block.id

    def test_naming_the_next_region_is_refused_rather_than_widening(
        self, db: Session, geo: Geography
    ) -> None:
        """404, like every other refusal in this layer: confirming that the
        block next door exists is itself a disclosure to somebody who cannot
        read it."""
        for which in ("regional", "district", "lab"):
            with pytest.raises(HTTPException) as caught:
                resolve_scope(db, geo.principal(which), regional_block_id=geo.other_block.id)
            assert caught.value.status_code == 404

    def test_naming_a_region_that_does_not_exist_is_refused(
        self, db: Session, geo: Geography
    ) -> None:
        """Otherwise an unknown identifier is indistinguishable from a block
        with no data in it, and the screen says "no isolates" rather than
        "no such region"."""
        with pytest.raises(HTTPException) as caught:
            resolve_scope(db, geo.principal("national"), regional_block_id=uuid.uuid4())
        assert caught.value.status_code == 404

    def test_a_regional_caller_naming_its_own_region_is_allowed(
        self, db: Session, geo: Geography
    ) -> None:
        """The link the map builds does not know who is clicking it, so it
        always carries the region. Refusing a caller its own block would
        break the map for everybody below national."""
        scope = resolve_scope(db, geo.principal("regional"), regional_block_id=geo.block.id)
        assert scope.filters.regional_block_id == geo.block.id

    def test_naming_a_facility_in_the_next_district_is_refused(
        self, db: Session, geo: Geography
    ) -> None:
        with pytest.raises(HTTPException) as caught:
            resolve_scope(db, geo.principal("district"), facility_id=geo.lab_far.id)
        assert caught.value.status_code == 404

    def test_its_own_laboratory_is_allowed(self, db: Session, geo: Geography) -> None:
        scope = resolve_scope(db, geo.principal("district"), facility_id=geo.lab_two.id)
        assert scope.filters.facility_ids == [geo.lab_two.id]

    def test_the_filter_selector_offers_only_its_own_district(
        self, db: Session, geo: Geography
    ) -> None:
        """The selector is itself a disclosure: listing the neighbouring
        districts' names and facility counts leaks them before any figure is
        requested."""
        scope = surveillance_router.get_scope(db, geo.principal("district"))
        assert [d.name for d in scope.districts] == ["Near District"]
        assert {f.code for f in scope.facilities} == {"DS-1", "DS-2"}

        regional = surveillance_router.get_scope(db, geo.principal("regional"))
        assert {d.name for d in regional.districts} == {"Near District", "Far District"}

    def test_the_selector_offers_only_regions_the_caller_may_narrow_to(
        self, db: Session, geo: Geography
    ) -> None:
        """What the selector offers has to be what ``resolve`` accepts. A
        region listed but refused teaches nothing; a region accepted but not
        listed is data reachable only by editing a URL."""
        national = surveillance_router.get_scope(db, geo.principal("national"))
        assert {region.id for region in national.regions} >= {geo.block.id, geo.other_block.id}

        for which in ("regional", "district", "lab"):
            bounded = surveillance_router.get_scope(db, geo.principal(which))
            assert [region.id for region in bounded.regions] == [geo.block.id]

    def test_coverage_counts_only_its_own_district(self, db: Session, geo: Geography) -> None:
        summary = coverage_engine.summarise_coverage(
            db,
            regional_block_id=geo.block.id,
            facility_ids=scope_facility_ids(db, geo.principal("district")),
        )
        assert summary.enrolled_facilities == 2
        assert summary.districts_total == 1
        assert {s.facility_name for s in summary.facility_status} == {
            "Near Lab One",
            "Near Lab Two",
        }


class TestAdministrativeActsAreBounded:
    def test_the_facility_roster_stops_at_the_district(self, db: Session, geo: Geography) -> None:
        listed = admin_router.list_facilities(db, geo.principal("district"))
        assert {f.code for f in listed} == {"DS-1", "DS-2"}

        regional = admin_router.list_facilities(db, geo.principal("regional"))
        assert {f.code for f in regional} == {"DS-1", "DS-2", "DS-3"}

    def test_the_national_roster_crosses_blocks(self, db: Session, geo: Geography) -> None:
        listed = admin_router.list_facilities(db, geo.principal("national"))
        assert {"DS-1", "DS-2", "DS-3", "DS-4"} <= {f.code for f in listed}

    def test_a_district_administrator_may_not_enrol_outside_its_district(
        self, db: Session, geo: Geography
    ) -> None:
        """``ENROLL_FACILITY`` says it may enrol, not where. Enrolling into the
        next district would put a laboratory under its own administration while
        its figures count towards somebody else's district."""
        with pytest.raises(HTTPException) as caught:
            assert_district_in_scope(db, geo.principal("district"), geo.far.id)
        assert caught.value.status_code == 404

    def test_the_stewardship_queue_stops_at_the_district(self, db: Session, geo: Geography) -> None:
        for facility in (geo.lab_one, geo.lab_far):
            db.add(
                FacilityCodeMapping(
                    facility_id=facility.id,
                    entity_type=DictionaryEntityType.ORGANISM,
                    local_code=f"local-{facility.code}",
                    local_label="Unmapped",
                    status=MappingStatus.PROPOSED,
                    observed_record_count=5,
                )
            )
        db.flush()

        queue = admin_router.list_mappings(db, geo.principal("district"))
        assert {m.facility_name for m in queue} == {"Near Lab One"}

        regional = admin_router.list_mappings(db, geo.principal("regional"))
        assert {m.facility_name for m in regional} == {"Near Lab One", "Far Lab"}

    def test_a_batch_from_the_next_district_cannot_be_retracted(
        self, db: Session, geo: Geography
    ) -> None:
        """Retraction changes what an aggregate contains. A district
        administrator retracting a neighbour's upload would change figures its
        own administrator answers for."""
        batch = UploadBatch(
            facility_id=geo.lab_far.id,
            uploaded_at=datetime.now(UTC),
            checksum="1" * 64,
            uploader_version="0.1.0",
        )
        db.add(batch)
        db.flush()

        with pytest.raises(HTTPException) as caught:
            assert_facility_in_scope(db, geo.principal("district"), batch.facility_id)
        assert caught.value.status_code == 404
        # And the listing it would have been picked from excludes it too.
        listed = ingestion_router.list_batches(db, geo.principal("district"))
        assert batch.id not in {b.id for b in listed}

    def test_quality_cannot_be_attested_for_another_districts_laboratory(
        self, db: Session, geo: Geography
    ) -> None:
        """An attestation decides whether a facility's data passes the quality
        gate, so attesting for a laboratory outside one's scope changes what
        another district's figures count for."""
        quality_router._facility_or_404(db, geo.principal("district"), geo.lab_two.id)
        with pytest.raises(HTTPException) as caught:
            quality_router._facility_or_404(db, geo.principal("district"), geo.lab_far.id)
        assert caught.value.status_code == 404

    def test_the_quality_dashboard_stops_at_the_district(self, db: Session, geo: Geography) -> None:
        dashboard = quality_router.quality_dashboard(db, geo.principal("district"))
        assert {p.facility_name for p in dashboard.facilities} == {
            "Near Lab One",
            "Near Lab Two",
        }


class TestReportsAreBoundedByDistrict:
    def _report(self, db: Session, geo: Geography, **scope) -> GeneratedReport:
        report = GeneratedReport(
            title="Test report",
            period=ReportPeriod.MONTHLY,
            period_start=date(2026, 1, 1),
            period_end=date(2026, 1, 31),
            regional_block_id=geo.block.id,
            generated_at=datetime.now(UTC),
            methodology_snapshot={},
            **scope,
        )
        db.add(report)
        db.flush()
        return report

    def test_a_block_wide_report_is_not_a_district_administrators_to_read(
        self, db: Session, geo: Geography
    ) -> None:
        """A report is a whole scope's picture in one file. The block's report
        contains every district's figures, so handing it to one district's
        administrator undoes the boundary in a single PDF."""
        block_report = self._report(db, geo)
        assert reports_router._readable(db, geo.principal("regional"), block_report)
        assert not reports_router._readable(db, geo.principal("district"), block_report)

    def test_it_reads_its_own_districts_report(self, db: Session, geo: Geography) -> None:
        own = self._report(db, geo, district_id=geo.near.id)
        assert reports_router._readable(db, geo.principal("district"), own)

    def test_it_does_not_read_the_next_districts_report(self, db: Session, geo: Geography) -> None:
        theirs = self._report(db, geo, district_id=geo.far.id)
        assert not reports_router._readable(db, geo.principal("district"), theirs)

    def test_it_reads_a_report_about_one_of_its_own_laboratories(
        self, db: Session, geo: Geography
    ) -> None:
        mine = self._report(db, geo, facility_id=geo.lab_two.id)
        theirs = self._report(db, geo, facility_id=geo.lab_far.id)
        assert reports_router._readable(db, geo.principal("district"), mine)
        assert not reports_router._readable(db, geo.principal("district"), theirs)

    def test_generating_one_defaults_to_its_own_district(self, db: Session, geo: Geography) -> None:
        district_id, facility_id = reports_router._bound_to_caller(
            db, geo.principal("district"), None, None
        )
        assert (district_id, facility_id) == (geo.near.id, None)

    def test_generating_one_for_a_neighbour_is_refused_rather_than_redirected(
        self, db: Session, geo: Geography
    ) -> None:
        """Refused, not quietly narrowed to its own district. A report that
        answers a different question from the one asked, under the title that
        was asked for, is worse than a refusal."""
        with pytest.raises(HTTPException) as caught:
            reports_router._bound_to_caller(db, geo.principal("district"), geo.far.id, None)
        assert caught.value.status_code == 404

    def test_a_laboratory_account_gets_the_report_its_view_scope_covers(
        self, db: Session, geo: Geography
    ) -> None:
        """A scientist reads a district by default, so the report they get is
        the district's. A report is a view, and one that covered less than the
        screens beside it would be a second, quieter answer to the same
        question."""
        district_id, facility_id = reports_router._bound_to_caller(
            db, geo.principal("lab"), None, None
        )
        assert (district_id, facility_id) == (geo.near.id, None)

    def test_a_laboratory_account_narrowed_to_its_facility_gets_its_own_report(
        self, db: Session, geo: Geography
    ) -> None:
        """The other half of the same rule. Narrowing the view scope narrows the
        report with it, because both read the same boundary."""
        lab = replace(geo.principal("lab"), declared_view_scope=ViewScope.FACILITY)
        district_id, facility_id = reports_router._bound_to_caller(db, lab, None, None)
        assert (district_id, facility_id) == (None, geo.lab_one.id)

    def test_the_national_role_may_ask_for_anything(self, db: Session, geo: Geography) -> None:
        district_id, facility_id = reports_router._bound_to_caller(
            db, geo.principal("national"), geo.abroad.id, None
        )
        assert district_id == geo.abroad.id
        assert facility_id is None


def test_every_facility_built_by_the_fixture_is_still_there(db: Session) -> None:
    """A guard on the fixture rather than on the code. These tests share one
    session and one transaction; a stray commit or a cascade would make later
    failures read as boundary bugs."""
    assert db.scalar(select(Facility).where(Facility.code == "DS-4")) is not None


class TestNationalOversightBelongsToNationalAuthority:
    """``GET /admin/national`` is the one view a permission cannot gate.

    A regional administrator holds ``block:manage`` — for its own block. Gating
    this endpoint on that permission would hand it every region's figures,
    which is the exact inversion the tier exists to prevent. It is gated on the
    tier instead, by ``national_only``, and these say so.
    """

    def test_the_guard_admits_only_the_national_tier(self, geo: Geography) -> None:
        national = geo.principal("national")
        assert national_only(national) is national

        for role in ("regional", "district", "far_district", "lab"):
            with pytest.raises(HTTPException) as caught:
                national_only(geo.principal(role))
            # 403, not the 404 the scope guards use: refusing this discloses
            # nothing about any region, so there is nothing to hide behind a
            # "not found" and a plain refusal is the honest answer.
            assert caught.value.status_code == 403

    def test_it_reports_every_region_not_only_the_caller_s(
        self, db: Session, geo: Geography
    ) -> None:
        overview = admin_router.national_overview(db, geo.principal("national"))
        by_code = {region.code: region for region in overview.regions}
        assert {geo.block.code, geo.other_block.code} <= set(by_code)

    def test_each_region_counts_its_own_geography_and_nobody_else_s(
        self, db: Session, geo: Geography
    ) -> None:
        overview = admin_router.national_overview(db, geo.principal("national"))
        home = next(r for r in overview.regions if r.code == geo.block.code)
        abroad = next(r for r in overview.regions if r.code == geo.other_block.code)

        # Two districts and three facilities at home; one of each abroad. A
        # count that pooled the blocks would make both rows say four.
        assert (home.district_count, home.facility_count) == (2, 3)
        assert (abroad.district_count, abroad.facility_count) == (1, 1)

    def test_accounts_are_counted_through_the_geography_they_sit_in(
        self, db: Session, geo: Geography
    ) -> None:
        """An account reaches a region three ways — pinned to the block, to a
        district in it, or to a facility in it — and the roles that matter here
        use the latter two. Counting only ``regional_block_id`` would report
        every district and facility administrator as belonging to no region."""
        overview = admin_router.national_overview(db, geo.principal("national"))
        home = next(r for r in overview.regions if r.code == geo.block.code)
        assert home.account_count >= 3
