"""Controlled vocabularies shared across the AMRSS data model.

These are stored as native PostgreSQL enums so the database itself rejects values
outside the vocabulary. Adding a member is a migration, deliberately.
"""

from enum import StrEnum


class OrganismKingdom(StrEnum):
    """Bacterial and fungal surveillance are co-equal, first-class data types (SDD 1.5)."""

    BACTERIA = "bacteria"
    FUNGI = "fungi"


class SirResult(StrEnum):
    """AST interpretation as reported by the source laboratory.

    AMRSS v1 records the laboratory's interpretation rather than re-interpreting
    MIC or zone values against breakpoints; the breakpoint edition used is carried
    on the batch. SDD (docs/STANDARDS.md, CLSI M100 row).
    """

    SUSCEPTIBLE = "S"
    INTERMEDIATE = "I"
    RESISTANT = "R"
    SUSCEPTIBLE_DOSE_DEPENDENT = "SDD"
    NON_SUSCEPTIBLE = "NS"
    #: The agent was set up but produced no usable interpretation — contaminated
    #: plate, unreadable zone, test not completed. Retained rather than discarded
    #: so that "tested" and "interpretable" counts can both be reported honestly
    #: (SDD 4.2). Dropping these at ingestion would make every denominator
    #: unauditable against the source laboratory's own records.
    NOT_INTERPRETABLE = "NI"
    #: A quantitative measurement (zone diameter or MIC) recorded without an
    #: interpretation. Real WHONET exports frequently carry only millimetre
    #: readings, so this is the common case rather than an edge case. Kept
    #: distinct from NOT_INTERPRETABLE, which means the test produced nothing
    #: usable: a pending result is good data awaiting a breakpoint, and lumping
    #: the two together would hide how much of the panel is recoverable.
    PENDING_INTERPRETATION = "PI"

    @property
    def is_interpretable(self) -> bool:
        """Whether the result belongs in a susceptibility denominator.

        A pending measurement is excluded until breakpoints resolve it. Counting
        it would require guessing a category from a raw millimetre reading, which
        is precisely the judgement AMRSS refuses to make on a laboratory's behalf.
        """
        return self not in (SirResult.NOT_INTERPRETABLE, SirResult.PENDING_INTERPRETATION)

    @property
    def awaits_interpretation(self) -> bool:
        return self is SirResult.PENDING_INTERPRETATION

    @property
    def counts_as_susceptible(self) -> bool:
        """CLSI M39 counts only S toward %S.

        SDD is susceptible at increased exposure, not at standard dosing, and is
        excluded from the numerator — reporting it as susceptible would overstate
        the coverage a clinician can expect from a standard regimen.
        """
        return self is SirResult.SUSCEPTIBLE


class AgeBand(StrEnum):
    """SDD 3.1, in the Ghana Health Service grouping. Exact age never travels.

    The bands are the national ones, so a figure from this platform can be set
    beside a figure from any other national report without rebanding either.
    The paediatric end is where they differ most from a generic surveillance
    grouping, and the difference is clinical: a neonate's flora, its exposures
    and the agents it may be given are not an infant's, which are not a
    toddler's, and a single "under 5" hides all three.

    ``UNDER_1_UNSPECIFIED`` is the honest answer where a file records whole
    years and nothing finer. An age of 0 in WHONET's ``AGE`` column could be two
    days or eleven months; without a date of birth the laboratory cannot say
    which, and the platform must not guess. A facility that maps a date of birth
    never produces it — see ``bandAge`` in the uploader.
    """

    UNDER_28_DAYS = "<28d"
    FROM_1_TO_11_MONTHS = "1-11m"
    #: Under one year, where only whole years were recorded.
    UNDER_1_UNSPECIFIED = "<1y"
    FROM_1_TO_4 = "1-4"
    FROM_5_TO_9 = "5-9"
    FROM_10_TO_14 = "10-14"
    FROM_15_TO_19 = "15-19"
    FROM_20_TO_24 = "20-24"
    FROM_25_TO_29 = "25-29"
    FROM_30_TO_34 = "30-34"
    FROM_35_TO_39 = "35-39"
    FROM_40_TO_44 = "40-44"
    FROM_45_TO_49 = "45-49"
    FROM_50_TO_54 = "50-54"
    FROM_55_TO_59 = "55-59"
    FROM_60_TO_64 = "60-64"
    FROM_65_TO_69 = "65-69"
    FROM_70_TO_74 = "70-74"
    FROM_75_TO_79 = "75-79"
    FROM_80 = "80+"
    UNKNOWN = "unknown"

    @property
    def label(self) -> str:
        """How the band is written on a screen or in a report."""
        return AGE_BAND_LABELS[self]


#: Spelt out rather than derived from the value, because the three youngest
#: bands and ``unknown`` do not read as age ranges on their own.
AGE_BAND_LABELS: dict[AgeBand, str] = {
    AgeBand.UNDER_28_DAYS: "Under 28 days",
    AgeBand.FROM_1_TO_11_MONTHS: "1-11 months",
    AgeBand.UNDER_1_UNSPECIFIED: "Under 1 year (age in years only)",
    AgeBand.FROM_1_TO_4: "1-4 years",
    AgeBand.FROM_5_TO_9: "5-9 years",
    AgeBand.FROM_10_TO_14: "10-14 years",
    AgeBand.FROM_15_TO_19: "15-19 years",
    AgeBand.FROM_20_TO_24: "20-24 years",
    AgeBand.FROM_25_TO_29: "25-29 years",
    AgeBand.FROM_30_TO_34: "30-34 years",
    AgeBand.FROM_35_TO_39: "35-39 years",
    AgeBand.FROM_40_TO_44: "40-44 years",
    AgeBand.FROM_45_TO_49: "45-49 years",
    AgeBand.FROM_50_TO_54: "50-54 years",
    AgeBand.FROM_55_TO_59: "55-59 years",
    AgeBand.FROM_60_TO_64: "60-64 years",
    AgeBand.FROM_65_TO_69: "65-69 years",
    AgeBand.FROM_70_TO_74: "70-74 years",
    AgeBand.FROM_75_TO_79: "75-79 years",
    AgeBand.FROM_80: "80 years and over",
    AgeBand.UNKNOWN: "Age not recorded",
}


#: Each band as a range, so a client can band an age the platform's way
#: without knowing the bands in advance.
#:
#: This is what the ingestion contract publishes, and the reason it exists: an
#: uploader that hardcoded the bands stopped uploading the day they changed.
#: An uploader that reads them from here bands the way the platform it is
#: talking to expects, whichever release either side is on.
#:
#: ``precision`` says which kind of age a band can be computed from.
#: ``date_of_birth`` bands need days, which only a date of birth gives;
#: ``years`` is the band for an age recorded only in whole years where that
#: cannot be resolved further; ``any`` works from either. Bounds are inclusive.
#: A band with no bounds is the fallback.
AGE_BAND_RANGES: dict[AgeBand, dict[str, int | str | None]] = {
    AgeBand.UNDER_28_DAYS: {"min_days": 0, "max_days": 27, "precision": "date_of_birth"},
    AgeBand.FROM_1_TO_11_MONTHS: {"min_days": 28, "max_years": 0, "precision": "date_of_birth"},
    AgeBand.UNDER_1_UNSPECIFIED: {"min_years": 0, "max_years": 0, "precision": "years"},
    AgeBand.FROM_1_TO_4: {"min_years": 1, "max_years": 4, "precision": "any"},
    **{
        band: {"min_years": low, "max_years": low + 4, "precision": "any"}
        for band, low in (
            (AgeBand.FROM_5_TO_9, 5),
            (AgeBand.FROM_10_TO_14, 10),
            (AgeBand.FROM_15_TO_19, 15),
            (AgeBand.FROM_20_TO_24, 20),
            (AgeBand.FROM_25_TO_29, 25),
            (AgeBand.FROM_30_TO_34, 30),
            (AgeBand.FROM_35_TO_39, 35),
            (AgeBand.FROM_40_TO_44, 40),
            (AgeBand.FROM_45_TO_49, 45),
            (AgeBand.FROM_50_TO_54, 50),
            (AgeBand.FROM_55_TO_59, 55),
            (AgeBand.FROM_60_TO_64, 60),
            (AgeBand.FROM_65_TO_69, 65),
            (AgeBand.FROM_70_TO_74, 70),
            (AgeBand.FROM_75_TO_79, 75),
        )
    },
    AgeBand.FROM_80: {"min_years": 80, "max_years": None, "precision": "any"},
    AgeBand.UNKNOWN: {"precision": "any"},
}


class Sex(StrEnum):
    MALE = "male"
    FEMALE = "female"
    UNKNOWN = "unknown"


class CareSetting(StrEnum):
    INPATIENT = "IPD"
    OUTPATIENT = "OPD"
    UNKNOWN = "unknown"


class FacilityStatus(StrEnum):
    """Enrollment lifecycle (SDD 9.2). Only ACTIVE facilities are eligible to
    contribute to the verified regional antibiogram."""

    PENDING = "pending"
    UNDER_VERIFICATION = "under_verification"
    ACTIVE = "active"
    SUSPENDED = "suspended"
    INACTIVE = "inactive"
    RETIRED = "retired"


class BatchStatus(StrEnum):
    """Upload lifecycle (SDD 9.6). Accepted data is never hard-deleted."""

    STAGED = "staged"
    QC_HOLD = "qc_hold"
    ACCEPTED = "accepted"
    QUARANTINED = "quarantined"
    RETRACTED = "retracted"
    REJECTED = "rejected"


class QcStatus(StrEnum):
    SATISFACTORY = "satisfactory"
    UNSATISFACTORY = "unsatisfactory"
    NOT_SUBMITTED = "not_submitted"
    EXPIRED = "expired"


class EqaStatus(StrEnum):
    SATISFACTORY = "satisfactory"
    UNSATISFACTORY = "unsatisfactory"
    NOT_SUBMITTED = "not_submitted"
    EXPIRED = "expired"


class ReportPeriod(StrEnum):
    """Reporting cadences AMRSS publishes on (SDD 9.7)."""

    MONTHLY = "monthly"
    QUARTERLY = "quarterly"
    ANNUAL = "annual"
    #: An arbitrary range someone asked for. Kept distinct from the scheduled
    #: cadences so a listing can show which reports are the official series and
    #: which are one-off extracts.
    AD_HOC = "ad_hoc"


class UploadSchedule(StrEnum):
    """Facility-configurable reporting cadence (SDD 4.4)."""

    WEEKLY = "weekly"
    FORTNIGHTLY = "fortnightly"
    MONTHLY = "monthly"
    CUSTOM = "custom"


class Role(StrEnum):
    """SDD 7. Enforced at the API layer, never solely in the UI.

    Authority runs national → regional → facility, and each level is bounded by
    the one above it:

    - ``superadmin`` is **national**. It holds every permission the platform
      defines, and it is the only role that can bring a new regional block into
      existence or publish the breakpoint table the whole programme reads. It
      may sit in a facility or a block, and it may sit in neither — a national
      programme office is not a laboratory, and forcing it to pretend otherwise
      would put a national account inside one region's data.
    - ``regional_amr_administrator`` is **regional**. It is the overall
      authority *within its own block* and nowhere else: it enrols the block's
      facilities, administers the block's accounts, and cannot see or touch
      another region. It previously created blocks; that is now national.
    - ``district_amr_administrator`` is **district**. The same relationship to a
      region that a region has to the country: it runs the laboratories of one
      district, reviews what they submit, and administers their accounts. It
      cannot see a neighbouring district, and the things that define how the
      *block* operates — its alerting, its methodology, its dictionary, its
      quality gating — stay with the region, because a district changing them
      would change figures outside itself.
    - everything below is facility- or function-scoped as before.

    Three values are retained in the database enum for historical audit rows but
    are no longer assignable: ``system_administrator``, reassigned by the
    20260817 migration, and ``data_steward`` and ``auditor``, reassigned by the
    20261205 one. The data steward's powers now sit with the two administrator
    tiers, which already held most of them; the audit trail is read by the
    national authority alone.

    What an account may *read* is no longer implied by its role — see
    ``ViewScope`` — and what it may do is its role's permissions plus whatever
    an administrator has granted or revoked for it individually.
    """

    LABORATORY_STAFF = "laboratory_staff"
    FACILITY_ADMINISTRATOR = "facility_administrator"
    DISTRICT_AMR_ADMINISTRATOR = "district_amr_administrator"
    REGIONAL_AMR_ADMINISTRATOR = "regional_amr_administrator"
    #: The national authority. Deliberately last in declaration order but first
    #: in precedence — see ``amrss.security.permissions.ROLE_RANK``.
    SUPERADMIN = "superadmin"
    CLINICIAN = "clinician"


class ViewScope(StrEnum):
    """How far an account may *read*, as distinct from how far it may act.

    The two were one thing until they could not be. A laboratory scientist
    contributes to one laboratory and must not touch another; but reading only
    their own facility's figures tells them nothing about the district they
    prescribe into, and a resistance pattern is only a pattern across
    laboratories. So the write boundary stays at the facility and the read
    boundary becomes a separate, grantable property of the account.

    Stored on ``app_user.view_scope``. ``NULL`` there means "whatever this role
    defaults to" (see ``amrss.security.permissions.DEFAULT_VIEW_SCOPE``) rather
    than a scope of its own, so changing a role's default moves every account
    that never had one set explicitly.

    The order of the members is the order of width, and
    ``amrss.security.permissions.SCOPE_RANK`` depends on it: an administrator
    may never grant a scope wider than its own.
    """

    FACILITY = "facility"
    DISTRICT = "district"
    REGIONAL = "regional"
    NATIONAL = "national"


class GrantEffect(StrEnum):
    """Whether a per-user permission entry adds a permission or takes one away.

    Both directions are needed and neither is the other's absence. A grant is
    how a named scientist gets ``REVIEW_MAPPING`` without being made an
    administrator; a revocation is how one loses ``UPLOAD_SUBMIT`` without being
    moved out of the role that defines their job. Deleting the row is a third
    thing — "no opinion, follow the role" — and it must stay distinguishable
    from an explicit refusal.
    """

    GRANT = "grant"
    REVOKE = "revoke"


class MethodologyComponent(StrEnum):
    """Everything that can change the value of a published statistic (ADR-0003)."""

    ANTIBIOGRAM = "antibiogram"
    DEDUPLICATION = "deduplication"
    SUPPRESSION = "suppression"
    QC_RULES = "qc_rules"
    EMERGING_SIGNAL_TRIGGER = "emerging_signal_trigger"
    PHENOTYPE_FLAGS = "phenotype_flags"
    AST_BREAKPOINTS = "ast_breakpoints"
    ANALYTICS_ENGINE = "analytics_engine"
    LINKAGE_HASH = "linkage_hash"


class DictionaryEntityType(StrEnum):
    ORGANISM = "organism"
    ANTIBIOTIC = "antibiotic"
    SPECIMEN_TYPE = "specimen_type"


class QcFindingSeverity(StrEnum):
    """Tier-3 automated data QC outcomes (SDD 6.4).

    ERROR blocks acceptance. WARNING holds the batch for Data Steward review.
    INFO is recorded for the quality profile without affecting the lifecycle.
    """

    INFO = "info"
    WARNING = "warning"
    ERROR = "error"


class MappingStatus(StrEnum):
    """Facility code mappings into the canonical dictionary require Data Steward
    approval before the mapped data contributes to aggregates (SDD 3.4)."""

    PROPOSED = "proposed"
    APPROVED = "approved"
    REJECTED = "rejected"


class FacilityChangeStatus(StrEnum):
    """Where a proposed change to a facility's details has got to.

    A laboratory knows its own name, its contact and where it stands better
    than head office does, but the facility register is programme
    infrastructure: it is what regional and national figures are grouped by.
    So the laboratory proposes and an administrator above it decides.
    """

    PENDING = "pending"
    APPROVED = "approved"
    REJECTED = "rejected"
    #: Taken back by the laboratory before anybody ruled on it.
    WITHDRAWN = "withdrawn"


class AntimicrobialClass(StrEnum):
    """Grouping used for antibiogram row ordering and the Antibiotic Explorer."""

    PENICILLIN = "penicillin"
    BETA_LACTAM_INHIBITOR = "beta_lactam_inhibitor_combination"
    CEPHALOSPORIN = "cephalosporin"
    CARBAPENEM = "carbapenem"
    MONOBACTAM = "monobactam"
    AMINOGLYCOSIDE = "aminoglycoside"
    FLUOROQUINOLONE = "fluoroquinolone"
    MACROLIDE = "macrolide"
    LINCOSAMIDE = "lincosamide"
    TETRACYCLINE = "tetracycline"
    GLYCOPEPTIDE = "glycopeptide"
    OXAZOLIDINONE = "oxazolidinone"
    FOLATE_INHIBITOR = "folate_pathway_inhibitor"
    NITROFURAN = "nitrofuran"
    POLYMYXIN = "polymyxin"
    PHENICOL = "phenicol"
    AZOLE = "azole"
    ECHINOCANDIN = "echinocandin"
    POLYENE = "polyene"
    PYRIMIDINE_ANALOGUE = "pyrimidine_analogue"
    OTHER = "other"


class FieldGroup(StrEnum):
    """Where a header sits on the mapping screen.

    Grouped the way a technologist reads a WHONET record rather than the way
    the database stores it: somebody matching columns works down the entry
    form, and a list of forty fields in alphabetical order is a list nobody
    finishes.
    """

    PATIENT = "patient"
    SPECIMEN = "specimen"
    ORGANISM = "organism"
    RESULT = "result"
    CONTEXT = "context"


class FieldType(StrEnum):
    """What a mapped column is expected to hold.

    Used to warn when a mapping is probably wrong — a date field pointed at a
    column of ward names reads as valid until a year of data has been
    misfiled — and to decide which column a custom value is stored in.
    """

    TEXT = "text"
    DATE = "date"
    INTEGER = "integer"
    DECIMAL = "decimal"
    CODE = "code"


class FieldTransmission(StrEnum):
    """Whether a field's values leave the laboratory.

    ``LOCAL`` is the default and the safe one: the value is read, shown on the
    bench and never sent. ``SURVEILLANCE`` means the platform stores it, which
    is a decision a superadmin takes deliberately and the audit trail records.
    """

    LOCAL = "local"
    SURVEILLANCE = "surveillance"
