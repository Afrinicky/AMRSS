"""The values an administrator changes without a deployment.

Three properties matter here and only one of them is about storage.

**A deployment that has never opened the settings page must work.** Every
setting resolves to a real default, so the map colours itself on day one. A
system that refused to draw until somebody configured it would read as broken
rather than unconfigured.

**A bad value must be refused with a sentence, not a stack trace.** These are
typed into a form by a programme officer, and "The amber threshold must be
below the red threshold" is the difference between a fixable mistake and a
support call.

**National means national.** The bands are the map's legend; a region that
could move them would make two identically coloured pins mean different
things, and nobody looking at the map could tell. The scope column exists in
the table, and nothing is allowed to write to it yet — tested, because a
"not yet" that nothing enforces is just an oversight with a comment.
"""

import os
import uuid
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from amrss import platform_settings
from amrss.api.routers import settings as settings_router
from amrss.models import AppUser, CanonicalOrganism, PlatformSetting, RegionalBlock
from amrss.models.enums import Role
from amrss.platform_settings import ALERT_PHENOTYPES, RESISTANCE_BANDS, InvalidSettingError
from amrss.security.passwords import hash_password
from amrss.security.scope import Principal, principal_from_user
from amrss.seed import seed_reference_data

DATABASE_URL = os.environ.get("AMRSS_DATABASE_URL")


# ---------------------------------------------------------------------------
# Validation, which needs no database
# ---------------------------------------------------------------------------


def test_every_setting_ships_a_working_default() -> None:
    """Not a null, not a sentinel. A deployment nobody has configured draws the
    same map as one somebody has."""
    for key, setting in platform_settings.REGISTRY.items():
        assert setting.default, key
        # And the default must itself pass validation, or the first save of an
        # untouched value would be refused.
        assert platform_settings.validate(key, setting.default) == setting.default


def test_a_value_is_coerced_rather_than_insisted_upon() -> None:
    """A form posts strings. Refusing "20" because it is not 20 would be
    correct and useless."""
    stored = platform_settings.validate(RESISTANCE_BANDS, {"amber_at": "20", "red_at": "40"})
    assert stored["amber_at"] == 20.0


def test_unknown_members_are_dropped_rather_than_refused() -> None:
    """A console one version behind posts back a payload it read from a newer
    server. Refusing it would break every open tab on an upgrade."""
    stored = platform_settings.validate(
        RESISTANCE_BANDS, {"amber_at": 10, "red_at": 20, "from_the_future": True}
    )
    assert "from_the_future" not in stored


def test_an_empty_amber_band_is_refused() -> None:
    """Amber at or above red leaves no amber band, so a facility jumps green to
    red and the legend stops explaining the map."""
    with pytest.raises(InvalidSettingError, match="below the red threshold"):
        platform_settings.validate(RESISTANCE_BANDS, {"amber_at": 40, "red_at": 40})


@pytest.mark.parametrize("value", [{"amber_at": -1, "red_at": 40}, {"amber_at": 1, "red_at": 101}])
def test_a_threshold_outside_nought_to_a_hundred_is_refused(value: dict) -> None:
    with pytest.raises(InvalidSettingError):
        platform_settings.validate(RESISTANCE_BANDS, value)


def test_a_threshold_that_is_not_a_number_is_refused_in_words() -> None:
    with pytest.raises(InvalidSettingError, match="must be a number"):
        platform_settings.validate(RESISTANCE_BANDS, {"amber_at": "about twenty", "red_at": 40})


def test_phenotype_codes_are_normalised_and_deduplicated() -> None:
    stored = platform_settings.validate(
        ALERT_PHENOTYPES, {"codes": [" cre_screen ", "CRE_SCREEN", "mrsa_screen", ""]}
    )
    assert stored["codes"] == ["CRE_SCREEN", "MRSA_SCREEN"]


def test_an_undeclared_setting_cannot_be_written() -> None:
    """The registry is what stops the table becoming a junk drawer that
    different parts of the system write different spellings into."""
    with pytest.raises(InvalidSettingError, match="no setting called"):
        platform_settings.validate("map.nonsense", {})


# ---------------------------------------------------------------------------
# Storage and resolution
# ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def connection():
    if not DATABASE_URL:
        pytest.skip("AMRSS_DATABASE_URL is not set; settings storage needs a live database")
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
        seed_reference_data(session)
        yield session
    finally:
        session.close()


@pytest.fixture(scope="module")
def block(db: Session) -> RegionalBlock:
    row = RegionalBlock(code="SET", name="Settings Block", governing_body="Test", status="active")
    db.add(row)
    db.flush()
    return row


def request() -> Any:
    """The two fields ``client_context`` reads off a request, and nothing else.

    A real Starlette request would need a scope dict, an ASGI app and a
    receive channel to tell these handlers apart from each other, which is
    three moving parts in service of recording "no IP address".
    """
    return SimpleNamespace(headers={}, client=None)


def account(db: Session, role: Role, block_id: uuid.UUID | None = None) -> Principal:
    user = AppUser(
        email=f"{role.value}.{uuid.uuid4().hex[:6]}@settings.test",
        full_name=f"{role.value} tester",
        password_hash=hash_password("Irrelevant!2026"),
        role=role,
        regional_block_id=block_id,
        is_active=True,
    )
    db.add(user)
    db.flush()
    return principal_from_user(user)


def test_an_unset_setting_resolves_to_its_default(db: Session) -> None:
    assert platform_settings.resolve(db, RESISTANCE_BANDS) == {
        "amber_at": 20.0,
        "red_at": 40.0,
        "minimum_isolates": 30,
    }


def test_saving_reports_the_value_that_was_in_force_not_the_row(db: Session) -> None:
    """The first edit is almost always against no row at all. An audit entry
    reading "before: nothing" would be true about the table and useless to
    whoever reads the trail."""
    principal = account(db, Role.SUPERADMIN)
    before, after = platform_settings.save(
        db,
        RESISTANCE_BANDS,
        {"amber_at": 12, "red_at": 30},
        actor_id=principal.user_id,
        actor_label=principal.label,
    )
    assert before["amber_at"] == 20.0  # the default, not null
    assert after["amber_at"] == 12.0


def test_saving_twice_updates_one_row_rather_than_adding_another(db: Session) -> None:
    principal = account(db, Role.SUPERADMIN)
    for amber in (11, 13):
        platform_settings.save(
            db,
            RESISTANCE_BANDS,
            {"amber_at": amber, "red_at": 30},
            actor_id=principal.user_id,
            actor_label=principal.label,
        )
    rows = db.scalars(
        select(PlatformSetting).where(
            PlatformSetting.key == RESISTANCE_BANDS,
            PlatformSetting.regional_block_id.is_(None),
        )
    ).all()
    assert len(rows) == 1
    assert rows[0].value["amber_at"] == 13.0


def test_a_block_override_falls_back_member_by_member(db: Session, block: RegionalBlock) -> None:
    """Partial overrides are the normal case. A block that wanted a different
    red threshold should not have to restate the minimum isolate count — and
    must not silently revert to the shipped default for it."""
    principal = account(db, Role.SUPERADMIN)
    platform_settings.save(
        db,
        RESISTANCE_BANDS,
        {"amber_at": 18, "red_at": 36, "minimum_isolates": 50},
        actor_id=principal.user_id,
        actor_label=principal.label,
    )
    # Written directly: no endpoint offers this yet, which is the point of the
    # test below.
    db.add(
        PlatformSetting(key=RESISTANCE_BANDS, regional_block_id=block.id, value={"red_at": 60.0})
    )
    db.flush()

    resolved = platform_settings.resolve(db, RESISTANCE_BANDS, block.id)
    assert resolved["red_at"] == 60.0  # the block's own
    assert resolved["amber_at"] == 18.0  # the national value, not the shipped default
    assert resolved["minimum_isolates"] == 50  # likewise

    # And the national view is unaffected by the block's row.
    assert platform_settings.resolve(db, RESISTANCE_BANDS)["red_at"] == 36.0


# ---------------------------------------------------------------------------
# Who may change what
# ---------------------------------------------------------------------------


def test_a_regional_administrator_may_read_the_bands(db: Session, block: RegionalBlock) -> None:
    """The bands are the legend. Hiding them behind an administrative
    permission would make the colours unreadable for the people the map is
    for."""
    principal = account(db, Role.REGIONAL_AMR_ADMINISTRATOR, block.id)
    response = settings_router.read_settings(db, principal)
    assert {s.key for s in response.settings} == set(platform_settings.REGISTRY)
    assert response.can_edit is False


def test_a_clinician_may_read_the_bands(db: Session, block: RegionalBlock) -> None:
    principal = account(db, Role.CLINICIAN, block.id)
    assert settings_router.read_settings(db, principal).can_edit is False


def test_the_settings_endpoint_offers_no_way_to_write_a_block_scoped_row() -> None:
    """A deliberate "not yet", enforced rather than merely commented.

    The store takes a ``block_id``; no route passes one. If a future change
    adds a regional override it should be a considered decision with its own
    permission, not something that arrives because a parameter was threaded
    through.
    """
    import inspect

    source = inspect.getsource(settings_router)
    assert "block_id=" not in source


def test_the_watch_list_leads_with_the_hardest_decisions(db: Session) -> None:
    """Critical first, then high, then medium, then everything else. An
    administrator scanning for something to remove should meet
    carbapenem-resistant Enterobacterales before a commensal."""
    principal = account(db, Role.SUPERADMIN)
    listed = settings_router.read_watch_list(db, principal).organisms
    rank = {"critical": 0, "high": 1, "medium": 2, None: 3}
    seen = [rank[o.tier] for o in listed]
    assert seen == sorted(seen)


def test_a_tier_carries_the_list_it_came_from(db: Session) -> None:
    """An unattributed priority ranking is one nobody can check or argue
    with."""
    principal = account(db, Role.SUPERADMIN)
    for organism in settings_router.read_watch_list(db, principal).organisms:
        assert (organism.tier is None) == (organism.source is None), organism.code
        if organism.source:
            assert "WHO" in organism.source


def test_replacing_the_watch_list_is_refused_without_alert_configure(db: Session) -> None:
    """National authority is necessary and not sufficient: the list drives
    below-threshold alerting as well as the map.

    A clinician stands for the read-only case here. It is a role that can see
    the alerting the list drives and holds nothing that configures it, which is
    the shape this guard exists for.
    """

    principal = account(db, Role.CLINICIAN)
    with pytest.raises(HTTPException) as refusal:
        settings_router.write_watch_list(
            request(), db, principal, settings_router.WatchListUpdate(organism_ids=[])
        )
    assert refusal.value.status_code == 403


def test_an_organism_that_is_not_in_the_dictionary_is_refused(db: Session) -> None:

    principal = account(db, Role.SUPERADMIN)
    with pytest.raises(HTTPException) as refusal:
        settings_router.write_watch_list(
            request(), db, principal, settings_router.WatchListUpdate(organism_ids=[uuid.uuid4()])
        )
    assert refusal.value.status_code == 404


def test_the_watch_list_round_trips(db: Session) -> None:

    principal = account(db, Role.SUPERADMIN)
    keep = db.scalars(
        select(CanonicalOrganism).where(CanonicalOrganism.code.in_(["eco", "kpn"]))
    ).all()
    response = settings_router.write_watch_list(
        request(), db, principal, settings_router.WatchListUpdate(organism_ids=[o.id for o in keep])
    )
    watched = {o.code for o in response.organisms if o.is_watched}
    assert watched == {"eco", "kpn"}
