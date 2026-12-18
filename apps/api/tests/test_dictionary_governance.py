"""The canonical dictionary as data a superadmin edits, and an uploader follows.

An uploader that carried its own frozen copy of the dictionary flagged every
code the platform had added since it was built as unknown, and held those
records back as must-fix. The dictionary is now read from the platform, and
national authority edits it — so these tests are about what an edit may not
do: change a code everything refers to, delete an entry history counts by, or
store a code in a case no WHONET file would ever match.
"""

from __future__ import annotations

import os

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from amrss.api.deps import national_only
from amrss.governance import dictionary as governance
from amrss.models import CanonicalAntibiotic, CanonicalOrganism, PlatformField
from amrss.models.enums import Role
from amrss.security.scope import Principal
from amrss.seed import seed_reference_data
from amrss.seed.platform_fields import BUILTIN_FIELDS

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
        engine.dispose()


class TestAddingAnEntry:
    def test_an_organism_is_stored_under_the_code_whonet_writes(self, db: Session) -> None:
        row, change = governance.create_entry(
            db, "organism", {"code": " ZZQ ", "name": "Test organism", "kingdom": "fungi"}
        )
        assert row.code == "zzq"
        assert change.changed == ["created"]
        assert isinstance(row, CanonicalOrganism)
        assert row.kingdom.value == "fungi"

    def test_an_antimicrobial_is_stored_upper_case(self, db: Session) -> None:
        row, _ = governance.create_entry(
            db,
            "antibiotic",
            {"code": "zzq", "name": "Test agent", "antimicrobial_class": "aminoglycoside"},
        )
        assert row.code == "ZZQ"

    def test_a_duplicate_is_refused_with_the_remedy(self, db: Session) -> None:
        governance.create_entry(db, "specimen_type", {"code": "zzq", "name": "Test specimen"})
        with pytest.raises(governance.DictionaryError, match="already has"):
            governance.create_entry(db, "specimen_type", {"code": "ZZQ", "name": "Again"})

    @pytest.mark.parametrize("code", ["", "has space", "x" * 40, "é"])
    def test_an_unusable_code_is_refused(self, db: Session, code: str) -> None:
        with pytest.raises(governance.DictionaryError):
            governance.create_entry(db, "organism", {"code": code, "name": "Test"})

    def test_a_whonet_group_code_is_allowed(self, db: Session) -> None:
        row, _ = governance.create_entry(db, "organism", {"code": "zq-", "name": "Zq species"})
        assert row.code == "zq-"

    def test_an_unknown_class_is_refused(self, db: Session) -> None:
        with pytest.raises(governance.DictionaryError, match="antimicrobial class"):
            governance.create_entry(
                db,
                "antibiotic",
                {"code": "ZZQ", "name": "Test agent", "antimicrobial_class": "magic"},
            )


class TestEditingAnEntry:
    def test_a_name_can_change(self, db: Session) -> None:
        governance.create_entry(db, "organism", {"code": "zzq", "name": "Before"})
        row, change = governance.update_entry(db, "organism", "zzq", {"name": "After"})
        assert row.name == "After"
        assert change.changed == ["name"]

    def test_the_code_cannot(self, db: Session) -> None:
        governance.create_entry(db, "organism", {"code": "zzq", "name": "Test"})
        with pytest.raises(governance.DictionaryError, match="cannot be changed"):
            governance.update_entry(db, "organism", "zzq", {"code": "zzr"})

    def test_nothing_sent_is_nothing_changed(self, db: Session) -> None:
        governance.create_entry(db, "organism", {"code": "zzq", "name": "Test"})
        _, change = governance.update_entry(db, "organism", "zzq", {})
        assert change.changed == []

    def test_an_absent_entry_is_not_found(self, db: Session) -> None:
        with pytest.raises(governance.DictionaryNotFoundError):
            governance.update_entry(db, "organism", "nope-nope", {"name": "x"})


class TestRemovingAnEntry:
    def test_removal_retires_and_keeps_the_row(self, db: Session) -> None:
        governance.create_entry(db, "organism", {"code": "zzq", "name": "Test"})
        row, change = governance.retire_entry(db, "organism", "zzq")
        assert row.is_active is False
        assert change.changed == ["is_active"]
        assert (
            db.scalar(select(CanonicalOrganism).where(CanonicalOrganism.code == "zzq")) is not None
        )

    def test_retiring_twice_changes_nothing(self, db: Session) -> None:
        governance.create_entry(db, "organism", {"code": "zzq", "name": "Test"})
        governance.retire_entry(db, "organism", "zzq")
        _, change = governance.retire_entry(db, "organism", "zzq")
        assert change.changed == []

    def test_restoring_is_an_edit(self, db: Session) -> None:
        governance.create_entry(db, "organism", {"code": "zzq", "name": "Test"})
        governance.retire_entry(db, "organism", "zzq")
        row, _ = governance.update_entry(db, "organism", "zzq", {"is_active": True})
        assert row.is_active is True


class TestTheVersion:
    def test_it_moves_when_the_dictionary_does(self, db: Session) -> None:
        before = governance.dictionary_version(db)
        governance.create_entry(db, "organism", {"code": "zzq", "name": "Test"})
        assert governance.dictionary_version(db) != before


class TestTheSeedLeavesEditsAlone:
    def test_a_renamed_entry_survives_a_reseed(self, db: Session) -> None:
        seed_reference_data(db)
        governance.update_entry(db, "antibiotic", "AMP", {"name": "Ampicillin (national name)"})
        seed_reference_data(db)
        row = db.scalar(select(CanonicalAntibiotic).where(CanonicalAntibiotic.code == "AMP"))
        assert row is not None
        assert row.name == "Ampicillin (national name)"


class TestTheDefaultWhonetFile:
    def test_its_two_missing_agents_are_seeded(self, db: Session) -> None:
        seed_reference_data(db)
        codes = set(db.scalars(select(CanonicalAntibiotic.code)))
        assert {"AXS", "GEH"} <= codes

    def test_care_setting_ships_optional(self) -> None:
        seed = next(field for field in BUILTIN_FIELDS if field.key == "careSetting")
        assert seed.required is False
        assert seed.essential is False

    def test_the_migration_relaxed_an_existing_registry(self, db: Session) -> None:
        row = db.scalar(select(PlatformField).where(PlatformField.key == "careSetting"))
        if row is None:
            pytest.skip("registry not seeded in this database")
        assert row.is_required is False


class TestOnlyNationalAuthorityWrites:
    def test_a_regional_administrator_is_refused(self) -> None:
        regional = Principal(
            user_id=None,
            email="r@test.example",
            full_name="Regional",
            role=Role.REGIONAL_AMR_ADMINISTRATOR,
            facility_id=None,
            regional_block_id=__import__("uuid").uuid4(),
        )
        with pytest.raises(HTTPException) as caught:
            national_only(regional)
        assert caught.value.status_code == 403
