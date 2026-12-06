"""Reviewing what a laboratory sent.

A batch held for quality review is the one state in the pipeline that needs a
person, and until now there was no working screen for that person to use. The
uploader's queue drew nothing at all, because the list endpoint never sent the
``available_transitions`` the table was built around; the web console had no
page; and no endpoint returned a batch's findings, so a reviewer could not read
why a batch had been held before deciding whether to accept it.

These cover what the screens are built on: which decisions are offered, that
the server refuses the ones it does not offer, and that a reviewer sees only
batches from facilities they answer for.

Skipped without a database, like the other integration checks. Everything runs
in a rolled-back transaction.
"""

import os
import uuid
from datetime import UTC, datetime
from typing import ClassVar

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from amrss.api.routers import ingestion
from amrss.models import AppUser, District, Facility, RegionalBlock, UploadBatch, UploadQcFinding
from amrss.models.enums import BatchStatus, QcFindingSeverity, Role
from amrss.security.permissions import Permission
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


def _batch(db: Session, facility: Facility, status: BatchStatus, findings: int = 0) -> UploadBatch:
    batch = UploadBatch(
        facility_id=facility.id,
        uploaded_at=datetime.now(UTC),
        status=status,
        record_count=509,
        accepted_isolate_count=0 if status is not BatchStatus.ACCEPTED else 509,
        uploader_version="0.5.4",
        checksum=uuid.uuid4().hex,
    )
    db.add(batch)
    db.flush()
    for index in range(findings):
        db.add(
            UploadQcFinding(
                upload_batch_id=batch.id,
                code=f"FINDING_{index}",
                severity=QcFindingSeverity.WARNING,
                message=f"Problem {index}",
                affected_record_count=index,
            )
        )
    db.flush()
    return batch


def _block_of(db: Session, facility: Facility) -> uuid.UUID:
    district = db.get(District, facility.district_id)
    assert district is not None
    return district.regional_block_id


def _principal(db: Session, role: Role, facility: Facility | None = None) -> Principal:
    """An account of this role, scoped where the role is scoped.

    A regional administrator with no block administers nothing, so the tests
    attach one: the block the facility under test sits in, which is the case
    the screens are for.
    """
    user = AppUser(
        email=f"{uuid.uuid4().hex[:8]}@test.example",
        full_name="Reviewer",
        role=role,
        password_hash="x",
        is_active=True,
        facility_id=facility.id if facility else None,
    )
    db.add(user)
    db.flush()
    return Principal(
        user_id=user.id,
        email=user.email,
        full_name=user.full_name,
        role=role,
        facility_id=facility.id if facility and role is Role.LABORATORY_STAFF else None,
        regional_block_id=(
            _block_of(db, facility) if facility and role is not Role.LABORATORY_STAFF else None
        ),
        district_id=facility.district_id if facility else None,
    )


class TestWhatIsOffered:
    def test_a_held_batch_offers_the_three_decisions_a_reviewer_needs(self, db: Session) -> None:
        facility = _facility(db)
        batch = _batch(db, facility, BatchStatus.QC_HOLD, findings=3)
        reviewer = _principal(db, Role.REGIONAL_AMR_ADMINISTRATOR, facility)

        summaries = ingestion.list_batches(db, reviewer, batch_status=BatchStatus.QC_HOLD)
        mine = next(entry for entry in summaries if entry.id == batch.id)

        assert mine.available_transitions == [
            BatchStatus.ACCEPTED,
            BatchStatus.QUARANTINED,
            BatchStatus.REJECTED,
        ]
        # The old list reported 1 whenever any finding existed, so a batch held
        # on three problems and one held on one looked identical on the queue.
        assert mine.finding_count == 3

    def test_a_settled_batch_offers_nothing(self, db: Session) -> None:
        facility = _facility(db)
        batch = _batch(db, facility, BatchStatus.REJECTED)
        reviewer = _principal(db, Role.REGIONAL_AMR_ADMINISTRATOR, facility)

        summaries = ingestion.list_batches(db, reviewer)
        mine = next(entry for entry in summaries if entry.id == batch.id)
        assert mine.available_transitions == []

    def test_retraction_is_offered_only_to_an_account_that_may_retract(self, db: Session) -> None:
        facility = _facility(db)
        _batch(db, facility, BatchStatus.ACCEPTED)

        reviewer = _principal(db, Role.REGIONAL_AMR_ADMINISTRATOR, facility)
        assert Permission.RETRACT_BATCH in reviewer.permissions
        assert BatchStatus.RETRACTED in ingestion._available_transitions(
            BatchStatus.ACCEPTED, reviewer
        )

        # A custom role may review without being able to withdraw published
        # figures, and the screen must not offer it a button the server refuses.
        narrow = Principal(
            user_id=uuid.uuid4(),
            email="narrow@test.example",
            full_name="Reviewer only",
            role=Role.REGIONAL_AMR_ADMINISTRATOR,
            facility_id=None,
            regional_block_id=None,
            role_permissions=frozenset({Permission.REVIEW_BATCH}),
        )
        assert ingestion._available_transitions(BatchStatus.ACCEPTED, narrow) == [
            BatchStatus.QUARANTINED
        ]

    def test_an_account_that_cannot_review_is_offered_nothing(self, db: Session) -> None:
        facility = _facility(db)
        _batch(db, facility, BatchStatus.QC_HOLD)
        staff = _principal(db, Role.LABORATORY_STAFF, facility)

        summaries = ingestion.list_batches(db, staff)
        assert all(entry.available_transitions == [] for entry in summaries)


class TestTheServerAgreesWithTheScreen:
    def test_a_decision_the_list_did_not_offer_is_refused(self, db: Session) -> None:
        facility = _facility(db)
        batch = _batch(db, facility, BatchStatus.REJECTED)
        reviewer = _principal(db, Role.REGIONAL_AMR_ADMINISTRATOR, facility)

        # A rejected batch holds no data to accept. Before this check the
        # endpoint took any status at all, so a stale screen could put a
        # withdrawn batch's isolates back into the figures.
        with pytest.raises(HTTPException) as raised:
            ingestion.transition_batch(
                batch.id,
                ingestion.TransitionRequest(to_status=BatchStatus.ACCEPTED, reason="stale screen"),
                db,
                reviewer,
            )
        assert raised.value.status_code == 409

    def test_accepting_a_held_batch_records_the_decision_and_settles_it(self, db: Session) -> None:
        facility = _facility(db)
        batch = _batch(db, facility, BatchStatus.QC_HOLD, findings=2)
        reviewer = _principal(db, Role.REGIONAL_AMR_ADMINISTRATOR, facility)

        result = ingestion.transition_batch(
            batch.id,
            ingestion.TransitionRequest(
                to_status=BatchStatus.ACCEPTED,
                reason="Checked the duplicate against the register; two different specimens.",
            ),
            db,
            reviewer,
        )

        assert result.status is BatchStatus.ACCEPTED
        assert result.decision_reason.startswith("Checked the duplicate")
        assert result.finding_count == 2
        assert BatchStatus.ACCEPTED not in result.available_transitions


class TestWhatAReviewerMaySee:
    def test_the_findings_say_why_the_batch_was_held(self, db: Session) -> None:
        facility = _facility(db, name="St. Elizabeth Catholic Hospital")
        batch = _batch(db, facility, BatchStatus.QC_HOLD, findings=2)
        reviewer = _principal(db, Role.REGIONAL_AMR_ADMINISTRATOR, facility)

        detail = ingestion.read_batch(batch.id, db, reviewer)

        assert detail.facility_name == "St. Elizabeth Catholic Hospital"
        assert [finding.code for finding in detail.findings] == ["FINDING_0", "FINDING_1"]
        assert detail.findings[0].message == "Problem 0"

    def test_a_laboratory_cannot_read_another_laboratorys_batch(self, db: Session) -> None:
        mine = _facility(db)
        theirs = _facility(db, name="Someone Else")
        batch = _batch(db, theirs, BatchStatus.QC_HOLD, findings=1)
        staff = _principal(db, Role.LABORATORY_STAFF, mine)

        with pytest.raises(HTTPException) as raised:
            ingestion.read_batch(batch.id, db, staff)
        assert raised.value.status_code in (403, 404)
