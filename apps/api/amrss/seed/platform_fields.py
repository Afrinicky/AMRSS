"""The headers the platform ships knowing about.

Every entry here corresponds to a field the uploader's WHONET reader already
reads, and the ``key`` is the name the reader uses. That correspondence is the
whole point: a facility maps its columns onto these keys, the uploader builds
its column profile from the mapping, and nothing in between has to guess.

The aliases are the candidate column names detection tries, most specific
first. They were the uploader's own hardcoded list; moving them here means a
programme whose national WHONET configuration calls the specimen date
something else teaches the platform once instead of shipping an installer.

Seeding is additive and idempotent. A field already present keeps whatever a
superadmin has done to it — relabelled, made compulsory, given aliases — and
only the properties the reader depends on (``key``, ``is_builtin``,
``is_essential``) are held to what is written here. Overwriting the rest on
every deploy would mean a programme's decisions quietly reverted each release.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from sqlalchemy import select
from sqlalchemy.orm import Session

from amrss.models import PlatformField
from amrss.models.enums import FieldGroup, FieldTransmission, FieldType


@dataclass(frozen=True)
class FieldSeed:
    key: str
    label: str
    description: str
    group: FieldGroup
    data_type: FieldType
    aliases: list[str] = field(default_factory=list)
    #: The reader cannot produce an isolate without it. Not relaxable.
    essential: bool = False
    #: Compulsory to map at setup. Essential fields always are; the rest are a
    #: programme decision and ship as the strictest defensible answer.
    required: bool = False
    transmission: FieldTransmission = FieldTransmission.LOCAL


#: In the order a technologist reads a WHONET record, which is the order the
#: mapping screen presents them in.
BUILTIN_FIELDS: list[FieldSeed] = [
    # ---- Patient -------------------------------------------------------
    FieldSeed(
        key="patientIdentifier",
        label="Patient identifier",
        description=(
            "Hashed with a facility-local salt before anything leaves the laboratory. The "
            "platform never receives it, and cannot reverse what it does receive; it is what "
            "lets a patient's repeat isolates be recognised as repeats."
        ),
        group=FieldGroup.PATIENT,
        data_type=FieldType.TEXT,
        aliases=["PATIENT_ID", "PATIENT", "PATID", "PAT_ID", "HOSPITAL_NUMBER"],
        essential=True,
        required=True,
    ),
    FieldSeed(
        key="sex",
        label="Sex",
        description="Reported as a band in every cross-facility view.",
        group=FieldGroup.PATIENT,
        data_type=FieldType.CODE,
        aliases=["SEX", "GENDER"],
        transmission=FieldTransmission.SURVEILLANCE,
    ),
    FieldSeed(
        key="ageYears",
        label="Age in years",
        description=(
            "Transmitted as an age band, not as an age. The exact value stays at the "
            "laboratory unless a regional block has formally approved retaining it."
        ),
        group=FieldGroup.PATIENT,
        data_type=FieldType.INTEGER,
        aliases=["AGE", "AGE_YEARS", "PATIENT_AGE"],
        transmission=FieldTransmission.SURVEILLANCE,
    ),
    FieldSeed(
        key="dateOfBirth",
        label="Date of birth",
        description=(
            "Used only to compute an age band where age in years is absent. Never transmitted."
        ),
        group=FieldGroup.PATIENT,
        data_type=FieldType.DATE,
        aliases=["DATE_BIRTH", "DOB", "BIRTH_DATE", "DATE_OF_BIRTH"],
    ),
    FieldSeed(
        key="patientType",
        label="Patient type",
        description="The laboratory's own classification, shown on the record.",
        group=FieldGroup.PATIENT,
        data_type=FieldType.CODE,
        aliases=["PAT_TYPE", "PATIENT_TYPE"],
    ),
    # ---- Specimen ------------------------------------------------------
    FieldSeed(
        key="specimenDate",
        label="Specimen date",
        description=(
            "Every date bucket, deduplication window and trend is computed from this. A "
            "record without one cannot be placed in time and is not uploaded."
        ),
        group=FieldGroup.SPECIMEN,
        data_type=FieldType.DATE,
        aliases=["SPEC_DATE", "SPECDATE", "DATE_SPEC", "SPECIMEN_DATE", "DATE_ADMIS"],
        essential=True,
        required=True,
        transmission=FieldTransmission.SURVEILLANCE,
    ),
    FieldSeed(
        key="specimenDateFallback",
        label="Fallback date",
        description=(
            "Read only where the specimen date is blank. WHONET files frequently leave "
            "SPEC_DATE empty and carry the registration date instead, and dropping those "
            "isolates loses a quarter of a real export over a field that is present under "
            "another name."
        ),
        group=FieldGroup.SPECIMEN,
        data_type=FieldType.DATE,
        aliases=["DATE_DATA", "DATE_TEST", "DATE_ENTRY", "DATE_RECEIVE", "DATE_RESULT"],
    ),
    FieldSeed(
        key="specimenType",
        label="Specimen type",
        description=(
            "Mapped onto the canonical dictionary. Until a local code is mapped, records "
            "carrying it contribute to no aggregate."
        ),
        group=FieldGroup.SPECIMEN,
        data_type=FieldType.CODE,
        aliases=["SPEC_TYPE", "SPECTYPE", "SPECIMEN_TYPE", "SPEC"],
        essential=True,
        required=True,
        transmission=FieldTransmission.SURVEILLANCE,
    ),
    FieldSeed(
        key="specimenNumber",
        label="Specimen number",
        description=(
            "The laboratory's own accession number. Never transmitted; it is what the "
            "validation queue names so a finding can be traced to a bench record."
        ),
        group=FieldGroup.SPECIMEN,
        data_type=FieldType.TEXT,
        aliases=["SPEC_NUM", "SPECNUM", "SPECIMEN_NUMBER", "LAB_NUMBER", "ACCESSION"],
        required=True,
    ),
    FieldSeed(
        key="specimenNumericCode",
        label="Specimen code",
        description="WHONET's numeric specimen code, where the configuration carries one.",
        group=FieldGroup.SPECIMEN,
        data_type=FieldType.CODE,
        aliases=["SPEC_CODE", "SPECIMEN_CODE"],
    ),
    FieldSeed(
        key="specimenReason",
        label="Reason for specimen",
        description="Why the specimen was taken, where the configuration records it.",
        group=FieldGroup.SPECIMEN,
        data_type=FieldType.TEXT,
        aliases=["SPEC_REAS", "SPEC_REASON", "REASON"],
    ),
    FieldSeed(
        key="careSetting",
        label="Care setting",
        description=(
            "Inpatient or outpatient. Community and hospital resistance differ enough that "
            "an antibiogram pooling them answers neither question."
        ),
        group=FieldGroup.SPECIMEN,
        data_type=FieldType.CODE,
        aliases=["WARD_TYPE", "PAT_TYPE", "LOCATION_TYPE", "INOUT", "CARE_SETTING"],
        # Not compulsory. WHONET's default configuration has no ward or
        # patient-type column at all, and making this compulsory refused every
        # upload from a laboratory running that configuration — over a field
        # that uploads perfectly well as "not recorded". A laboratory that has a
        # column for it maps it; one that does not still contributes.
        transmission=FieldTransmission.SURVEILLANCE,
    ),
    # ---- Organism ------------------------------------------------------
    FieldSeed(
        key="organism",
        label="Organism",
        description=(
            "Mapped onto the canonical dictionary. There is no isolate without one, so this "
            "cannot be made optional."
        ),
        group=FieldGroup.ORGANISM,
        data_type=FieldType.CODE,
        aliases=["ORGANISM", "ORG", "ORGANISM_CODE", "ORG_CODE"],
        essential=True,
        required=True,
        transmission=FieldTransmission.SURVEILLANCE,
    ),
    FieldSeed(
        key="organismType",
        label="Organism type",
        description="WHONET's organism grouping, where the configuration carries one.",
        group=FieldGroup.ORGANISM,
        data_type=FieldType.CODE,
        aliases=["ORG_TYPE", "ORGANISM_TYPE"],
    ),
    # ---- Result --------------------------------------------------------
    FieldSeed(
        key="betaLactamase",
        label="Beta-lactamase",
        description="Screening result, where the configuration records one.",
        group=FieldGroup.RESULT,
        data_type=FieldType.CODE,
        aliases=["BETA_LACT", "BETALACT"],
    ),
    FieldSeed(
        key="esbl",
        label="ESBL",
        description="Screening result, where the configuration records one.",
        group=FieldGroup.RESULT,
        data_type=FieldType.CODE,
        aliases=["ESBL"],
    ),
    # ---- Context -------------------------------------------------------
    FieldSeed(
        key="rowKey",
        label="Row key",
        description=(
            "Whatever the file uses to identify a row. Used to point the validation queue "
            "at the record a finding is about."
        ),
        group=FieldGroup.CONTEXT,
        data_type=FieldType.TEXT,
        aliases=["ROW_IDX", "ROWID", "ID", "RECORD_ID"],
    ),
    FieldSeed(
        key="ward",
        label="Ward",
        description="Shown on the bench record. Never transmitted.",
        group=FieldGroup.CONTEXT,
        data_type=FieldType.TEXT,
        aliases=["WARD", "WARD_NAME", "LOCATION"],
    ),
    FieldSeed(
        key="department",
        label="Department",
        description="Shown on the bench record. Never transmitted.",
        group=FieldGroup.CONTEXT,
        data_type=FieldType.TEXT,
        aliases=["DEPARTMENT", "DEPT", "SERVICE"],
    ),
    FieldSeed(
        key="institution",
        label="Institution",
        description="Shown on the bench record. Never transmitted.",
        group=FieldGroup.CONTEXT,
        data_type=FieldType.TEXT,
        aliases=["INSTITUT", "INSTITUTION", "FACILITY"],
    ),
    FieldSeed(
        key="laboratory",
        label="Laboratory",
        description="Shown on the bench record. Never transmitted.",
        group=FieldGroup.CONTEXT,
        data_type=FieldType.TEXT,
        aliases=["LABORATORY", "LAB", "LAB_CODE"],
    ),
    FieldSeed(
        key="comment",
        label="Comment",
        description=(
            "Free text the laboratory wrote. Never transmitted — free text is where "
            "identifiers end up however carefully a form is designed."
        ),
        group=FieldGroup.CONTEXT,
        data_type=FieldType.TEXT,
        aliases=["COMMENT", "COMMENTS", "NOTE", "NOTES"],
    ),
    FieldSeed(
        key="clinicalDetails",
        label="Clinical details",
        description=(
            "Why the specimen was taken, as the bench recorded it. Kept on the laboratory's "
            "own machine and never transmitted: it is free text, which is where identifiers "
            "end up however carefully a form is designed. How it might be coded into "
            "something a region can count is not settled, and capturing it now is what makes "
            "settling it possible later."
        ),
        group=FieldGroup.CONTEXT,
        data_type=FieldType.TEXT,
        aliases=[
            "CLINICAL_DETAILS",
            "CLIN_DETAILS",
            "CLINICAL",
            "DIAGNOSIS",
            "DIAGNOS",
            "HISTORY",
        ],
    ),
]


def seed_platform_fields(db: Session, *, commit: bool = True) -> int:
    """Put the built-in headers in place. Returns how many were created.

    Additive. A field already present is left as a superadmin has it, except
    for the three properties the reader depends on, which are corrected if a
    release changes them.
    """
    existing = {row.key: row for row in db.scalars(select(PlatformField)).all()}
    created = 0

    for order, seed in enumerate(BUILTIN_FIELDS, start=1):
        row = existing.get(seed.key)
        if row is None:
            db.add(
                PlatformField(
                    key=seed.key,
                    label=seed.label,
                    description=seed.description,
                    group=seed.group,
                    data_type=seed.data_type,
                    is_required=seed.required or seed.essential,
                    is_builtin=True,
                    is_essential=seed.essential,
                    transmission=seed.transmission,
                    aliases=list(seed.aliases),
                    display_order=order,
                    is_active=True,
                )
            )
            created += 1
            continue

        # Held to the shipped value, because the reader depends on them.
        row.is_builtin = True
        row.is_essential = seed.essential
        if seed.essential:
            row.is_required = True
            row.is_active = True

    if commit:
        db.commit()
    else:
        db.flush()
    return created
