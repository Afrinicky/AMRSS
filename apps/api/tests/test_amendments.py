"""A result corrected at the bench, and what the platform does with it.

Until these existed, a record was identified by its source hash and a second
arrival of the same hash was skipped. That is right for a retransmission and
wrong for a correction: the hash covers which bench result this is, not what
it says, so a laboratory that fixed a susceptibility reading in WHONET had no
way to make the national figure agree with its own bench book.

What is asserted here is that a correction replaces rather than overwrites.
The row the platform held is kept and marked, the correction is inserted
beside it as the next revision, and every aggregate sees the second and not
the first. A figure that changed has to be traceable to the correction that
changed it, which is impossible if the old value is gone.

Skipped without a database, like the other integration checks. Everything
runs in a rolled-back transaction.
"""

import hashlib
import json
import os
import uuid
from datetime import UTC, date, datetime, timedelta

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from amrss.analytics.query import (
    SurveillanceFilter,
    data_version,
    invalidate_record_cache,
    load_isolates,
)
from amrss.ingestion import service
from amrss.ingestion.payload import UploadPayload
from amrss.models import (
    AstResult,
    CanonicalAntibiotic,
    CanonicalOrganism,
    CanonicalSpecimenType,
    District,
    Facility,
    Isolate,
    RegionalBlock,
    UploadBatch,
)
from amrss.models.enums import (
    AntimicrobialClass,
    BatchStatus,
    FacilityStatus,
    OrganismKingdom,
    Role,
)
from amrss.security.scope import Principal

DATABASE_URL = os.environ.get("AMRSS_DATABASE_URL")
TODAY = date(2026, 8, 8)
RECORD = hashlib.sha256(b"one-bench-result").hexdigest()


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
    invalidate_record_cache()
    try:
        yield session
    finally:
        session.close()
        transaction.rollback()
        connection.close()


def _dictionary(db: Session) -> None:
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
    facility = Facility(
        district_id=district.id,
        code=f"F-{suffix}",
        name="Lab",
        status=FacilityStatus.ACTIVE,
    )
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


def _payload(
    facility: Facility,
    *,
    result: str,
    content: str,
    amends: bool = False,
    record_hash: str = RECORD,
) -> UploadPayload:
    document = {
        "payload_version": "1.0",
        "uploader_version": "0.5.4",
        "facility_code": facility.code,
        "generated_at": datetime.now(UTC).isoformat(),
        "coverage_start": (TODAY - timedelta(days=7)).isoformat(),
        "coverage_end": TODAY.isoformat(),
        "isolates": [
            {
                "source_record_hash": record_hash,
                "content_hash": hashlib.sha256(content.encode()).hexdigest(),
                "amends_previous": amends,
                "patient_linkage_key": hashlib.sha256(b"p-1").hexdigest(),
                "specimen_date": TODAY.isoformat(),
                "age_band": "25-29",
                "sex": "female",
                "care_setting": "OPD",
                "organism_code": "eco",
                "organism_kingdom": OrganismKingdom.BACTERIA.value,
                "specimen_type_code": "ur",
                "ast_results": [{"antibiotic_code": "CIP", "result": result}],
            }
        ],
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


def _accept_every_batch(db: Session, facility: Facility) -> None:
    """QC holds a first batch for review; analysis only sees accepted ones."""
    for batch in db.execute(
        select(UploadBatch).where(UploadBatch.facility_id == facility.id)
    ).scalars():
        batch.status = BatchStatus.ACCEPTED
    db.flush()


def _rows(db: Session, facility: Facility) -> list[Isolate]:
    return list(
        db.execute(
            select(Isolate).where(Isolate.facility_id == facility.id).order_by(Isolate.revision)
        ).scalars()
    )


def _cip(db: Session) -> CanonicalAntibiotic:
    return db.execute(
        select(CanonicalAntibiotic).where(CanonicalAntibiotic.code == "CIP")
    ).scalar_one()


def _reading(db: Session, isolate: Isolate) -> str:
    result = db.execute(select(AstResult).where(AstResult.isolate_id == isolate.id)).scalar_one()
    return result.result.value


class TestACorrectionReplaces:
    def test_the_correction_is_stored_as_the_next_revision(self, db: Session) -> None:
        facility = _facility(db)
        _send(db, facility, _payload(facility, result="R", content="v1"))
        _send(db, facility, _payload(facility, result="S", content="v2", amends=True))

        rows = _rows(db, facility)
        assert [row.revision for row in rows] == [1, 2]
        assert _reading(db, rows[0]) == "R"
        assert _reading(db, rows[1]) == "S"

    def test_the_row_it_replaces_is_kept_and_points_at_it(self, db: Session) -> None:
        facility = _facility(db)
        _send(db, facility, _payload(facility, result="R", content="v1"))
        _send(db, facility, _payload(facility, result="S", content="v2", amends=True))

        first, second = _rows(db, facility)
        assert first.superseded_at is not None
        assert first.superseded_by_id == second.id
        assert second.superseded_at is None

    def test_a_second_correction_builds_on_the_first(self, db: Session) -> None:
        facility = _facility(db)
        _send(db, facility, _payload(facility, result="R", content="v1"))
        _send(db, facility, _payload(facility, result="S", content="v2", amends=True))
        _send(db, facility, _payload(facility, result="I", content="v3", amends=True))

        rows = _rows(db, facility)
        assert [row.revision for row in rows] == [1, 2, 3]
        assert [row.superseded_at is None for row in rows] == [False, False, True]

    def test_the_batch_counts_the_correction_as_accepted(self, db: Session) -> None:
        facility = _facility(db)
        _send(db, facility, _payload(facility, result="R", content="v1"))
        outcome = _send(db, facility, _payload(facility, result="S", content="v2", amends=True))

        assert outcome.isolates_accepted == 1

    def test_it_is_reported_as_an_amendment_not_a_duplicate(self, db: Session) -> None:
        facility = _facility(db)
        _send(db, facility, _payload(facility, result="R", content="v1"))
        outcome = _send(db, facility, _payload(facility, result="S", content="v2", amends=True))

        codes = {finding.code for finding in outcome.findings}
        assert "RECORD_AMENDED" in codes
        assert "RECORD_ALREADY_ACCEPTED" not in codes


class TestWhatIsNotACorrection:
    def test_the_same_record_unchanged_is_still_skipped(self, db: Session) -> None:
        facility = _facility(db)
        _send(db, facility, _payload(facility, result="R", content="v1"))
        outcome = _send(db, facility, _payload(facility, result="R", content="v1"))

        assert outcome.isolates_accepted == 0
        assert len(_rows(db, facility)) == 1

    def test_a_resend_declared_as_an_amendment_but_identical_is_skipped(self, db: Session) -> None:
        # The client said "correction"; the content says otherwise, and the
        # content is what decides. Writing a revision here would inflate the
        # history of a record nobody touched.
        facility = _facility(db)
        _send(db, facility, _payload(facility, result="R", content="v1"))
        outcome = _send(db, facility, _payload(facility, result="R", content="v1", amends=True))

        assert outcome.isolates_accepted == 0
        assert len(_rows(db, facility)) == 1

    def test_an_amendment_to_a_record_never_held_is_taken_as_new(self, db: Session) -> None:
        facility = _facility(db)
        outcome = _send(db, facility, _payload(facility, result="S", content="v2", amends=True))

        rows = _rows(db, facility)
        assert outcome.isolates_accepted == 1
        assert [row.revision for row in rows] == [1]
        assert rows[0].superseded_at is None


class TestWhatTheFiguresSee:
    def test_only_the_current_revision_is_analysed(self, db: Session) -> None:
        facility = _facility(db)
        _send(db, facility, _payload(facility, result="R", content="v1"))
        _send(db, facility, _payload(facility, result="S", content="v2", amends=True))
        _accept_every_batch(db, facility)

        records = load_isolates(db, SurveillanceFilter(facility_ids=[facility.id]))
        assert len(records) == 1
        assert records[0].results[_cip(db).id].value == "S"

    def test_before_the_correction_the_first_reading_is_what_is_analysed(self, db: Session) -> None:
        facility = _facility(db)
        _send(db, facility, _payload(facility, result="R", content="v1"))
        _accept_every_batch(db, facility)

        records = load_isolates(db, SurveillanceFilter(facility_ids=[facility.id]))
        assert len(records) == 1
        assert records[0].results[_cip(db).id].value == "R"


class TestTheDatabaseEnforcesIt:
    def test_two_current_revisions_of_one_record_cannot_coexist(self, db: Session) -> None:
        facility = _facility(db)
        _send(db, facility, _payload(facility, result="R", content="v1"))
        db.flush()

        held = db.execute(select(Isolate).where(Isolate.facility_id == facility.id)).scalar_one()
        db.add(
            Isolate(
                facility_id=facility.id,
                upload_batch_id=held.upload_batch_id,
                specimen_date=TODAY,
                specimen_iso_year=TODAY.isocalendar()[0],
                specimen_iso_week=TODAY.isocalendar()[1],
                age_band=held.age_band,
                sex=held.sex,
                care_setting=held.care_setting,
                canonical_specimen_type_id=held.canonical_specimen_type_id,
                canonical_organism_id=held.canonical_organism_id,
                organism_kingdom=held.organism_kingdom,
                patient_linkage_key=held.patient_linkage_key,
                source_record_hash=held.source_record_hash,
                revision=2,
            )
        )
        with pytest.raises(Exception):  # noqa: B017 - the driver's IntegrityError
            db.flush()
        db.rollback()

    def test_the_index_allows_a_superseded_row_beside_its_successor(self, db: Session) -> None:
        facility = _facility(db)
        _send(db, facility, _payload(facility, result="R", content="v1"))
        _send(db, facility, _payload(facility, result="S", content="v2", amends=True))
        db.flush()

        current = db.execute(
            select(Isolate).where(
                Isolate.facility_id == facility.id, Isolate.superseded_at.is_(None)
            )
        ).scalars()
        assert len(list(current)) == 1


def _set_status(db: Session, outcome, status: BatchStatus) -> None:
    batch = db.get(UploadBatch, outcome.batch_id)
    batch.status = status
    db.flush()


class TestACorrectionHeldForReview:
    """A correction that lands in a held batch is not yet the platform's figure.

    The platform's own rule, and the one the website showed wrongly: the held
    revision arrived last, so the accepted one was marked replaced at once and
    the record left every figure until a reviewer decided — a laboratory saw
    its count on the website fall each time it corrected a result.
    """

    def test_the_accepted_version_stays_in_the_figures(self, db: Session) -> None:
        facility = _facility(db)
        first = _send(db, facility, _payload(facility, result="R", content="v1"))
        _set_status(db, first, BatchStatus.ACCEPTED)
        held = _send(db, facility, _payload(facility, result="S", content="v2", amends=True))
        _set_status(db, held, BatchStatus.QC_HOLD)

        records = load_isolates(db, SurveillanceFilter(facility_ids=[facility.id]))
        assert len(records) == 1
        assert records[0].results[_cip(db).id].value == "R"

    def test_accepting_it_replaces_the_figure(self, db: Session) -> None:
        facility = _facility(db)
        first = _send(db, facility, _payload(facility, result="R", content="v1"))
        _set_status(db, first, BatchStatus.ACCEPTED)
        held = _send(db, facility, _payload(facility, result="S", content="v2", amends=True))
        _set_status(db, held, BatchStatus.QC_HOLD)
        _set_status(db, held, BatchStatus.ACCEPTED)
        invalidate_record_cache()

        records = load_isolates(db, SurveillanceFilter(facility_ids=[facility.id]))
        assert len(records) == 1
        assert records[0].results[_cip(db).id].value == "S"

    def test_rejecting_it_leaves_the_accepted_version(self, db: Session) -> None:
        facility = _facility(db)
        first = _send(db, facility, _payload(facility, result="R", content="v1"))
        _set_status(db, first, BatchStatus.ACCEPTED)
        held = _send(db, facility, _payload(facility, result="S", content="v2", amends=True))
        _set_status(db, held, BatchStatus.REJECTED)

        records = load_isolates(db, SurveillanceFilter(facility_ids=[facility.id]))
        assert len(records) == 1
        assert records[0].results[_cip(db).id].value == "R"

    def test_a_record_is_never_counted_twice(self, db: Session) -> None:
        facility = _facility(db)
        for content, result in (("v1", "R"), ("v2", "S"), ("v3", "I")):
            payload = _payload(facility, result=result, content=content, amends=content != "v1")
            outcome = _send(db, facility, payload)
            _set_status(db, outcome, BatchStatus.ACCEPTED)
        invalidate_record_cache()

        records = load_isolates(db, SurveillanceFilter(facility_ids=[facility.id]))
        assert len(records) == 1
        assert records[0].results[_cip(db).id].value == "I"


class TestTheStandingTheUploaderReads:
    def test_counts_what_the_figures_count_and_what_waits(self, db: Session) -> None:
        from amrss.ingestion.standing import facility_standing

        facility = _facility(db)
        first = _send(db, facility, _payload(facility, result="R", content="v1"))
        _set_status(db, first, BatchStatus.ACCEPTED)
        correction = _send(db, facility, _payload(facility, result="S", content="v2", amends=True))
        _set_status(db, correction, BatchStatus.QC_HOLD)
        other = hashlib.sha256(b"another-bench-result").hexdigest()
        new = _send(db, facility, _payload(facility, result="R", content="w1", record_hash=other))
        _set_status(db, new, BatchStatus.QC_HOLD)

        found = facility_standing(db, facility)
        assert found.in_figures == 1
        assert found.held_corrections == 1
        assert found.held_new == 1
        assert found.batches_awaiting_review == 2
        assert found.in_figures == len(
            load_isolates(db, SurveillanceFilter(facility_ids=[facility.id]))
        )
        # The configuration a batch is checked against, for an uploader whose
        # account is tied to no single laboratory and so learns it here.
        assert found.whonet_config_version == facility.whonet_config_version


class TestTheDataVersion:
    """What decides whether a cached population may be reused. Read against
    the live schema, because the suite runs with the cache turned off."""

    def test_it_moves_when_a_batch_arrives_and_when_it_is_accepted(self, db: Session) -> None:
        facility = _facility(db)
        before = data_version(db)
        _send(db, facility, _payload(facility, result="S", content="first"))
        arrived = data_version(db)
        assert arrived != before
        for batch in db.execute(
            select(UploadBatch).where(UploadBatch.facility_id == facility.id)
        ).scalars():
            batch.status = (
                BatchStatus.QC_HOLD
                if batch.status == BatchStatus.ACCEPTED
                else BatchStatus.ACCEPTED
            )
        db.flush()
        assert data_version(db) != arrived

    def test_it_moves_when_a_facility_stops_contributing(self, db: Session) -> None:
        facility = _facility(db)
        before = data_version(db)
        facility.status = FacilityStatus.SUSPENDED
        db.flush()
        assert data_version(db) != before

    def test_it_holds_still_when_nothing_changed(self, db: Session) -> None:
        _facility(db)
        assert data_version(db) == data_version(db)
