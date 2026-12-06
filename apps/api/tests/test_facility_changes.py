"""Changes a laboratory proposes to its own register entry.

The facility register is programme infrastructure: figures are grouped by it,
the map is drawn from it, and every batch carries the code. So a laboratory
corrects its own entry by proposing, and the tier above rules. These cover the
three rules that shape that — the code is untouchable, an approver's own edit
needs no approving, and a request carries both sides of the change — plus the
scope boundary, which is where an approval workflow leaks if it is going to.

Skipped without a database, like the other integration checks. Everything runs
in a rolled-back transaction.
"""

import os
import uuid
from typing import ClassVar

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from amrss.api.routers import facility_changes as fc
from amrss.models import AppUser, District, Facility, RegionalBlock
from amrss.models.enums import FacilityChangeStatus, Role
from amrss.security.scope import Principal

DATABASE_URL = os.environ.get("AMRSS_DATABASE_URL")


@pytest.fixture
def db() -> Session:
    if not DATABASE_URL:
        pytest.skip("AMRSS_DATABASE_URL is not set; these tests need a live database")
    engine = create_engine(DATABASE_URL)
    try:
        connection = engine.connect()
    except OperationalError as exc:  # pragma: no cover - environment-dependent
        pytest.skip(f"database unreachable: {exc}")
    transaction = connection.begin()
    session = Session(bind=connection, join_transaction_mode="create_savepoint")
    try:
        yield session
    finally:
        session.close()
        transaction.rollback()
        connection.close()


class FakeRequest:
    """client_context only reads these two."""

    client = None
    headers: ClassVar[dict[str, str]] = {}


def _facility(db: Session, name: str = "District Hospital") -> Facility:
    suffix = uuid.uuid4().hex[:8]
    block = RegionalBlock(code=f"B{suffix[:4]}", name="Block", governing_body="x", status="active")
    db.add(block)
    db.flush()
    district = District(regional_block_id=block.id, name=f"D-{suffix}")
    db.add(district)
    db.flush()
    facility = Facility(district_id=district.id, code=f"F-{suffix}", name=name)
    db.add(facility)
    db.flush()
    return facility


def _user(db: Session, role: Role, full_name: str = "Test User") -> AppUser:
    user = AppUser(
        email=f"{uuid.uuid4().hex[:8]}@test.example",
        full_name=full_name,
        role=role,
        password_hash="x",
        is_active=True,
    )
    db.add(user)
    db.flush()
    return user


def _lab_staff(db: Session, facility: Facility) -> Principal:
    return Principal(
        user_id=_user(db, Role.LABORATORY_STAFF).id,
        email="lab@test.example",
        full_name="Lab Scientist",
        role=Role.LABORATORY_STAFF,
        facility_id=facility.id,
        regional_block_id=None,
    )


def _district_admin(db: Session, facility: Facility) -> Principal:
    return Principal(
        user_id=_user(db, Role.DISTRICT_AMR_ADMINISTRATOR, "District Admin").id,
        email="district@test.example",
        full_name="District Admin",
        role=Role.DISTRICT_AMR_ADMINISTRATOR,
        facility_id=None,
        district_id=facility.district_id,
        regional_block_id=facility.district.regional_block_id,
    )


def _propose(db: Session, principal: Principal, **fields) -> fc.ChangeRequestResponse:
    fields.setdefault("reason", "The hospital was renamed last month.")
    return fc.propose(fc.ChangeProposal(**fields), FakeRequest(), principal, db)


class TestTheLaboratoryProposes:
    def test_a_rename_waits_for_an_administrator(self, db: Session) -> None:
        facility = _facility(db)
        result = _propose(db, _lab_staff(db, facility), name="St. Elizabeth Catholic Hospital")

        assert result.status is FacilityChangeStatus.PENDING
        assert result.proposed == {"name": "St. Elizabeth Catholic Hospital"}
        assert result.previous == {"name": "District Hospital"}
        # Crucially, not yet applied.
        db.refresh(facility)
        assert facility.name == "District Hospital"

    def test_only_the_fields_sent_are_proposed(self, db: Session) -> None:
        """A request to correct one coordinate must not silently re-assert the
        name as well, or an approver cannot tell what they are agreeing to."""
        facility = _facility(db)
        result = _propose(db, _lab_staff(db, facility), latitude=7.215, longitude=-2.2079)

        assert sorted(result.proposed) == ["latitude", "longitude"]
        assert "name" not in result.proposed

    def test_clearing_a_value_is_a_change_not_an_omission(self, db: Session) -> None:
        facility = _facility(db)
        facility.contact_phone = "0244000000"
        db.flush()

        result = _propose(db, _lab_staff(db, facility), contact_phone=None)
        assert result.proposed == {"contact_phone": None}
        assert result.previous == {"contact_phone": "0244000000"}

    def test_proposing_nothing_is_refused(self, db: Session) -> None:
        facility = _facility(db)
        with pytest.raises(HTTPException) as caught:
            _propose(db, _lab_staff(db, facility), name=facility.name)
        assert caught.value.status_code == 400

    def test_a_blank_name_is_refused(self, db: Session) -> None:
        with pytest.raises(ValueError):
            fc.ChangeProposal(name="   ", reason="because")

    def test_coordinates_must_be_on_earth(self, db: Session) -> None:
        with pytest.raises(ValueError):
            fc.ChangeProposal(latitude=91.0, reason="because")
        with pytest.raises(ValueError):
            fc.ChangeProposal(longitude=-181.0, reason="because")


class TestTheCodeIsNotProposable:
    def test_it_is_absent_from_the_proposable_set(self) -> None:
        assert "code" not in fc.PROPOSABLE_FIELDS

    def test_the_schema_has_no_field_for_it(self) -> None:
        """Belt and braces: a code field added to the schema later would be
        caught here rather than silently becoming proposable."""
        assert "code" not in fc.ChangeProposal.model_fields

    def test_sending_one_anyway_changes_nothing(self, db: Session) -> None:
        facility = _facility(db)
        before = facility.code
        # Pydantic ignores unknown fields by default, so this must not land.
        _propose(db, _lab_staff(db, facility), name="New Name")
        db.refresh(facility)
        assert facility.code == before


class TestAnApproverNeedsNoApproval:
    def test_a_district_admin_edit_applies_at_once(self, db: Session) -> None:
        facility = _facility(db)
        result = _propose(
            db,
            _district_admin(db, facility),
            facility_id=facility.id,
            name="Renamed By District",
        )

        assert result.status is FacilityChangeStatus.APPROVED
        db.refresh(facility)
        assert facility.name == "Renamed By District"

    def test_it_is_still_recorded(self, db: Session) -> None:
        """Applied directly is not applied invisibly: the trail still shows who
        changed what."""
        facility = _facility(db)
        result = _propose(
            db,
            _district_admin(db, facility),
            facility_id=facility.id,
            name="Renamed By District",
        )
        # The stored user, not whatever the caller claimed in its token.
        assert result.decided_by == "District Admin"
        assert result.previous == {"name": "District Hospital"}


class TestTheAdministratorRules:
    def test_approving_applies_the_change(self, db: Session) -> None:
        facility = _facility(db)
        pending = _propose(db, _lab_staff(db, facility), name="St. Elizabeth Catholic Hospital")

        fc.approve(
            uuid.UUID(pending.id),
            fc.Decision(reason="Confirmed against the MOU."),
            FakeRequest(),
            _district_admin(db, facility),
            db,
        )
        db.refresh(facility)
        assert facility.name == "St. Elizabeth Catholic Hospital"

    def test_rejecting_leaves_the_register_alone(self, db: Session) -> None:
        facility = _facility(db)
        pending = _propose(db, _lab_staff(db, facility), name="Something Else")

        result = fc.reject(
            uuid.UUID(pending.id),
            fc.Decision(reason="Not the registered name."),
            FakeRequest(),
            _district_admin(db, facility),
            db,
        )
        assert result.status is FacilityChangeStatus.REJECTED
        db.refresh(facility)
        assert facility.name == "District Hospital"

    def test_a_decided_request_cannot_be_decided_again(self, db: Session) -> None:
        facility = _facility(db)
        admin = _district_admin(db, facility)
        pending = _propose(db, _lab_staff(db, facility), name="Once")
        fc.approve(uuid.UUID(pending.id), fc.Decision(), FakeRequest(), admin, db)

        with pytest.raises(HTTPException) as caught:
            fc.approve(uuid.UUID(pending.id), fc.Decision(), FakeRequest(), admin, db)
        assert caught.value.status_code == 409

    def test_an_administrator_elsewhere_cannot_see_or_rule(self, db: Session) -> None:
        """Where an approval workflow leaks, it leaks here. 404 rather than
        403: whether another district has a pending request is itself
        information."""
        facility = _facility(db)
        elsewhere = _facility(db)
        pending = _propose(db, _lab_staff(db, facility), name="Renamed")

        outsider = _district_admin(db, elsewhere)
        with pytest.raises(HTTPException) as caught:
            fc.approve(uuid.UUID(pending.id), fc.Decision(), FakeRequest(), outsider, db)
        assert caught.value.status_code == 404

        assert all(r.facility_id != str(facility.id) for r in fc.list_requests(outsider, db))


class TestAStaleRequestIsVisible:
    def test_a_request_the_register_moved_under_is_marked(self, db: Session) -> None:
        facility = _facility(db)
        pending = _propose(db, _lab_staff(db, facility), name="Proposed Name")
        assert pending.stale is False

        # Somebody edits the register directly in the meantime.
        facility.name = "Changed Elsewhere"
        db.flush()

        listed = [
            r for r in fc.list_requests(_district_admin(db, facility), db) if r.id == pending.id
        ]
        assert listed and listed[0].stale is True

    def test_an_admin_cannot_edit_a_facility_outside_its_scope(self, db: Session) -> None:
        facility = _facility(db)
        elsewhere = _facility(db)
        with pytest.raises(HTTPException) as caught:
            _propose(
                db,
                _district_admin(db, elsewhere),
                facility_id=facility.id,
                name="Reaching Across",
            )
        assert caught.value.status_code == 404


class TestTheQueue:
    def test_a_laboratory_sees_only_its_own(self, db: Session) -> None:
        mine = _facility(db)
        theirs = _facility(db)
        _propose(db, _lab_staff(db, mine), name="Mine")
        _propose(db, _lab_staff(db, theirs), name="Theirs")

        seen = fc.list_requests(_lab_staff(db, mine), db)
        assert {r.facility_id for r in seen} == {str(mine.id)}

    def test_pending_only_hides_what_was_decided(self, db: Session) -> None:
        facility = _facility(db)
        admin = _district_admin(db, facility)
        decided = _propose(db, _lab_staff(db, facility), name="Decided")
        fc.approve(uuid.UUID(decided.id), fc.Decision(), FakeRequest(), admin, db)
        _propose(db, _lab_staff(db, facility), contact_name="Still Waiting")

        pending = fc.list_requests(admin, db, pending_only=True)
        assert [r.proposed for r in pending] == [{"contact_name": "Still Waiting"}]
