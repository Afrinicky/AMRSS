"""The same batch, arriving twice.

Delivery from the uploader is at-least-once. If the server commits a batch and
the reply is lost on the way back — a reset, a read timeout, a laptop lid
closing — the uploader cannot tell that from a batch that never arrived, and
sends it again. Without the guard these cover, the second arrival is ingested
as a new submission: every record is recognised as already accepted, the
duplicate rate hits 100%, the threshold is crossed, and a second batch lands in
QC_HOLD. An administrator is then asked to review a submission whose data is
already in the system, and the facility is told its upload is held when it is
not.

Skipped without a database, like the other integration checks. Everything runs
in a rolled-back transaction.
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

from amrss.ingestion import service
from amrss.ingestion.payload import UploadPayload
from amrss.models import District, Facility, RegionalBlock, UploadBatch
from amrss.models.enums import BatchStatus, OrganismKingdom, Role
from amrss.security.scope import Principal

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
    try:
        yield session
    finally:
        session.close()
        transaction.rollback()
        connection.close()


def _facility(db: Session) -> Facility:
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


def _payload(facility: Facility, *, count: int = 4) -> UploadPayload:
    document = {
        "payload_version": "1.0",
        "uploader_version": "0.5.2",
        "facility_code": facility.code,
        "whonet_config_version": "2026.1",
        "generated_at": datetime.now(UTC).isoformat(),
        "coverage_start": (TODAY - timedelta(days=7)).isoformat(),
        "coverage_end": TODAY.isoformat(),
        "isolates": [
            {
                "source_record_hash": hashlib.sha256(f"r-{i}".encode()).hexdigest(),
                "patient_linkage_key": hashlib.sha256(f"p-{i}".encode()).hexdigest(),
                "specimen_date": TODAY.isoformat(),
                "age_band": "15-44",
                "sex": "female",
                "care_setting": "OPD",
                "organism_code": "eco",
                "organism_kingdom": OrganismKingdom.BACTERIA.value,
                "specimen_type_code": "ur",
                "ast_results": [{"antibiotic_code": "CIP", "result": "R"}],
            }
            for i in range(count)
        ],
    }
    return UploadPayload.model_validate(json.loads(json.dumps(document)))


def _send(db: Session, facility: Facility, payload: UploadPayload, checksum: str):
    return service.ingest(
        db,
        facility=facility,
        payload=payload,
        raw_bytes=1024,
        checksum=checksum,
        principal=_principal(facility),
    )


def _batches(db: Session, facility: Facility) -> list[UploadBatch]:
    return list(
        db.execute(select(UploadBatch).where(UploadBatch.facility_id == facility.id)).scalars()
    )


class TestARetriedBatchIsNotIngestedTwice:
    def test_the_second_arrival_returns_the_first_batch(self, db: Session) -> None:
        facility = _facility(db)
        checksum = hashlib.sha256(b"identical-bytes").hexdigest()

        first = _send(db, facility, _payload(facility), checksum)
        second = _send(db, facility, _payload(facility), checksum)

        assert second.batch_id == first.batch_id
        assert second.status == first.status
        assert second.isolates_accepted == first.isolates_accepted

    def test_no_second_batch_is_created(self, db: Session) -> None:
        facility = _facility(db)
        checksum = hashlib.sha256(b"identical-bytes").hexdigest()

        _send(db, facility, _payload(facility), checksum)
        _send(db, facility, _payload(facility), checksum)

        assert len(_batches(db, facility)) == 1

    def test_the_retry_raises_no_duplicate_finding(self, db: Session) -> None:
        """The failure this guards against.

        Ingested a second time, every record of the payload is recognised as
        already accepted, the duplicate rate reaches 100%, and the finding that
        raises is a WARNING above the 5% threshold — which is what would park a
        second batch in QC_HOLD for an administrator who has nothing to decide.
        The replay must carry the first batch's findings and no others.
        """
        facility = _facility(db)
        checksum = hashlib.sha256(b"identical-bytes").hexdigest()

        first = _send(db, facility, _payload(facility), checksum)
        second = _send(db, facility, _payload(facility), checksum)

        assert not any(f.code == "RECORD_ALREADY_ACCEPTED" for f in second.findings)
        assert sorted(f.code for f in second.findings) == sorted(f.code for f in first.findings)

    def test_a_rejected_batch_is_sent_again_rather_than_replayed(self, db: Session) -> None:
        """A rejected batch retained nothing, so there is no duplicate to create
        and the reason it was rejected may since have been resolved. Only
        ACCEPTED and QC_HOLD — the two statuses that kept the data — replay."""
        facility = _facility(db)
        checksum = hashlib.sha256(b"rejected-bytes").hexdigest()
        future = _payload(facility)
        future.isolates[0].specimen_date = date.today() + timedelta(days=30)

        first = _send(db, facility, future, checksum)
        assert first.status is BatchStatus.REJECTED

        second = _send(db, facility, future, checksum)
        assert second.batch_id != first.batch_id
        assert len(_batches(db, facility)) == 2

    def test_a_genuinely_different_batch_still_lands(self, db: Session) -> None:
        """The guard keys on the checksum, so it must not swallow new data."""
        facility = _facility(db)

        _send(db, facility, _payload(facility), hashlib.sha256(b"one").hexdigest())
        _send(db, facility, _payload(facility, count=2), hashlib.sha256(b"two").hexdigest())

        assert len(_batches(db, facility)) == 2


class TestTheProfileCarriesTheFacility:
    """The uploader must not be the authority on which laboratory it is.

    A facility code typed into a settings box can be anything; the field
    below is what makes it unnecessary to type one.
    """

    def test_it_names_the_facility_the_account_is_scoped_to(self, db: Session) -> None:
        from amrss.api.routers import auth

        facility = _facility(db)
        identity = auth._facility_identity(db, _principal(facility))

        assert identity is not None
        assert identity.code == facility.code
        assert identity.name == facility.name
        assert identity.district == facility.district.name
        assert identity.region == facility.district.regional_block.name

    def test_an_authority_account_is_tied_to_no_facility(self, db: Session) -> None:
        from amrss.api.routers import auth

        national = Principal(
            user_id=uuid.uuid4(),
            email="super@test.example",
            full_name="National",
            role=Role.SUPERADMIN,
            facility_id=None,
            regional_block_id=None,
        )
        assert auth._facility_identity(db, national) is None
