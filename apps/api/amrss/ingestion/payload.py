"""The upload payload contract between the offline uploader and the cloud.

This schema is the security boundary. Direct patient identifiers have no field to
land in, so a defective or tampered client cannot transmit them even by accident —
``extra="forbid"`` rejects any unexpected key rather than quietly ignoring it. A
schema that silently dropped unknown fields would accept a payload containing a
patient name and report success.

``custom_fields`` is the one open-ended member, and it is open in shape only.
Its keys must look like registry keys and nothing else; whether each one exists,
is still in use, and has been marked for transmission is settled in the
ingestion service, where the registry is readable. A key that fails that check
rejects the payload, as an unexpected key does — never dropped, because a client
that transmitted a value and was told "accepted" would have no way to learn the
value went nowhere.
"""

from datetime import date, datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from amrss.models.enums import (
    AgeBand,
    CareSetting,
    OrganismKingdom,
    QcStatus,
    Sex,
    SirResult,
)

#: 64 hex characters — the SHA-256 of the linkage key computed by the uploader.
LinkageKey = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
Checksum = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]

#: The shape of a key in the platform's data-header registry. Only programme-added
#: headers may carry a value here, and governance.fields gives every one of them
#: the ``custom_`` prefix, so a built-in reader field cannot be addressed through
#: this door even by a client that knows its key.
CustomFieldKey = Annotated[str, Field(pattern=r"^custom_[A-Za-z0-9]{1,56}$")]

#: A ceiling on what one record may carry, so a defective client cannot turn the
#: isolate's side table into bulk storage.
MAXIMUM_CUSTOM_FIELDS = 32


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class AstResultPayload(Strict):
    antibiotic_code: str = Field(max_length=64)
    result: SirResult
    mic_value: float | None = None
    mic_operator: Literal["<", ">", "<=", ">=", "="] | None = None
    zone_diameter_mm: int | None = Field(default=None, ge=0, le=100)
    test_method: str | None = Field(default=None, max_length=32)


class IsolatePayload(Strict):
    #: Stable identity of the source record, used to detect the same record
    #: arriving twice across incremental uploads.
    source_record_hash: Checksum
    patient_linkage_key: LinkageKey

    #: Hash of what the record says, as distinct from which record it is. The
    #: uploader keeps the last one it sent for each record, which is how it
    #: knows a bench result has been corrected since.
    content_hash: Checksum | None = None

    #: Declared, never inferred. The platform cannot compare content hashes for
    #: a record ingested before they existed, and a correction is too
    #: consequential to rest on an absent value: an amendment replaces a figure
    #: that is already in the national aggregate, so the uploader says so and a
    #: person at the facility has signed it off.
    amends_previous: bool = False

    specimen_date: date
    age_band: AgeBand
    #: Transmitted only where the regional block has formally approved exact-age
    #: retention. SDD 13.2 is unresolved, so the uploader omits it by default.
    age_exact_years: int | None = Field(default=None, ge=0, le=130)
    sex: Sex
    care_setting: CareSetting

    organism_code: str = Field(max_length=64)
    organism_kingdom: OrganismKingdom
    specimen_type_code: str = Field(max_length=64)

    ast_results: list[AstResultPayload] = Field(default_factory=list)

    #: Values for programme-defined headers, keyed by registry key. Empty on a
    #: payload from a facility that mapped none of them.
    custom_fields: dict[CustomFieldKey, str] = Field(default_factory=dict)

    @field_validator("custom_fields")
    @classmethod
    def check_custom_fields(cls, value: dict[str, str]) -> dict[str, str]:
        if len(value) > MAXIMUM_CUSTOM_FIELDS:
            raise ValueError(
                f"an isolate may carry at most {MAXIMUM_CUSTOM_FIELDS} programme-defined values"
            )
        for key, entry in value.items():
            if len(entry) > 512:
                raise ValueError(f"the value for {key} is longer than 512 characters")
        return value

    @field_validator("ast_results")
    @classmethod
    def reject_duplicate_agents(cls, value: list[AstResultPayload]) -> list[AstResultPayload]:
        codes = [result.antibiotic_code for result in value]
        if len(codes) != len(set(codes)):
            raise ValueError("an antibiotic appears more than once on the same isolate")
        return value


class QcAttestationPayload(Strict):
    """Captured in the same workflow as the upload (SDD 8.2 item 7)."""

    period_start: date
    period_end: date
    status: QcStatus
    corrective_action: str | None = None
    notes: str | None = None


class UploadPayload(Strict):
    """The decrypted body of one transmission."""

    payload_version: Literal["1.0"]
    uploader_version: str = Field(max_length=32)
    facility_code: str = Field(max_length=32)
    whonet_config_version: str | None = Field(default=None, max_length=64)
    ast_breakpoint_standard: str | None = Field(default=None, max_length=64)

    generated_at: datetime
    coverage_start: date
    coverage_end: date

    isolates: list[IsolatePayload]
    qc_attestation: QcAttestationPayload | None = None

    def model_post_init(self, __context: object) -> None:
        if self.coverage_end < self.coverage_start:
            raise ValueError("coverage_end precedes coverage_start")
