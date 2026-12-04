"""Canonical dictionary and per-facility code mapping.

The dictionary is regional-block-agnostic by design (SDD 3.4). Each facility's
WHONET configuration maps *into* it. Without this layer a future national
antibiogram would silently combine incompatible local codes.
"""

import uuid

from sqlalchemy import JSON, Boolean, ForeignKey, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from amrss.models.base import Base, TimestampMixin, pg_enum, pk_column
from amrss.models.enums import (
    AntimicrobialClass,
    DictionaryEntityType,
    MappingStatus,
    OrganismKingdom,
)


class CanonicalOrganism(Base, TimestampMixin):
    __tablename__ = "canonical_organism"

    id: Mapped[uuid.UUID] = pk_column()
    code: Mapped[str] = mapped_column(String(32), unique=True, nullable=False)
    name: Mapped[str] = mapped_column(String(256), nullable=False)
    kingdom: Mapped[OrganismKingdom] = mapped_column(
        pg_enum(OrganismKingdom, "organism_kingdom"), nullable=False
    )
    genus: Mapped[str | None] = mapped_column(String(128))
    family: Mapped[str | None] = mapped_column(String(128))
    gram_stain: Mapped[str | None] = mapped_column(String(16))
    #: Enterobacterales membership drives several screening phenotype flags.
    is_enterobacterales: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    #: CLSI organism-group names this organism belongs to, most specific first —
    #: e.g. ["Escherichia coli", "Enterobacterales"]. M100 nests species inside
    #: broader groups and a breakpoint may be defined at either level, so the
    #: lookup walks the list in order.
    #:
    #: Data, not code (ADR-0002). Mapping species to CLSI groups in Python would
    #: force a deployment every time a laboratory adds an organism or CLSI
    #: reorganises a table, and would bake one region's dictionary into the
    #: engine. It is seeded, and editable by the regional AMR team.
    clsi_organism_groups: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    #: Whether this organism is under below-threshold alert surveillance (SDD 5.2),
    #: and the same list the map treats as organisms of public health importance.
    #: Configurable by the regional AMR team, never hardcoded.
    is_organism_of_special_importance: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False
    )

    #: Which published priority group this organism sits in: ``critical``,
    #: ``high``, ``medium``, or null for one no published list names.
    #:
    #: A *fact about the literature*, not a programme decision, and that is why
    #: it is a separate column from the flag above rather than the same one.
    #: The flag says "this programme watches it" and an administrator owns it.
    #: This says "WHO put it in the critical group", which an administrator
    #: cannot make untrue by unticking a box — but which they need to see while
    #: deciding, because taking carbapenem-resistant Enterobacterales off the
    #: watch list should feel different from taking off a commensal.
    surveillance_tier: Mapped[str | None] = mapped_column(String(16))

    #: Where that tier comes from, shown beside it, e.g.
    #: "WHO Bacterial Priority Pathogens List 2024". An unattributed priority
    #: ranking is one nobody can check or argue with.
    surveillance_source: Mapped[str | None] = mapped_column(String(128))
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)


class CanonicalAntibiotic(Base, TimestampMixin):
    """Covers antibacterial and antifungal agents alike; fungal susceptibility is a
    co-equal first-class output (SDD 5.6), not a separate subsystem."""

    __tablename__ = "canonical_antibiotic"

    id: Mapped[uuid.UUID] = pk_column()
    code: Mapped[str] = mapped_column(String(32), unique=True, nullable=False)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    antimicrobial_class: Mapped[AntimicrobialClass] = mapped_column(
        pg_enum(AntimicrobialClass, "antimicrobial_class"), nullable=False
    )
    #: Which organism kingdom this agent is tested against.
    target_kingdom: Mapped[OrganismKingdom] = mapped_column(
        pg_enum(OrganismKingdom, "antibiotic_target_kingdom"), nullable=False
    )
    who_aware_category: Mapped[str | None] = mapped_column(String(16))
    atc_code: Mapped[str | None] = mapped_column(String(16))
    #: Agent code as it appears in the laboratory's loaded CLSI breakpoint table.
    #: Defaults to `code` when unset; carried separately because a facility's
    #: dictionary code and CLSI's agent abbreviation need not agree.
    clsi_agent_code: Mapped[str | None] = mapped_column(String(32))
    display_order: Mapped[int] = mapped_column(nullable=False, default=1000)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)


class CanonicalSpecimenType(Base, TimestampMixin):
    __tablename__ = "canonical_specimen_type"

    id: Mapped[uuid.UUID] = pk_column()
    code: Mapped[str] = mapped_column(String(32), unique=True, nullable=False)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    #: Site of infection is derived from specimen type (SDD 3.1) rather than
    #: collected separately, so it cannot disagree with the specimen.
    infection_site: Mapped[str] = mapped_column(String(64), nullable=False)
    is_sterile_site: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)


class FacilityCodeMapping(Base, TimestampMixin):
    """Maps one facility's local WHONET code onto a canonical dictionary entry.

    New mappings arrive as PROPOSED and require Data Steward approval (SDD 3.4,
    SDD 7) before the data they describe contributes to any aggregate.
    """

    __tablename__ = "facility_code_mapping"
    __table_args__ = (UniqueConstraint("facility_id", "entity_type", "local_code"),)

    id: Mapped[uuid.UUID] = pk_column()
    facility_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("facility.id"), nullable=False, index=True
    )
    entity_type: Mapped[DictionaryEntityType] = mapped_column(
        pg_enum(DictionaryEntityType, "dictionary_entity_type"), nullable=False
    )
    local_code: Mapped[str] = mapped_column(String(64), nullable=False)
    local_label: Mapped[str | None] = mapped_column(String(256))
    canonical_code: Mapped[str | None] = mapped_column(String(32))
    status: Mapped[MappingStatus] = mapped_column(
        pg_enum(MappingStatus, "mapping_status"),
        nullable=False,
        default=MappingStatus.PROPOSED,
    )
    reviewed_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("app_user.id"))
    review_note: Mapped[str | None] = mapped_column(Text)
    #: Count of records seen carrying this local code, so a steward can triage the
    #: mapping queue by impact rather than alphabetically.
    observed_record_count: Mapped[int] = mapped_column(nullable=False, default=0)
