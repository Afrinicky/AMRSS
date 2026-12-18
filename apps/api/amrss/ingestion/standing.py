"""What the platform holds for one laboratory, counted the way its figures are.

An uploader can say what it sent. Only the platform can say what it counts,
and the two differ for reasons the uploader cannot see: a batch held for
review, a correction waiting beside the version it replaces, a facility not
yet active. A laboratory comparing the uploader's figure with the website's
was left to guess which; this answers it.

``in_figures`` is computed by the very statement every surveillance figure is
loaded through (``analytics.query``), scoped to this one facility, so it is the
number the website shows for this laboratory and cannot drift from it.
"""

import uuid
from dataclasses import dataclass
from datetime import date, datetime

from sqlalchemy import and_, exists, func, select
from sqlalchemy.orm import Session, aliased

from amrss.analytics.query import SurveillanceFilter, eligible_isolates
from amrss.models import Facility, Isolate, UploadBatch
from amrss.models.enums import BatchStatus

#: Batches whose isolates the platform holds but does not count yet.
AWAITING_REVIEW = (BatchStatus.STAGED, BatchStatus.QC_HOLD, BatchStatus.QUARANTINED)


@dataclass(frozen=True)
class FacilityStanding:
    facility_code: str
    facility_name: str
    facility_status: str
    #: The WHONET configuration the platform holds for this laboratory, which
    #: a batch is checked against. An uploader signed in with an account tied
    #: to no single laboratory learns it here rather than declaring none.
    whonet_config_version: str | None
    #: Isolates in the platform's figures: what the website counts.
    in_figures: int
    #: Records held for review that the figures do not have at all.
    held_new: int
    #: Records held for review that correct one already in the figures. The
    #: figures carry the accepted version until a reviewer accepts these.
    held_corrections: int
    batches_awaiting_review: int
    coverage_start: date | None
    coverage_end: date | None
    last_accepted_upload_at: datetime | None


def facility_standing(db: Session, facility: Facility) -> FacilityStanding:
    counted = eligible_isolates(SurveillanceFilter(facility_ids=[facility.id])).subquery()
    in_figures, coverage_start, coverage_end = db.execute(
        select(
            func.count(),
            func.min(counted.c.specimen_date),
            func.max(counted.c.specimen_date),
        ).select_from(counted)
    ).one()

    # The revision that arrived last, where it sits in a batch nobody has
    # decided yet. Whether an earlier revision is already counted is what tells
    # a correction from a record the figures have never had.
    earlier = aliased(Isolate)
    earlier_batch = aliased(UploadBatch)
    already_counted = exists().where(
        and_(
            earlier.facility_id == Isolate.facility_id,
            earlier.source_record_hash == Isolate.source_record_hash,
            earlier.revision < Isolate.revision,
            earlier_batch.id == earlier.upload_batch_id,
            earlier_batch.status == BatchStatus.ACCEPTED,
        )
    )
    held_rows = db.execute(
        select(already_counted.label("correction"), func.count())
        .select_from(Isolate)
        .join(UploadBatch, UploadBatch.id == Isolate.upload_batch_id)
        .where(
            Isolate.facility_id == facility.id,
            Isolate.superseded_at.is_(None),
            UploadBatch.status.in_(AWAITING_REVIEW),
        )
        .group_by("correction")
    ).all()
    held_corrections = sum(count for correction, count in held_rows if correction)
    held_new = sum(count for correction, count in held_rows if not correction)

    batches_awaiting_review = (
        db.scalar(
            select(func.count(UploadBatch.id)).where(
                UploadBatch.facility_id == facility.id,
                UploadBatch.status.in_(AWAITING_REVIEW),
            )
        )
        or 0
    )

    return FacilityStanding(
        facility_code=facility.code,
        facility_name=facility.name,
        facility_status=facility.status.value,
        whonet_config_version=facility.whonet_config_version,
        in_figures=int(in_figures or 0),
        held_new=held_new,
        held_corrections=held_corrections,
        batches_awaiting_review=batches_awaiting_review,
        coverage_start=coverage_start,
        coverage_end=coverage_end,
        last_accepted_upload_at=facility.last_accepted_upload_at,
    )


def standing_for(db: Session, facility_id: uuid.UUID) -> FacilityStanding | None:
    facility = db.get(Facility, facility_id)
    return facility_standing(db, facility) if facility is not None else None
