"""What an uploader may send, published, and tolerated across a release boundary.

The platform changed its age grouping and every uploader in the field kept
sending the old one. The schema refused each batch whole, the laboratory saw a
validation dump it could do nothing with, and nothing was uploaded for days.

These tests pin the three things that stop that happening again:

- an uploader one release behind is not refused over age grouping: its old
  bands are accepted, stored as not known, and reported;
- the vocabulary is published, with the bands as ranges a client can band by,
  so an uploader follows the platform rather than hardcoding a copy;
- when a payload is refused, the reason reads as one line per problem rather
  than one paragraph per isolate.
"""

from __future__ import annotations

import hashlib
import json
import os
import uuid
from datetime import UTC, date, datetime, timedelta

import pytest
from pydantic import ValidationError
from sqlalchemy import create_engine, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from amrss.analytics.query import invalidate_record_cache
from amrss.ingestion import service
from amrss.ingestion.contract import build_contract
from amrss.ingestion.payload import LEGACY_AGE_BANDS, UploadPayload
from amrss.models import (
    CanonicalAntibiotic,
    CanonicalOrganism,
    CanonicalSpecimenType,
    District,
    Facility,
    Isolate,
    RegionalBlock,
)
from amrss.models.enums import (
    AGE_BAND_RANGES,
    AgeBand,
    AntimicrobialClass,
    FacilityStatus,
    OrganismKingdom,
    Role,
)
from amrss.security.scope import Principal

DATABASE_URL = os.environ.get("AMRSS_DATABASE_URL")
TODAY = date(2026, 12, 11)


def _isolate(band: str, *, index: int = 0) -> dict[str, object]:
    return {
        "source_record_hash": hashlib.sha256(f"record-{index}".encode()).hexdigest(),
        "content_hash": hashlib.sha256(f"content-{index}".encode()).hexdigest(),
        "patient_linkage_key": hashlib.sha256(f"patient-{index}".encode()).hexdigest(),
        "specimen_date": TODAY.isoformat(),
        "age_band": band,
        "sex": "female",
        "care_setting": "unknown",
        "organism_code": "eco",
        "organism_kingdom": "bacteria",
        "specimen_type_code": "ur",
        "ast_results": [{"antibiotic_code": "CIP", "result": "S"}],
    }


def _document(bands: list[str], facility_code: str = "F-TEST") -> dict[str, object]:
    return {
        "payload_version": "1.0",
        "uploader_version": "0.5.2",
        "facility_code": facility_code,
        "generated_at": datetime.now(UTC).isoformat(),
        "coverage_start": (TODAY - timedelta(days=9)).isoformat(),
        "coverage_end": TODAY.isoformat(),
        "isolates": [_isolate(band, index=index) for index, band in enumerate(bands)],
    }


# ---------------------------------------------------------------------------
# An uploader a release behind
# ---------------------------------------------------------------------------


class TestTheOldAgeGroupingIsAccepted:
    def test_every_old_band_is_read_as_not_known(self) -> None:
        payload = UploadPayload.model_validate(_document(sorted(LEGACY_AGE_BANDS)))
        assert {isolate.age_band for isolate in payload.isolates} == {AgeBand.UNKNOWN}
        assert payload.legacy_age_band_count == len(LEGACY_AGE_BANDS)

    def test_the_batch_from_the_screenshot_now_validates(self) -> None:
        """Seven isolates, all 15-44: the batch that failed on 17 December."""
        payload = UploadPayload.model_validate(_document(["15-44"] * 7))
        assert len(payload.isolates) == 7
        assert payload.legacy_age_band_count == 7

    def test_current_bands_are_untouched_and_not_counted(self) -> None:
        payload = UploadPayload.model_validate(_document(["30-34", "<28d", "unknown"]))
        assert [isolate.age_band.value for isolate in payload.isolates] == [
            "30-34",
            "<28d",
            "unknown",
        ]
        assert payload.legacy_age_band_count == 0

    def test_a_band_nobody_ever_used_is_still_refused(self) -> None:
        with pytest.raises(ValidationError):
            UploadPayload.model_validate(_document(["adult"]))

    def test_the_count_cannot_be_set_by_a_client(self) -> None:
        document = _document(["30-34"])
        document["_legacy_age_bands"] = 99
        with pytest.raises(ValidationError):
            UploadPayload.model_validate(document)


class TestARefusalReadsAsOneLinePerProblem:
    def test_five_hundred_identical_failures_are_one_line(self) -> None:
        with pytest.raises(ValidationError) as caught:
            UploadPayload.model_validate(_document(["adult"] * 500))
        text = service.describe_schema_errors(caught.value)
        assert text.count("isolates.*.age_band") == 1
        assert "'adult'" in text
        assert "500 record(s)" in text

    def test_the_envelope_message_uses_it(self) -> None:
        import gzip

        body = gzip.compress(json.dumps(_document(["adult"] * 3)).encode())
        checksum = hashlib.sha256(body).hexdigest()
        with pytest.raises(service.IngestionError) as caught:
            service.decode_envelope(body, checksum, 10_000_000)
        message = str(caught.value)
        assert message.startswith("Payload does not match the expected schema:")
        assert "errors.pydantic.dev" not in message
        assert "3 record(s)" in message


# ---------------------------------------------------------------------------
# The published contract
# ---------------------------------------------------------------------------


def _years_band(contract: dict[str, object], years: int) -> list[str]:
    """Every band a whole-year age falls into, as a client banding by range would."""
    matches = []
    for band in contract["age_bands"]:  # type: ignore[attr-defined]
        if band["fallback"] or band["precision"] == "date_of_birth":
            continue
        low, high = band["min_years"], band["max_years"]
        if low is None:
            continue
        if years >= low and (high is None or years <= high):
            matches.append(band["value"])
    return matches


class TestTheContract:
    def test_every_band_the_schema_accepts_is_published(self) -> None:
        contract = build_contract("0.4.0")
        assert [band["value"] for band in contract["age_bands"]] == [band.value for band in AgeBand]
        assert set(AGE_BAND_RANGES) == set(AgeBand)

    def test_every_whole_year_age_falls_in_exactly_one_band(self) -> None:
        contract = build_contract("0.4.0")
        for years in range(0, 131):
            assert len(_years_band(contract, years)) == 1, years

    def test_the_neonatal_bands_need_a_date_of_birth(self) -> None:
        bands = {band["value"]: band for band in build_contract("0.4.0")["age_bands"]}
        assert bands["<28d"]["precision"] == "date_of_birth"
        assert bands["1-11m"]["precision"] == "date_of_birth"
        assert bands["<1y"]["precision"] == "years"
        assert bands["unknown"]["fallback"] is True

    def test_the_old_bands_are_named_so_a_client_can_recognise_its_own(self) -> None:
        assert set(build_contract("0.4.0")["legacy_age_bands"]) == LEGACY_AGE_BANDS

    def test_the_version_is_stable_and_follows_the_content(self) -> None:
        assert build_contract("0.4.0")["version"] == build_contract("0.4.0")["version"]
        assert build_contract("0.4.0")["version"] != build_contract("0.6.0")["version"]

    def test_vocabularies_match_the_schema(self) -> None:
        contract = build_contract("0.4.0")
        assert {item["value"] for item in contract["sexes"]} == {"male", "female", "unknown"}
        assert {item["value"] for item in contract["care_settings"]} == {"IPD", "OPD", "unknown"}
        assert "PI" in {item["value"] for item in contract["results"]}


# ---------------------------------------------------------------------------
# End to end, against the database
# ---------------------------------------------------------------------------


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


def _facility(db: Session) -> Facility:
    if not db.execute(select(CanonicalOrganism).where(CanonicalOrganism.code == "eco")).first():
        db.add(CanonicalOrganism(code="eco", name="E. coli", kingdom=OrganismKingdom.BACTERIA))
    if not db.execute(
        select(CanonicalSpecimenType).where(CanonicalSpecimenType.code == "ur")
    ).first():
        db.add(CanonicalSpecimenType(code="ur", name="Urine", infection_site="urine"))
    if not db.execute(select(CanonicalAntibiotic).where(CanonicalAntibiotic.code == "CIP")).first():
        db.add(
            CanonicalAntibiotic(
                code="CIP",
                name="Ciprofloxacin",
                antimicrobial_class=AntimicrobialClass.FLUOROQUINOLONE,
                target_kingdom=OrganismKingdom.BACTERIA,
            )
        )
    db.flush()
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


class TestAnOldUploaderUploads:
    def test_the_batch_is_stored_with_age_not_known_and_says_why(self, db: Session) -> None:
        facility = _facility(db)
        payload = UploadPayload.model_validate(
            _document(["15-44", "45-64", "30-34"], facility_code=facility.code)
        )
        outcome = service.ingest(
            db,
            facility=facility,
            payload=payload,
            raw_bytes=1024,
            checksum=hashlib.sha256(uuid.uuid4().bytes).hexdigest(),
            principal=Principal(
                user_id=None,
                email="lab@test.example",
                full_name="Lab",
                role=Role.LABORATORY_STAFF,
                facility_id=facility.id,
                regional_block_id=None,
            ),
        )

        assert outcome.isolates_accepted == 3
        stored = sorted(
            isolate.age_band.value
            for isolate in db.scalars(select(Isolate).where(Isolate.facility_id == facility.id))
        )
        assert stored == ["30-34", "unknown", "unknown"]

        legacy = [finding for finding in outcome.findings if finding.code == "LEGACY_AGE_GROUPING"]
        assert len(legacy) == 1
        assert legacy[0].affected_record_count == 2
        assert legacy[0].severity.value == "info"
