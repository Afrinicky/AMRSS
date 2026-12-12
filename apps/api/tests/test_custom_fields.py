"""Values for programme-defined headers, from payload to row.

The registry lets a superadmin declare a header. These are the tests that
declaring one did not open a side door into the isolate table: a value is
stored because its header exists, is in use, and was marked for transmission,
and a payload that claims otherwise is refused rather than quietly trimmed.

Refused and not trimmed is the point of most of this file. A laboratory told
"accepted" while a field it believes it is reporting goes nowhere would find
out months later, from an analysis that has no data in it.

Skipped without a database, like the other integration checks. Everything runs
in a rolled-back transaction.
"""

import hashlib
import json
import os
import uuid
from datetime import UTC, date, datetime, timedelta

import pytest
from pydantic import ValidationError
from sqlalchemy import create_engine, select, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from amrss.governance import fields as governance
from amrss.ingestion import service
from amrss.ingestion.payload import UploadPayload
from amrss.models import (
    CanonicalAntibiotic,
    CanonicalOrganism,
    CanonicalSpecimenType,
    District,
    Facility,
    Isolate,
    IsolateFieldValue,
    RegionalBlock,
)
from amrss.models.enums import (
    AntimicrobialClass,
    FieldGroup,
    FieldTransmission,
    FieldType,
    OrganismKingdom,
    Role,
)
from amrss.security.scope import Principal
from amrss.seed.platform_fields import seed_platform_fields

DATABASE_URL = os.environ.get("AMRSS_DATABASE_URL")
TODAY = date(2026, 8, 8)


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
    session.execute(text("DELETE FROM platform_field"))
    seed_platform_fields(session, commit=False)
    session.flush()
    try:
        yield session
    finally:
        session.close()
        transaction.rollback()
        connection.close()


def _dictionary(db: Session) -> None:
    """The three canonical entries the payload names.

    An isolate whose organism or specimen type is unmapped is not persisted —
    correctly, since it has nothing to aggregate against — so without these the
    tests below would pass for the wrong reason: no row, and therefore no
    custom value either.
    """
    if db.execute(select(CanonicalOrganism).where(CanonicalOrganism.code == "eco")).first():
        return
    db.add_all(
        [
            CanonicalOrganism(code="eco", name="E. coli", kingdom=OrganismKingdom.BACTERIA),
            CanonicalSpecimenType(code="ur", name="Urine", infection_site="urine"),
            CanonicalAntibiotic(
                code="CIP",
                name="Ciprofloxacin",
                antimicrobial_class=AntimicrobialClass.FLUOROQUINOLONE,
                target_kingdom=OrganismKingdom.BACTERIA,
            ),
        ]
    )
    db.flush()


def _facility(db: Session) -> Facility:
    _dictionary(db)
    suffix = uuid.uuid4().hex[:8]
    block = RegionalBlock(code=f"B{suffix[:4]}", name="Block", governing_body="x", status="active")
    db.add(block)
    db.flush()
    district = District(regional_block_id=block.id, name=f"D-{suffix}")
    db.add(district)
    db.flush()
    facility = Facility(district_id=district.id, code=f"F-{suffix}", name="Lab")
    db.add(facility)
    db.flush()
    return facility


def _principal(facility: Facility) -> Principal:
    return Principal(
        user_id=None,
        email="lab@test.example",
        full_name="Lab User",
        role=Role.LABORATORY_STAFF,
        facility_id=facility.id,
        regional_block_id=None,
    )


def _header(
    db: Session,
    label: str,
    *,
    transmission: FieldTransmission = FieldTransmission.SURVEILLANCE,
) -> str:
    row, _ = governance.create_field(
        db,
        label=label,
        description="",
        group=FieldGroup.SPECIMEN,
        data_type=FieldType.TEXT,
        transmission=transmission,
        actor_label="Test Superadmin <super@test.example>",
    )
    db.flush()
    return row.key


def _payload(facility: Facility, custom: dict[str, str] | None = None) -> UploadPayload:
    isolate: dict[str, object] = {
        "source_record_hash": hashlib.sha256(uuid.uuid4().bytes).hexdigest(),
        "patient_linkage_key": hashlib.sha256(b"p-1").hexdigest(),
        "specimen_date": TODAY.isoformat(),
        "age_band": "15-44",
        "sex": "female",
        "care_setting": "OPD",
        "organism_code": "eco",
        "organism_kingdom": OrganismKingdom.BACTERIA.value,
        "specimen_type_code": "ur",
        "ast_results": [{"antibiotic_code": "CIP", "result": "R"}],
    }
    if custom is not None:
        isolate["custom_fields"] = custom
    document = {
        "payload_version": "1.0",
        "uploader_version": "0.5.4",
        "facility_code": facility.code,
        "generated_at": datetime.now(UTC).isoformat(),
        "coverage_start": (TODAY - timedelta(days=7)).isoformat(),
        "coverage_end": TODAY.isoformat(),
        "isolates": [isolate],
    }
    return UploadPayload.model_validate(json.loads(json.dumps(document)))


def _send(db: Session, facility: Facility, payload: UploadPayload):
    return service.ingest(
        db,
        facility=facility,
        payload=payload,
        raw_bytes=1024,
        checksum=hashlib.sha256(uuid.uuid4().bytes).hexdigest(),
        principal=_principal(facility),
    )


def _values(db: Session, facility: Facility) -> list[IsolateFieldValue]:
    isolates = select(Isolate.id).where(Isolate.facility_id == facility.id).scalar_subquery()
    return list(
        db.execute(
            select(IsolateFieldValue).where(IsolateFieldValue.isolate_id.in_(isolates))
        ).scalars()
    )


class TestTheShapeOfAKey:
    """Settled by the schema alone, before the registry is consulted."""

    def test_a_built_in_field_cannot_be_addressed_as_a_custom_one(self) -> None:
        with pytest.raises(ValidationError):
            UploadPayload.model_validate(
                json.loads(
                    json.dumps(
                        {
                            "payload_version": "1.0",
                            "uploader_version": "0.5.4",
                            "facility_code": "F-1",
                            "generated_at": datetime.now(UTC).isoformat(),
                            "coverage_start": TODAY.isoformat(),
                            "coverage_end": TODAY.isoformat(),
                            "isolates": [
                                {
                                    "source_record_hash": "a" * 64,
                                    "patient_linkage_key": "b" * 64,
                                    "specimen_date": TODAY.isoformat(),
                                    "age_band": "15-44",
                                    "sex": "female",
                                    "care_setting": "OPD",
                                    "organism_code": "eco",
                                    "organism_kingdom": "bacteria",
                                    "specimen_type_code": "ur",
                                    "custom_fields": {"sex": "female"},
                                }
                            ],
                        }
                    )
                )
            )

    def test_an_unexpected_member_is_still_refused(self) -> None:
        # The property custom_fields must not have weakened: everything else
        # about an isolate is still a closed set.
        facility_free = {
            "payload_version": "1.0",
            "uploader_version": "0.5.4",
            "facility_code": "F-1",
            "generated_at": datetime.now(UTC).isoformat(),
            "coverage_start": TODAY.isoformat(),
            "coverage_end": TODAY.isoformat(),
            "isolates": [
                {
                    "source_record_hash": "a" * 64,
                    "patient_linkage_key": "b" * 64,
                    "specimen_date": TODAY.isoformat(),
                    "age_band": "15-44",
                    "sex": "female",
                    "care_setting": "OPD",
                    "organism_code": "eco",
                    "organism_kingdom": "bacteria",
                    "specimen_type_code": "ur",
                    "patient_name": "Ama Mensah",
                }
            ],
        }
        with pytest.raises(ValidationError):
            UploadPayload.model_validate(json.loads(json.dumps(facility_free)))


class TestWhatIsStored:
    def test_a_transmitted_header_carries_its_value_onto_the_isolate(self, db: Session) -> None:
        facility = _facility(db)
        key = _header(db, "Specimen volume")

        result = _send(db, facility, _payload(facility, {key: "4 mL"}))

        assert result.isolates_accepted == 1
        values = _values(db, facility)
        assert len(values) == 1
        assert values[0].value == "4 mL"

    def test_a_payload_carrying_none_stores_none(self, db: Session) -> None:
        facility = _facility(db)
        _header(db, "Specimen volume")

        _send(db, facility, _payload(facility))

        assert _values(db, facility) == []

    def test_a_blank_value_is_not_stored_as_an_empty_row(self, db: Session) -> None:
        facility = _facility(db)
        key = _header(db, "Specimen volume")

        _send(db, facility, _payload(facility, {key: "   "}))

        assert _values(db, facility) == []

    def test_two_headers_on_one_isolate_are_both_kept(self, db: Session) -> None:
        facility = _facility(db)
        first = _header(db, "Specimen volume")
        second = _header(db, "Collection method")

        _send(db, facility, _payload(facility, {first: "4 mL", second: "midstream"}))

        assert sorted(value.value for value in _values(db, facility)) == ["4 mL", "midstream"]


class TestWhatIsRefused:
    def test_a_key_the_registry_does_not_hold(self, db: Session) -> None:
        facility = _facility(db)

        with pytest.raises(service.IngestionError, match="not a data header"):
            _send(db, facility, _payload(facility, {"custom_inventedByTheClient": "x"}))

    def test_a_header_held_at_the_laboratory(self, db: Session) -> None:
        facility = _facility(db)
        key = _header(db, "Requesting doctor", transmission=FieldTransmission.LOCAL)

        with pytest.raises(service.IngestionError, match="held at the laboratory"):
            _send(db, facility, _payload(facility, {key: "Dr Mensah"}))

    def test_a_retired_header(self, db: Session) -> None:
        facility = _facility(db)
        key = _header(db, "Specimen volume")
        governance.update_field(db, key, is_active=False, actor_label="Test <t@test.example>")
        db.flush()

        with pytest.raises(service.IngestionError, match="retired"):
            _send(db, facility, _payload(facility, {key: "4 mL"}))

    def test_a_refusal_stages_nothing(self, db: Session) -> None:
        """The refusal happens before a batch record exists.

        A staged batch for a payload nobody can act on would sit in a review
        queue forever; the uploader is told what is wrong instead.
        """
        facility = _facility(db)

        with pytest.raises(service.IngestionError):
            _send(db, facility, _payload(facility, {"custom_notAHeader": "x"}))

        assert db.execute(select(Isolate).where(Isolate.facility_id == facility.id)).first() is None

    def test_more_values_than_one_record_may_carry(self, db: Session) -> None:
        facility = _facility(db)
        crowd = {f"custom_field{index}": "x" for index in range(40)}

        with pytest.raises(ValidationError, match="at most"):
            _payload(facility, crowd)

    def test_a_value_longer_than_the_column(self, db: Session) -> None:
        facility = _facility(db)

        with pytest.raises(ValidationError, match="longer than"):
            _payload(facility, {"custom_note": "x" * 600})


class TestTheRegistryIsTheGate:
    def test_only_transmitted_headers_are_offered_to_the_reader(self, db: Session) -> None:
        local = _header(db, "Requesting doctor", transmission=FieldTransmission.LOCAL)
        sent = _header(db, "Specimen volume")

        allowed = service.transmissible_fields(db)

        assert sent in allowed
        assert local not in allowed

    def test_no_built_in_header_is_offered(self, db: Session) -> None:
        # Built-ins have their own payload members; a second route to them would
        # be a second place for the same field to disagree with itself.
        allowed = service.transmissible_fields(db)
        assert all(not field.is_builtin for field in allowed.values())
