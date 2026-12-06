"""Publishing the shipped CLSI table on first start.

Until this existed, nothing ever put a breakpoint table into a live platform.
``/breakpoints/active`` answered with nothing; every measurement read as
pending; and the desktop uploader, which syncs that answer at each sign-in,
wrote the same emptiness over whatever a laboratory had loaded on the bench. A
laboratory loaded its CLSI table every single morning.

The thing to get right is that it happens exactly once. A published
methodology version is cited by every result interpreted under it, so these
cover the "already there" cases as closely as the happy path.

Skipped without a database. Everything runs in a rolled-back transaction.
"""

import os
import uuid
from datetime import date

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from amrss.models import MethodologyVersion, RegionalBlock
from amrss.models.enums import MethodologyComponent
from amrss.seed.breakpoints import (
    SUPPLIED_VERSION,
    seed_national_breakpoints,
    supplied_table_path,
)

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
    # The platform's own table, if this database has one, is out of the way for
    # the duration: these tests are about what happens with and without one,
    # and the rollback puts it back.
    session.query(MethodologyVersion).filter(
        MethodologyVersion.component == MethodologyComponent.AST_BREAKPOINTS
    ).delete()
    session.flush()
    try:
        yield session
    finally:
        session.close()
        transaction.rollback()
        connection.close()


def _published(db: Session) -> list[MethodologyVersion]:
    return list(
        db.scalars(
            select(MethodologyVersion).where(
                MethodologyVersion.component == MethodologyComponent.AST_BREAKPOINTS
            )
        ).all()
    )


def test_the_shipped_table_is_part_of_the_build() -> None:
    path = supplied_table_path()
    assert path is not None, "the CLSI edition must ship, or no platform interprets anything"
    assert path.read_text(encoding="utf-8-sig").startswith("organism_group,")


def test_it_publishes_the_table_when_there_is_none(db: Session) -> None:
    outcome = seed_national_breakpoints(db, commit=False)

    assert outcome.published
    assert outcome.version == SUPPLIED_VERSION
    # The whole point is thresholds, not a shape to fill in.
    assert outcome.criteria > 500, outcome.message

    rows = _published(db)
    assert len(rows) == 1
    assert rows[0].is_provisional is False
    assert len(rows[0].parameters["breakpoints"]) == outcome.criteria


def test_running_it_twice_changes_nothing(db: Session) -> None:
    first = seed_national_breakpoints(db, commit=False)
    assert first.published

    second = seed_national_breakpoints(db, commit=False)
    assert not second.published
    assert "already published" in second.message
    assert len(_published(db)) == 1


def test_the_provisional_placeholder_does_not_count_as_a_table(db: Session) -> None:
    # Every seeded database has this row. It records which standard the
    # programme follows and carries no thresholds at all, so reading it as a
    # published table would mean the real edition was never published
    # anywhere — which is precisely what happened the first time.
    db.add(
        MethodologyVersion(
            component=MethodologyComponent.AST_BREAKPOINTS,
            version="0.1-provisional",
            description="Records the standard, not the numbers",
            effective_from=date(2020, 1, 1),
            regional_block_id=None,
            is_provisional=True,
            parameters={"label": "CLSI M100 (edition as declared per upload batch)"},
        )
    )
    db.flush()

    outcome = seed_national_breakpoints(db, commit=False)

    assert outcome.published, outcome.message
    assert outcome.criteria > 500
    # The placeholder stays: it is cited by figures computed before this.
    assert sorted(row.version for row in _published(db)) == ["0.1-provisional", SUPPLIED_VERSION]


def test_it_never_replaces_an_edition_an_administrator_published(db: Session) -> None:
    # The case that matters on a deploy: the programme has adopted the next
    # edition since, and a container restart must not quietly reinstate the
    # one that shipped with the build.
    db.add(
        MethodologyVersion(
            component=MethodologyComponent.AST_BREAKPOINTS,
            version="CLSI-M100-Ed37",
            description="Adopted by the national programme",
            effective_from=date(2027, 1, 1),
            regional_block_id=None,
            is_provisional=False,
            # A real published edition carries thresholds; the publish path
            # refuses an empty draft.
            parameters={
                "label": "CLSI M100, 37th edition",
                "breakpoints": [{"organism_group": "Enterobacterales", "agent_code": "AMP"}],
            },
        )
    )
    db.flush()

    outcome = seed_national_breakpoints(db, commit=False)

    assert not outcome.published
    assert outcome.version == "CLSI-M100-Ed37"
    assert [row.version for row in _published(db)] == ["CLSI-M100-Ed37"]


def test_a_regional_table_is_not_mistaken_for_the_national_one(db: Session) -> None:
    # A block that has published its own table has not published the
    # programme's, and a facility outside that block would be left with
    # nothing if this confused the two.
    block = RegionalBlock(
        code=f"B{uuid.uuid4().hex[:4]}", name="Block", governing_body="x", status="active"
    )
    db.add(block)
    db.flush()
    db.add(
        MethodologyVersion(
            component=MethodologyComponent.AST_BREAKPOINTS,
            version="block-local",
            description="One block's own table",
            effective_from=date(2026, 6, 1),
            regional_block_id=block.id,
            is_provisional=False,
            parameters={"label": "Block", "breakpoints": []},
        )
    )
    db.flush()

    assert seed_national_breakpoints(db, commit=False).published
    assert sorted(row.version for row in _published(db)) == ["CLSI-M100-Ed36", "block-local"]
