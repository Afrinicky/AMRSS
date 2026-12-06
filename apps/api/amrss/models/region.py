"""Geography and enrollment.

Region is a configuration entity, not an identity (ADR-0002). Nothing in this
module — or anywhere in application source — names a specific region.
"""

import uuid
from datetime import date, datetime

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    Float,
    ForeignKey,
    String,
    Text,
    UniqueConstraint,
    false,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column, relationship

from amrss.models.base import Base, TimestampMixin, pg_enum, pk_column
from amrss.models.enums import (
    EqaStatus,
    FacilityChangeStatus,
    FacilityStatus,
    QcStatus,
    UploadSchedule,
)


class RegionalBlock(Base, TimestampMixin):
    """A governed surveillance block. Adding one is an administrative action
    (SDD 9.3), never a code change."""

    __tablename__ = "regional_block"

    id: Mapped[uuid.UUID] = pk_column()
    code: Mapped[str] = mapped_column(String(16), unique=True, nullable=False)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    governing_body: Mapped[str] = mapped_column(String(256), nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="active")
    activated_at: Mapped[date | None] = mapped_column(Date)

    #: WHONET configuration standard this block's facilities are expected to run
    #: (SDD 3.5). Uploads declaring a different version are flagged, not silently
    #: accepted or rejected.
    whonet_config_standard: Mapped[str | None] = mapped_column(String(64))

    #: Which published boundary this block is drawn as on the map, by ISO 3166-2
    #: code — the key in the bundled geography file, not a name (ADR-0002).
    #:
    #: Nullable, and that is the point: a block with no boundary linked is still
    #: a working block. It simply does not appear on the map, which is honest —
    #: a surveillance block need not be coterminous with an administrative
    #: region, and inventing a shape for one that is not would be a worse
    #: failure than leaving it off.
    boundary_code: Mapped[str | None] = mapped_column(String(16), index=True)

    districts: Mapped[list["District"]] = relationship(back_populates="regional_block")


class District(Base, TimestampMixin):
    __tablename__ = "district"
    __table_args__ = (UniqueConstraint("regional_block_id", "name"),)

    id: Mapped[uuid.UUID] = pk_column()
    regional_block_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("regional_block.id"), nullable=False, index=True
    )
    name: Mapped[str] = mapped_column(String(128), nullable=False)

    #: The district's shape in the bundled geography file, e.g. ``GH-AF.tano-north``.
    #: Nullable for the same reason as the block's, and additionally because a
    #: programme may run a district the national boundary set has not caught up
    #: with — districts are created and split by legislative instrument more
    #: often than boundary data is republished.
    boundary_code: Mapped[str | None] = mapped_column(String(64), index=True)

    regional_block: Mapped[RegionalBlock] = relationship(back_populates="districts")
    facilities: Mapped[list["Facility"]] = relationship(back_populates="district")


class Facility(Base, TimestampMixin):
    __tablename__ = "facility"
    __table_args__ = (
        # A coordinate pair is one value. Half of one would place a laboratory
        # on the equator or the prime meridian — a plausible-looking lie, which
        # is worse than a visible gap.
        CheckConstraint(
            "(latitude IS NULL) = (longitude IS NULL)",
            name="coordinates_are_a_pair",
        ),
        CheckConstraint(
            "latitude IS NULL OR (latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180)",
            name="coordinates_in_range",
        ),
    )

    id: Mapped[uuid.UUID] = pk_column()
    district_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("district.id"), nullable=False, index=True
    )
    code: Mapped[str] = mapped_column(String(32), unique=True, nullable=False)
    name: Mapped[str] = mapped_column(String(256), nullable=False)
    status: Mapped[FacilityStatus] = mapped_column(
        pg_enum(FacilityStatus, "facility_status"),
        nullable=False,
        default=FacilityStatus.PENDING,
    )

    whonet_config_version: Mapped[str | None] = mapped_column(String(64))

    #: Denormalised current quality state. Authoritative history lives in
    #: qc_attestation and eqa_record; these columns exist so the gating rule
    #: (SDD 6.6) can be applied inside an aggregate query without a correlated
    #: subquery per facility. Maintained by amrss.quality.gating.
    qc_status: Mapped[QcStatus] = mapped_column(
        pg_enum(QcStatus, "qc_status"), nullable=False, default=QcStatus.NOT_SUBMITTED
    )
    qc_valid_until: Mapped[date | None] = mapped_column(Date)
    eqa_status: Mapped[EqaStatus] = mapped_column(
        pg_enum(EqaStatus, "eqa_status"), nullable=False, default=EqaStatus.NOT_SUBMITTED
    )
    eqa_valid_until: Mapped[date | None] = mapped_column(Date)

    upload_schedule: Mapped[UploadSchedule] = mapped_column(
        pg_enum(UploadSchedule, "upload_schedule"),
        nullable=False,
        default=UploadSchedule.WEEKLY,
    )
    #: Only meaningful when upload_schedule is CUSTOM.
    upload_interval_days: Mapped[int | None] = mapped_column()
    last_accepted_upload_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    #: Whether the national authority has permitted this facility to hold its
    #: own breakpoint table rather than reading the national one.
    #:
    #: Default false, and that is the design rather than a cautious default:
    #: one programme, one definition of resistance. A laboratory running a
    #: method the national table does not cover — a species-specific gradient
    #: strip, an agent added locally — needs a documented exception, and this
    #: column *is* the document. Granting it is audited; so is revoking it.
    breakpoint_override_granted: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )
    #: Why the exception was granted. Required by the API when granting, because
    #: an exception nobody wrote a reason for is one nobody can review later.
    breakpoint_override_note: Mapped[str | None] = mapped_column(Text)
    breakpoint_override_granted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    #: Where the laboratory is, in decimal degrees, WGS 84.
    #:
    #: Both nullable and both meaningless alone, so the API treats them as one
    #: value: a facility either has a position or it does not. One without is
    #: not dropped from the map — it is drawn at its district's centroid, with
    #: the map saying so — because a laboratory missing from the national
    #: picture because nobody typed its coordinates is a reporting gap that
    #: looks like a coverage gap.
    #:
    #: This is a building, not a patient. It is the one piece of location data
    #: in AMRSS that is deliberately precise, and it is published to anyone who
    #: may see the facility at all.
    latitude: Mapped[float | None] = mapped_column(Float)
    longitude: Mapped[float | None] = mapped_column(Float)

    #: Who to contact at the laboratory about its surveillance participation.
    #:
    #: Institutional, not clinical: the person holding the role, reachable
    #: about uploads and quality. Never published on the public site, and not
    #: carried in any batch — what travels with data is the facility code.
    contact_name: Mapped[str | None] = mapped_column(String(128))
    contact_email: Mapped[str | None] = mapped_column(String(256))
    contact_phone: Mapped[str | None] = mapped_column(String(64))

    mou_signed_on: Mapped[date | None] = mapped_column(Date)
    mou_reference: Mapped[str | None] = mapped_column(String(128))
    enrollment_notes: Mapped[str | None] = mapped_column(Text)

    district: Mapped[District] = relationship(back_populates="facilities")
    change_requests: Mapped[list["FacilityChangeRequest"]] = relationship(
        back_populates="facility", cascade="all, delete-orphan"
    )

    @property
    def regional_block_id(self) -> uuid.UUID:
        return self.district.regional_block_id

    def quality_is_current(self, as_of: date) -> bool:
        """Gating rule input (SDD 6.6): both QC attestation and EQA must be
        current and satisfactory for this facility's data to enter the verified
        regional or district antibiogram."""
        qc_ok = self.qc_status is QcStatus.SATISFACTORY and (
            self.qc_valid_until is None or self.qc_valid_until >= as_of
        )
        eqa_ok = self.eqa_status is EqaStatus.SATISFACTORY and (
            self.eqa_valid_until is None or self.eqa_valid_until >= as_of
        )
        return qc_ok and eqa_ok


class FacilityEnrollmentCode(Base, TimestampMixin):
    """A short code that binds a freshly installed uploader to one facility.

    The problem it solves is narrow and entirely practical. Software installed in
    a laboratory has to learn two things before it can do anything: which server
    to talk to, and which facility it is. The first is deployment configuration
    and arrives baked into the installer or from the programme's discovery
    document. The second cannot be, because one installer serves every facility
    in the country — so somebody has to say which one this machine is, and the
    only person present is a laboratory scientist who should not be asked to
    choose from a national list.

    So a regional or district administrator mints a code for a named facility and
    sends it with the installer. The scientist types it once.

    **A code is not a credential.** Redeeming one returns the facility's identity
    and the programme's addresses, and nothing else: no token, no session, no
    permission. The person still signs in with their own account afterwards. That
    is what makes it safe to redeem over an unauthenticated endpoint, and it is
    why a leaked code is an annoyance rather than a breach — the worst it
    discloses is that a facility of that name is enrolled, to somebody who
    already had a 75-bit secret for it.

    Only the hash is stored. The plaintext is returned once, at the moment of
    minting, and cannot be recovered afterwards — the same reason a password is
    not stored, applied to a thing that names a facility.
    """

    __tablename__ = "facility_enrollment_code"

    id: Mapped[uuid.UUID] = pk_column()
    facility_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("facility.id", ondelete="CASCADE"), nullable=False, index=True
    )

    #: SHA-256 of the normalised code. Indexed and unique because redemption
    #: looks a code up by its hash, and because two codes hashing alike would
    #: mean the generator had collided.
    code_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)

    #: The first group of the code, in clear. Enough to tell two outstanding
    #: codes apart in a list — "which one did I send to the district?" — without
    #: storing enough to redeem one.
    code_hint: Mapped[str] = mapped_column(String(16), nullable=False)

    #: Why it was minted and for whom, in the administrator's own words. A code
    #: nobody wrote a purpose against is one nobody can decide to revoke later.
    label: Mapped[str | None] = mapped_column(String(256))

    issued_by_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("app_user.id", ondelete="SET NULL")
    )
    #: Who minted it, kept as text as well as a foreign key, so the record
    #: survives the account being deleted.
    issued_by_label: Mapped[str] = mapped_column(String(256), nullable=False)

    #: Codes expire. One that works forever is a standing invitation sitting in
    #: an old email, and the installer it came with will have been superseded.
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)

    #: Normally one. More than one for a laboratory that genuinely runs several
    #: workstations against the same WHONET database and installs on each.
    max_redemptions: Mapped[int] = mapped_column(nullable=False, default=1)
    redemption_count: Mapped[int] = mapped_column(nullable=False, default=0)
    last_redeemed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_reason: Mapped[str | None] = mapped_column(Text)

    facility: Mapped[Facility] = relationship()

    def is_redeemable(self, now: datetime) -> bool:
        """Whether this code would be accepted right now.

        Three independent ways to be spent, and all three are checked together
        rather than at the three call sites that would each have to remember:
        revoked by hand, run out of time, or run out of uses.
        """
        if self.revoked_at is not None:
            return False
        if self.expires_at <= now:
            return False
        return self.redemption_count < self.max_redemptions


class FacilityChangeRequest(Base, TimestampMixin):
    """A change to a facility's own details, proposed by the laboratory and
    ruled on by an administrator above it.

    The facility register is not the laboratory's private record: regional and
    national figures are grouped by it, the map is drawn from it, and the code
    ties every batch ever submitted to one laboratory. A laboratory still knows
    its own name, its contact and where it stands better than head office, so
    it proposes and a district, regional or national administrator decides.

    The code is deliberately not proposable. It is the identity batches are
    tied to; changing it would orphan everything already submitted.

    Both sides of the change are stored. ``proposed`` holds only the fields
    actually being changed, so a request to correct one coordinate is not also
    a silent re-assertion of the name. ``previous`` is the snapshot of those
    same fields as they stood when the request was made, which is what makes
    the decision reviewable later and what lets a stale request be spotted:
    if the register moved on underneath it, the approver is looking at a
    different change from the one proposed.
    """

    __tablename__ = "facility_change_request"

    id: Mapped[uuid.UUID] = pk_column()
    facility_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("facility.id"), nullable=False, index=True
    )
    requested_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("app_user.id"))
    requested_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    #: Why the laboratory says the change is needed. Required by the API: a
    #: change to shared infrastructure that nobody wrote a reason for is one
    #: nobody can review later.
    reason: Mapped[str] = mapped_column(Text, nullable=False, default="")

    status: Mapped[FacilityChangeStatus] = mapped_column(
        pg_enum(FacilityChangeStatus, "facility_change_status"),
        nullable=False,
        default=FacilityChangeStatus.PENDING,
        index=True,
    )

    #: Field name → proposed value, for the fields being changed only.
    proposed: Mapped[dict] = mapped_column(JSONB, nullable=False)
    #: The same fields as they stood when the request was made.
    previous: Mapped[dict] = mapped_column(JSONB, nullable=False)

    decided_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("app_user.id"))
    decided_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    decision_reason: Mapped[str | None] = mapped_column(Text)

    facility: Mapped[Facility] = relationship(back_populates="change_requests")
