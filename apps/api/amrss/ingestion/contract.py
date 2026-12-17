"""What the platform accepts from an uploader, published.

The payload schema in ``payload.py`` is the enforcement. This is the same
vocabulary made readable, so a client can find out what will be accepted
*before* it sends rather than from a rejection afterwards.

It exists because of a specific failure. The age grouping changed on the
platform, every uploader in the field still sent the old bands, and every one
of them stopped uploading — silently from the laboratory's point of view, with
a schema dump in the upload history. Nothing on either side could have noticed
in advance, because the only description of what the platform accepted was
the code that refused it.

With this published, an uploader reads it at sign-in and on its sync tick:

- it bands ages by the ranges given here, so a change of bands reaches the
  bench without a new installer;
- it checks a prepared batch against these lists and says, in words, what is
  wrong before anything leaves the building;
- its mapping screen shows each vocabulary beside its own, so a mismatch is
  visible as a row rather than discovered as a failed send.

``version`` is a digest of the content. A client compares it with the one it
cached and does nothing when they match.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

from amrss.ingestion.payload import LEGACY_AGE_BANDS
from amrss.models.enums import (
    AGE_BAND_LABELS,
    AGE_BAND_RANGES,
    AgeBand,
    CareSetting,
    OrganismKingdom,
    Sex,
    SirResult,
)

PAYLOAD_VERSIONS = ("1.0",)

SEX_LABELS = {Sex.MALE: "Male", Sex.FEMALE: "Female", Sex.UNKNOWN: "Not recorded"}
CARE_SETTING_LABELS = {
    CareSetting.INPATIENT: "Inpatient",
    CareSetting.OUTPATIENT: "Outpatient",
    CareSetting.UNKNOWN: "Not recorded",
}
RESULT_LABELS = {
    SirResult.SUSCEPTIBLE: "Susceptible",
    SirResult.INTERMEDIATE: "Intermediate",
    SirResult.RESISTANT: "Resistant",
    SirResult.SUSCEPTIBLE_DOSE_DEPENDENT: "Susceptible-dose dependent",
    SirResult.NON_SUSCEPTIBLE: "Non-susceptible",
    SirResult.NOT_INTERPRETABLE: "Not interpretable",
    SirResult.PENDING_INTERPRETATION: "Measured, pending interpretation",
}


def build_contract(minimum_uploader_version: str) -> dict[str, Any]:
    """The contract, as the endpoint returns it."""
    body: dict[str, Any] = {
        "payload_versions": list(PAYLOAD_VERSIONS),
        "minimum_uploader_version": minimum_uploader_version,
        "age_bands": [
            {
                "value": band.value,
                "label": AGE_BAND_LABELS[band],
                "min_days": AGE_BAND_RANGES[band].get("min_days"),
                "max_days": AGE_BAND_RANGES[band].get("max_days"),
                "min_years": AGE_BAND_RANGES[band].get("min_years"),
                "max_years": AGE_BAND_RANGES[band].get("max_years"),
                "precision": AGE_BAND_RANGES[band].get("precision", "any"),
                "fallback": band is AgeBand.UNKNOWN,
            }
            for band in AgeBand
        ],
        "legacy_age_bands": sorted(LEGACY_AGE_BANDS),
        "sexes": [{"value": sex.value, "label": SEX_LABELS[sex]} for sex in Sex],
        "care_settings": [
            {"value": setting.value, "label": CARE_SETTING_LABELS[setting]}
            for setting in CareSetting
        ],
        "results": [
            {"value": result.value, "label": RESULT_LABELS[result]} for result in SirResult
        ],
        "organism_kingdoms": [kingdom.value for kingdom in OrganismKingdom],
    }
    digest = hashlib.sha256(json.dumps(body, sort_keys=True).encode("utf-8")).hexdigest()[:16]
    return {"version": digest, **body}
