"""Measurements become figures without anyone pressing a button.

A WHONET export routinely carries only zone diameters and MIC values. Those
arrive as ``PENDING_INTERPRETATION``: real results, in the database, counting
towards nothing. Until this behaviour existed the platform would accept a
laboratory's whole history and then show every percentage as withheld, and the
screens blamed the reporting threshold for it - so the one lever an
administrator could reach (lower the threshold) could not possibly help, and
the actual fix (load a breakpoint table, then interpret) was invisible.

Two properties are covered here. First, that interpretation runs by itself: on
arrival, and again whenever a batch moves into ACCEPTED. Second, that a figure
nothing has interpreted says so, rather than impersonating a thin denominator.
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

from amrss.analytics import breakdowns
from amrss.analytics.antibiogram import CellState, compute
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
    SirResult,
)
from amrss.security.scope import Principal
from tests.conftest import (
    DRUG_X,
    ORGANISM_A,
    make_isolate,
    make_methodology,
)

DATABASE_URL = os.environ.get("AMRSS_DATABASE_URL")
TODAY = date(2026, 8, 8)
DAY_ZERO = date(2026, 1, 1)


# ---- The honest state ------------------------------------------------------


def uninterpreted(count: int, *, interpreted: int = 0) -> list:
    """Distinct patients a day apart, so deduplication never interferes."""
    records = []
    for index in range(count):
        results = {
            DRUG_X: SirResult.SUSCEPTIBLE
            if index < interpreted
            else SirResult.PENDING_INTERPRETATION
        }
        records.append(
            make_isolate(
                specimen_date=DAY_ZERO + timedelta(days=index),
                results=results,
                patient=f"patient-{index}",
            )
        )
    return records


def cell_for(antibiogram):
    row = next(row for row in antibiogram.rows if row.organism_id == ORGANISM_A)
    return row.cells[DRUG_X]


class TestAnUninterpretedCellSaysSo:
    def test_a_large_uninterpreted_cell_is_not_reported_as_below_threshold(self) -> None:
        """The failure the audit started from.

        Ninety-seven isolates, every agent tested, and the screen said no agent
        reached the reporting threshold. A cell with nothing interpreted has to
        name its own cause, because the reader's next action depends on it.
        """
        methodology = make_methodology(antibiogram={"minimum_isolates": 5})
        result = compute(uninterpreted(97), methodology)

        assert cell_for(result).state is CellState.AWAITING_INTERPRETATION

    def test_it_outranks_suppression_too(self) -> None:
        """Suppression protects a proportion. There is no proportion here."""
        methodology = make_methodology(
            antibiogram={"minimum_isolates": 5}, suppression={"small_cell_threshold": 20}
        )
        result = compute(uninterpreted(10), methodology)

        assert cell_for(result).state is CellState.AWAITING_INTERPRETATION

    def test_no_percentage_is_offered_with_it(self) -> None:
        result = compute(uninterpreted(97), make_methodology(antibiogram={"minimum_isolates": 5}))

        cell = cell_for(result)
        assert cell.susceptible_percent is None
        assert cell.summary is None

    def test_the_count_is_reported_for_the_whole_population(self) -> None:
        result = compute(uninterpreted(97), make_methodology())

        assert result.pending_interpretation_count == 97

    def test_a_thin_cell_that_holds_real_categories_is_still_suppressed(self) -> None:
        """The privacy floor is not weakened by this state.

        One interpretable result among ninety-six measurements is still a
        proportion of one, and a proportion of one identifies a patient.
        """
        methodology = make_methodology(
            antibiogram={"minimum_isolates": 5}, suppression={"small_cell_threshold": 5}
        )
        result = compute(uninterpreted(97, interpreted=1), methodology)

        assert cell_for(result).state is CellState.SUPPRESSED


class TestAnUninterpretedStratumSaysSo:
    def test_a_breakdown_group_is_not_graded_below_threshold(self) -> None:
        methodology = make_methodology(antibiogram={"minimum_isolates": 5})
        groups = breakdowns.by_dimension(
            uninterpreted(97),
            methodology,
            antibiotic_id=DRUG_X,
            key_of=lambda record: "one stratum",
        )

        assert [group.state for group in groups] == [breakdowns.GroupState.AWAITING_INTERPRETATION]
        assert groups[0].summary is None

    def test_a_stratum_holding_categories_is_graded_as_before(self) -> None:
        methodology = make_methodology(antibiogram={"minimum_isolates": 5})
        groups = breakdowns.by_dimension(
            uninterpreted(97, interpreted=97),
            methodology,
            antibiotic_id=DRUG_X,
            key_of=lambda record: "one stratum",
        )

        assert groups[0].state is breakdowns.GroupState.REPORTABLE


# ---- Interpretation without a button --------------------------------------

# Structurally valid CLSI criteria for one combination. The numbers mirror the
# shipped table's printed values and carry no clinical authority of their own:
# the point is that the engine is reached, not what it decides.
CIP_DISK = {
    "organism_group": "Enterobacterales",
    "agent_code": "CIP",
    "method": "DISK",
    "standard": "CLSI M100",
    "table_reference": "2A-1",
    "disk_susceptible_min": 26,
    "disk_intermediate_min": 22,
    "disk_intermediate_max": 25,
    "disk_resistant_max": 21,
}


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


@pytest.fixture
def with_breakpoints(monkeypatch: pytest.MonkeyPatch):
    """Every methodology lookup during ingestion resolves to one small table.

    Stated in the test rather than read from the deployment's published
    methodology, so the property under test is the wiring - that ingestion
    reaches the interpretation engine at all - and not which edition happens to
    be seeded.
    """
    table = make_methodology(ast_breakpoints={"label": "Test table", "breakpoints": [CIP_DISK]})
    monkeypatch.setattr(service.methodology_engine, "resolve", lambda *_a, **_k: table)
    return table


def _dictionary(db: Session) -> None:
    if db.execute(select(CanonicalOrganism).where(CanonicalOrganism.code == "eco")).first():
        return
    db.add_all(
        [
            CanonicalOrganism(
                code="eco",
                name="Escherichia coli",
                kingdom=OrganismKingdom.BACTERIA,
                clsi_organism_groups=["Escherichia coli", "Enterobacterales"],
            ),
            CanonicalSpecimenType(code="ur", name="Urine", infection_site="urine"),
            CanonicalAntibiotic(
                code="CIP",
                name="Ciprofloxacin",
                antimicrobial_class=AntimicrobialClass.FLUOROQUINOLONE,
                target_kingdom=OrganismKingdom.BACTERIA,
                clsi_agent_code="CIP",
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
        district_id=district.id, code=f"F-{suffix}", name="Lab", status=FacilityStatus.ACTIVE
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


def _measurement_payload(
    facility: Facility,
    *,
    zone: int,
    count: int = 3,
    method: str = "DISK",
    mic: float | None = None,
) -> UploadPayload:
    """What a WHONET export of raw bench readings looks like on the wire.

    Every result is a zone diameter with no category: the shape that produced
    the silent platform.
    """
    document = {
        "payload_version": "1.0",
        "uploader_version": "0.5.7",
        "facility_code": facility.code,
        "whonet_config_version": "2026.1",
        "generated_at": datetime.now(UTC).isoformat(),
        "coverage_start": (TODAY - timedelta(days=7)).isoformat(),
        "coverage_end": TODAY.isoformat(),
        "isolates": [
            {
                "source_record_hash": hashlib.sha256(f"m-{zone}-{i}".encode()).hexdigest(),
                "patient_linkage_key": hashlib.sha256(f"mp-{zone}-{i}".encode()).hexdigest(),
                "specimen_date": TODAY.isoformat(),
                "age_band": "25-29",
                "sex": "female",
                "care_setting": "OPD",
                "organism_code": "eco",
                "organism_kingdom": OrganismKingdom.BACTERIA.value,
                "specimen_type_code": "ur",
                "ast_results": [
                    {
                        "antibiotic_code": "CIP",
                        "result": SirResult.PENDING_INTERPRETATION.value,
                        "zone_diameter_mm": zone if method == "DISK" else None,
                        "mic_value": mic,
                        "test_method": method,
                    }
                ],
            }
            for i in range(count)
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


def _results(db: Session, facility: Facility) -> list[AstResult]:
    return list(
        db.execute(
            select(AstResult)
            .join(Isolate, AstResult.isolate_id == Isolate.id)
            .where(Isolate.facility_id == facility.id)
        ).scalars()
    )


class TestAnUploadInterpretsItself:
    def test_measurements_do_not_stay_pending_after_an_upload(
        self, db: Session, with_breakpoints
    ) -> None:
        """The bug, at its source.

        Nothing in the platform called the interpretation engine except a manual
        endpoint, so a laboratory could upload for months, be told every batch
        was accepted, and see every figure withheld.
        """
        facility = _facility(db)
        _send(db, facility, _measurement_payload(facility, zone=30))

        assert [r.result for r in _results(db, facility)] == [SirResult.SUSCEPTIBLE] * 3

    def test_the_category_follows_the_breakpoint(self, db: Session, with_breakpoints) -> None:
        """A zone below the resistant cut-off reads as resistant."""
        facility = _facility(db)
        _send(db, facility, _measurement_payload(facility, zone=10))

        assert [r.result for r in _results(db, facility)] == [SirResult.RESISTANT] * 3

    def test_a_measurement_the_table_does_not_cover_stays_pending(
        self, db: Session, with_breakpoints
    ) -> None:
        """Running automatically must not mean guessing automatically.

        The loaded table holds disk criteria only. An MIC arriving against it
        has no criterion, and the honest outcome is that it waits for a fuller
        edition - counted in the pending total, visible on the screens, and
        never turned into a category by a method it was not measured by.
        """
        facility = _facility(db)
        _send(db, facility, _measurement_payload(facility, zone=30, method="MIC", mic=0.5))

        assert [r.result for r in _results(db, facility)] == [SirResult.PENDING_INTERPRETATION] * 3

    def test_an_upload_is_still_accepted_when_no_table_can_read_it(
        self, db: Session, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A missing breakpoint table is a gap to report, not an upload to fail.

        The records are the laboratory's and worth keeping whether or not the
        platform can yet interpret them; the pending count is what tells an
        administrator to load a table.
        """
        facility = _facility(db)
        monkeypatch.setattr(
            service.methodology_engine, "resolve", lambda *_a, **_k: make_methodology()
        )

        _send(db, facility, _measurement_payload(facility, zone=30))

        assert [r.result for r in _results(db, facility)] == [SirResult.PENDING_INTERPRETATION] * 3


class TestAcceptanceInterpretsToo:
    def test_a_batch_accepted_later_is_interpreted_at_that_moment(
        self, db: Session, with_breakpoints
    ) -> None:
        """Covers the held batch, and every row stored before this behaviour.

        A batch waiting in QC_HOLD has its measurements in the database and out
        of every aggregate. Interpreting on the transition is what lets a
        backlog clear itself as an administrator works through the queue.
        """
        facility = _facility(db)
        outcome = _send(db, facility, _measurement_payload(facility, zone=30))
        batch = db.get(UploadBatch, outcome.batch_id)
        assert batch is not None

        # As the rows would stand had they been stored before interpretation ran
        # on arrival.
        for ast in _results(db, facility):
            ast.result = SirResult.PENDING_INTERPRETATION
        db.flush()

        service.transition(
            db,
            batch=batch,
            to_status=BatchStatus.ACCEPTED,
            principal=_principal(facility),
            reason="released after review",
        )

        assert [r.result for r in _results(db, facility)] == [SirResult.SUSCEPTIBLE] * 3
