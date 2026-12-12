"""Publishing the thresholds that decide what a figure may say.

The screen that prompted this showed "No agent reaches the reporting threshold"
across every organism at a site with 97 Escherichia coli isolates — correct
behaviour, and useless to a programme that had never been asked what the
threshold should be. These tests are about who may move it, what moving it
leaves behind, and the two numbers it must not be confused with.
"""

from __future__ import annotations

import inspect
import os
import uuid
from datetime import date, timedelta

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from amrss import governance, platform_settings
from amrss.analytics import methodology as methodology_engine
from amrss.api.deps import national_only
from amrss.models import MethodologyVersion, PlatformSetting
from amrss.models.enums import MethodologyComponent, Role
from amrss.security.scope import Principal

DATABASE_URL = os.environ.get("AMRSS_DATABASE_URL")

#: What these tests take as the starting point, stated rather than inherited
#: from the seed, so a future change to the shipped defaults cannot silently
#: invalidate a premise here.
START_REPORTING = 30
START_SMALL_CELL = 5


@pytest.fixture
def db_session() -> Session:
    if not DATABASE_URL:
        pytest.skip("AMRSS_DATABASE_URL is not set; these tests need a live database")
    engine = create_engine(DATABASE_URL)
    try:
        connection = engine.connect()
    except OperationalError as exc:  # pragma: no cover - environment-dependent
        pytest.skip(f"database unreachable: {exc}")
    transaction = connection.begin()
    session = Session(bind=connection, join_transaction_mode="create_savepoint")

    # A known starting state, put back by the rollback. Whatever this database
    # holds for these two components is cleared and replaced with the shipped
    # provisional values, so "it was 30 and now it is 15" is a statement about
    # the code rather than about which seed last ran here.
    session.query(MethodologyVersion).filter(
        MethodologyVersion.component.in_(
            [MethodologyComponent.ANTIBIOGRAM, MethodologyComponent.SUPPRESSION]
        )
    ).delete(synchronize_session=False)
    session.query(PlatformSetting).filter(
        PlatformSetting.key == platform_settings.RESISTANCE_BANDS
    ).delete(synchronize_session=False)
    session.add_all(
        [
            MethodologyVersion(
                component=MethodologyComponent.ANTIBIOGRAM,
                version="0.1-provisional",
                effective_from=date(2020, 1, 1),
                description="Provisional antibiogram rules.",
                parameters={
                    "minimum_isolates": START_REPORTING,
                    "confidence_level": 0.95,
                    "modest_n_ceiling": 100,
                },
                is_provisional=True,
            ),
            MethodologyVersion(
                component=MethodologyComponent.SUPPRESSION,
                version="0.1-provisional",
                effective_from=date(2020, 1, 1),
                description="Provisional suppression rules.",
                parameters={
                    "small_cell_threshold": START_SMALL_CELL,
                    "applies_to": "cross_facility_views",
                },
                is_provisional=True,
            ),
        ]
    )
    session.flush()
    try:
        yield session
    finally:
        session.close()
        transaction.rollback()
        connection.close()


def _principal(role: Role) -> Principal:
    return Principal(
        user_id=uuid.uuid4(),
        email="threshold@example.test",
        full_name="Threshold Tester",
        role=role,
        facility_id=None,
        regional_block_id=None,
    )


def _publish(db, **overrides):
    current = governance.read_thresholds(db)
    kwargs = {
        "reporting": int(current.reporting.value),
        "small_cell": int(current.small_cell.value),
        "reason": "Programme decision at the technical working group.",
        "actor_label": "Dr Addo (national)",
    }
    kwargs.update(overrides)
    return governance.publish_thresholds(db, **kwargs)


class TestReading:
    def test_it_reads_the_three_numbers_the_platform_ships_with(self, db_session):
        current = governance.read_thresholds(db_session)

        assert current.reporting.value == START_REPORTING
        assert current.small_cell.value == START_SMALL_CELL
        assert current.map_minimum.value == 30

    def test_a_seeded_rule_set_is_marked_as_one_nobody_chose(self, db_session):
        # The seeded versions are provisional placeholders pending sign-off.
        # A console that showed them as decisions would be claiming a committee
        # met.
        assert governance.read_thresholds(db_session).reporting.is_default is True


class TestPublishing:
    def test_the_reporting_threshold_moves_and_every_reader_follows(self, db_session):
        _publish(db_session, reporting=15)
        db_session.flush()

        resolved = methodology_engine.resolve(db_session)
        assert resolved.minimum_isolates == 15

    def test_moving_it_publishes_a_version_rather_than_editing_one(self, db_session):
        before = db_session.scalars(
            select(MethodologyVersion).where(
                MethodologyVersion.component == MethodologyComponent.ANTIBIOGRAM
            )
        ).all()
        original = {row.id: dict(row.parameters) for row in before}

        _publish(db_session, reporting=20)
        db_session.flush()

        after = db_session.scalars(
            select(MethodologyVersion).where(
                MethodologyVersion.component == MethodologyComponent.ANTIBIOGRAM
            )
        ).all()
        assert len(after) == len(before) + 1
        # The crux. A figure published last week cites one of these ids, and
        # editing its parameters in place would silently restate what that
        # figure meant.
        for row in after:
            if row.id in original:
                assert dict(row.parameters) == original[row.id]

    def test_the_new_version_records_who_decided_and_why(self, db_session):
        _publish(
            db_session,
            reporting=20,
            reason="Coverage at district level was unusable at 30.",
            actor_label="Dr Addo (national)",
        )
        db_session.flush()

        row = db_session.scalars(
            select(MethodologyVersion)
            .where(MethodologyVersion.component == MethodologyComponent.ANTIBIOGRAM)
            # By version, not by created_at: in one transaction every row
            # carries the same clock, which is the tie the resolver avoids too.
            .order_by(MethodologyVersion.version.desc())
            .limit(1)
        ).first()
        assert row is not None
        assert row.approved_by == "Dr Addo (national)"
        assert row.is_provisional is False
        assert "Coverage at district level was unusable at 30." in row.description
        assert "n≥30" in row.description  # says what it was, not only what it is

    def test_saving_without_editing_publishes_nothing(self, db_session):
        # Otherwise the version history stops being a record of decisions and
        # becomes a record of page visits.
        before = len(db_session.scalars(select(MethodologyVersion)).all())

        change = _publish(db_session)

        assert change.published_versions == []
        assert len(db_session.scalars(select(MethodologyVersion)).all()) == before

    def test_two_changes_on_one_day_both_publish_and_the_later_wins(self, db_session):
        _publish(db_session, reporting=20)
        db_session.flush()
        _publish(db_session, reporting=25)
        db_session.flush()

        versions = db_session.scalars(
            select(MethodologyVersion.version).where(
                MethodologyVersion.component == MethodologyComponent.ANTIBIOGRAM,
                MethodologyVersion.effective_from == date.today(),
            )
        ).all()
        assert len(set(versions)) == 2  # the second did not collide with the first
        assert methodology_engine.resolve(db_session).minimum_isolates == 25

    def test_the_map_threshold_is_reported_but_never_written_here(self, db_session):
        # It lives in ``map.resistance_bands``, which the Settings page owns.
        # Two forms writing one setting row means whichever is saved last
        # silently reverts the other, so this page reads it and links there.
        before = platform_settings.resolve(db_session, platform_settings.RESISTANCE_BANDS)

        _publish(db_session, reporting=20)

        after = platform_settings.resolve(db_session, platform_settings.RESISTANCE_BANDS)
        assert after == before
        assert (
            governance.read_thresholds(db_session).map_minimum.value == before["minimum_isolates"]
        )


class TestTheGuards:
    def test_a_reason_is_required(self, db_session):
        with pytest.raises(governance.ThresholdValidationError, match="Say why"):
            _publish(db_session, reporting=20, reason="  ")

    def test_the_reporting_threshold_cannot_be_driven_to_one(self, db_session):
        with pytest.raises(governance.ThresholdValidationError, match="between"):
            _publish(db_session, reporting=1)

    def test_the_privacy_floor_cannot_be_driven_to_one(self, db_session):
        # At n<1 nothing is ever withheld, and a district cell reading
        # "1 of 1 resistant" names a patient to anyone who knows the ward.
        with pytest.raises(governance.ThresholdValidationError, match="between"):
            _publish(db_session, small_cell=1)

    def test_the_floor_cannot_sit_above_the_reporting_threshold(self, db_session):
        with pytest.raises(governance.ThresholdValidationError, match="cannot sit above"):
            _publish(db_session, reporting=10, small_cell=20)

    def test_lowering_the_privacy_floor_is_allowed_and_says_what_it_costs(self, db_session):
        # Allowed because the programme owns the judgement, and reported
        # because the person making it is moving a patient-safety control, not
        # a statistical one.
        change = _publish(db_session, small_cell=3)

        assert any("identify a patient" in note for note in change.notes)

    def test_raising_the_privacy_floor_is_unremarkable(self, db_session):
        change = _publish(db_session, small_cell=10, reporting=30)

        assert change.notes == []


class TestEveryScreenObeys:
    def test_a_published_threshold_reaches_the_antibiogram_engine(self, db_session):
        _publish(db_session, reporting=5, small_cell=5)
        db_session.flush()

        resolved = methodology_engine.resolve(db_session)
        assert resolved.minimum_isolates == 5
        # The engine reads one resolved set per computation, so the breakdowns,
        # trends, profiles and empiric guidance all read this same number.
        assert resolved.small_cell_threshold == 5

    def test_an_older_scheduled_version_cannot_outrank_today(self, db_session):
        # Releases before this one let a change be dated ahead. One still
        # sitting in the table must not keep governing after a superadmin
        # publishes: the resolver picks the latest start date, so the new rule
        # would be published, reported as published, and have no effect on any
        # screen. Publishing closes it along with everything else.
        db_session.add(
            MethodologyVersion(
                component=MethodologyComponent.ANTIBIOGRAM,
                version="scheduled-by-an-older-release",
                effective_from=date.today() + timedelta(days=7),
                description="Dated ahead before effective dates were withdrawn.",
                parameters={"minimum_isolates": 12, "confidence_level": 0.95},
                is_provisional=False,
            )
        )
        db_session.flush()

        _publish(db_session, reporting=8)
        db_session.flush()

        assert methodology_engine.resolve(db_session).minimum_isolates == 8
        later = methodology_engine.resolve(db_session, as_of=date.today() + timedelta(days=7))
        assert later.minimum_isolates == 8


class TestItAppliesToEveryDate:
    """A threshold is not dated to a period of data.

    What is in force governs every figure the platform holds, whatever period
    the isolates cover and whenever they arrived. The console offered an "in
    force from" box once, and it invited exactly the reading this platform
    cannot support: that a threshold applies to isolates collected after some
    date. No figure here is stored under the rule that was in force when it
    was computed — every screen resolves the rule in force now and recomputes
    from the isolates — so there is nothing for such a date to mean.
    """

    def test_publishing_takes_no_effective_date(self):
        # A guard against the box coming back.
        taken = inspect.signature(governance.publish_thresholds).parameters
        assert "effective_from" not in taken

    def test_it_takes_effect_the_day_it_is_published(self, db_session):
        _publish(db_session, reporting=20)
        db_session.flush()

        published = db_session.scalars(
            select(MethodologyVersion).where(
                MethodologyVersion.component == MethodologyComponent.ANTIBIOGRAM,
                MethodologyVersion.version != "0.1-provisional",
            )
        ).one()
        assert published.effective_from == date.today()
        assert published.effective_until is None

    def test_what_it_replaces_is_closed_rather_than_rewritten(self, db_session):
        # ADR-0003: a figure computed last week is still explained by the rule
        # in force last week. The superseded version keeps its parameters, its
        # description and its start date, and gains an end.
        _publish(db_session, reporting=20)
        db_session.flush()

        replaced = db_session.scalars(
            select(MethodologyVersion).where(
                MethodologyVersion.component == MethodologyComponent.ANTIBIOGRAM,
                MethodologyVersion.version == "0.1-provisional",
            )
        ).one()
        assert replaced.parameters["minimum_isolates"] == START_REPORTING
        assert replaced.effective_from == date(2020, 1, 1)
        assert replaced.effective_until == date.today() - timedelta(days=1)

    def test_it_governs_records_older_than_itself(self, db_session):
        # The rule published today is the one every screen reads, and every
        # screen reads it for the whole accumulated record. Resolving without
        # a date is what the application does: nothing outside quality gating
        # asks the engine what was true on some past day.
        _publish(db_session, reporting=8, small_cell=8)
        db_session.flush()

        resolved = methodology_engine.resolve(db_session)
        assert resolved.minimum_isolates == 8
        assert resolved.small_cell_threshold == 8

    def test_publishing_says_nothing_about_dates(self, db_session):
        change = _publish(db_session, reporting=20)

        assert change.published_versions
        assert change.notes == []


class TestWhoMayMoveThem:
    """National authority only, and not by permission.

    A regional administrator holds ``block:manage`` and administers its own
    region. A threshold is not regional: two regions reporting at different
    thresholds would publish two incomparable antibiograms under one national
    programme, so the gate is the absence of a boundary, not a permission.
    """

    def test_the_superadmin_may(self):
        national = _principal(Role.SUPERADMIN)
        assert national_only(national) is national

    @pytest.mark.parametrize(
        "role",
        [
            Role.REGIONAL_AMR_ADMINISTRATOR,
            Role.DISTRICT_AMR_ADMINISTRATOR,
            Role.FACILITY_ADMINISTRATOR,
            Role.LABORATORY_STAFF,
            Role.CLINICIAN,
        ],
    )
    def test_nobody_else_may(self, role):
        with pytest.raises(HTTPException) as caught:
            national_only(_principal(role))
        assert caught.value.status_code == 403


class TestTheRouteIsReachable:
    """``PUT /settings/{key}`` is a catch-all, and catch-alls eat their siblings.

    FastAPI matches routes in declaration order. When ``/thresholds`` was
    declared after ``/{key}`` the placeholder captured every PUT, and the
    console's publish arrived at the setting handler, which rejected it with a
    422 about a ``value`` field nobody had sent. Nothing in the type system or
    the test suite noticed; the symptom was a form that would not save.
    """

    def test_the_threshold_route_is_declared_before_the_catch_all(self):
        from amrss.api.routers.settings import router

        paths = [getattr(route, "path", "") for route in router.routes]
        assert "/settings/thresholds" in paths
        assert paths.index("/settings/thresholds") < paths.index("/settings/{key}")

    def test_both_methods_are_published_in_the_schema(self):
        from amrss.main import app

        path = app.openapi()["paths"].get("/api/v1/settings/thresholds")
        assert path is not None, "the thresholds route is not in the schema"
        assert set(path) == {"get", "put"}
