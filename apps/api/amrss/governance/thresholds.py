"""The three numbers that decide what a figure is allowed to say.

They are three because they answer three different questions, and a programme
that conflates them will get one of them wrong:

- **The reporting threshold** (``antibiogram.minimum_isolates``) is a
  statistical judgement. Below it a percentage is arithmetic rather than
  evidence: four isolates, three susceptible, is not "75% susceptible", it is
  four isolates. CLSI M39 suggests 30; programmes that would rather publish
  wider coverage with weaker numbers use 20.
- **The map threshold** (``map.resistance_bands.minimum_isolates``) is a
  cartographic one. A facility drawn green because it reported four susceptible
  isolates is the single most misleading thing the map can do, so below it the
  pin is grey. It is separate from the reporting threshold because a map and a
  table fail differently: a table can print "n=4" beside the cell, a pin has
  only its colour.
- **The small-cell floor** (``suppression.small_cell_threshold``) is neither.
  It is a privacy control. In a district breakdown "1 of 2 resistant" can
  identify a patient to anybody who knows who was admitted that week, and no
  statistical argument reaches that. It is the one number here that protects a
  person rather than a conclusion.

**A change publishes a new methodology version; it never edits one.** Every
published figure carries the id of the rule set that produced it (ADR-0003),
so a threshold edited in place would silently rewrite the meaning of numbers
already circulating in reports and ministerial briefings. Publishing instead
leaves the old version intact and effective for the dates it governed.

**What is published governs every figure, whatever period the data covers.**
This is a surveillance platform, not a published antibiogram: the engine
resolves one rule set — the one in force now — and recomputes from the isolates
each time it is asked, so a threshold moved this morning is applied to last
year's records and to results that arrive this afternoon alike. Nothing is
stored pre-computed under an older rule, and nothing has to be rebuilt.

That is also why an effective date in the past is accepted. It records the date
the programme considers the rule to apply from — for a figure being prepared
against a period already closed, say — and changes nothing about the fact that
the rule is in force from the moment it is published. Publishing closes the
version it replaces at the day before the new one takes effect, so the record
of which rule governed which dates stays true and the engine cannot read a
superseded one.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from amrss import platform_settings
from amrss.models import MethodologyVersion
from amrss.models.enums import MethodologyComponent

#: Below this the reporting threshold stops being conservative and starts being
#: absent: n=1 would publish "100% susceptible" off one isolate.
MINIMUM_REPORTING_THRESHOLD = 5
MAXIMUM_REPORTING_THRESHOLD = 1000

#: The floor on the privacy floor. At 2, "1 of 2 resistant" publishes, and in a
#: district with one laboratory that is a sentence about one patient.
MINIMUM_SMALL_CELL = 2
MAXIMUM_SMALL_CELL = 100

#: What the small-cell floor is understood to protect at the value it ships
#: with. Lowering it below this is allowed, and says so on the way through.
RECOMMENDED_SMALL_CELL = 5


class ThresholdValidationError(ValueError):
    """A value that cannot be published, with a message meant for a person."""


@dataclass(frozen=True)
class ThresholdValue:
    """One number, with enough provenance to say where it came from."""

    value: int | float
    #: The methodology version or setting in force, for the console to display.
    source: str
    #: True while the value is the one the platform shipped with.
    is_default: bool
    effective_from: str | None = None
    approved_by: str | None = None


@dataclass(frozen=True)
class ThresholdSet:
    """Every threshold a superadmin may move, as it stands now."""

    reporting: ThresholdValue
    small_cell: ThresholdValue
    map_minimum: ThresholdValue
    map_amber_at: ThresholdValue
    map_red_at: ThresholdValue


@dataclass(frozen=True)
class ThresholdChange:
    """What a publish actually did, in the words the console reports back."""

    published_versions: list[str]
    changed_settings: list[str]
    notes: list[str]


def _effective(db: Session, component: MethodologyComponent) -> MethodologyVersion | None:
    """The unscoped version in force today for one component.

    Unscoped only: this page is national authority changing the national rule.
    A block that has been given its own version keeps it, and keeps it visibly
    — the console says so rather than appearing to change something it did not.
    """
    today = date.today()
    return db.scalars(
        select(MethodologyVersion)
        .where(
            MethodologyVersion.component == component,
            MethodologyVersion.regional_block_id.is_(None),
            MethodologyVersion.effective_from <= today,
            # A version closed by a later publication is no longer the rule,
            # even though its start date has passed. Without this the page
            # would report a threshold the engine has stopped reading.
            or_(
                MethodologyVersion.effective_until.is_(None),
                MethodologyVersion.effective_until >= today,
            ),
        )
        .order_by(
            # Matches ``amrss.analytics.methodology.resolve``, which this must
            # agree with or the console would edit one rule and the engine
            # would read another.
            MethodologyVersion.effective_from.desc(),
            MethodologyVersion.version.desc(),
        )
        .limit(1)
    ).first()


def read_thresholds(db: Session) -> ThresholdSet:
    """The three numbers in force, for the page that edits them."""
    antibiogram = _effective(db, MethodologyComponent.ANTIBIOGRAM)
    suppression = _effective(db, MethodologyComponent.SUPPRESSION)
    bands = platform_settings.resolve(db, platform_settings.RESISTANCE_BANDS)

    stored_band = db.scalars(
        select(platform_settings.PlatformSetting).where(
            platform_settings.PlatformSetting.key == platform_settings.RESISTANCE_BANDS,
            platform_settings.PlatformSetting.regional_block_id.is_(None),
        )
    ).first()
    band_is_default = stored_band is None

    def _from_version(row: MethodologyVersion | None, key: str, fallback: int) -> ThresholdValue:
        if row is None:
            return ThresholdValue(value=fallback, source="not configured", is_default=True)
        return ThresholdValue(
            value=int(row.parameters.get(key, fallback)),
            source=row.version,
            is_default=row.is_provisional,
            effective_from=row.effective_from.isoformat(),
            approved_by=row.approved_by,
        )

    def _from_band(key: str, fallback: float) -> ThresholdValue:
        return ThresholdValue(
            value=bands.get(key, fallback),
            source="map.resistance_bands",
            is_default=band_is_default,
            approved_by=stored_band.updated_by_label if stored_band else None,
        )

    return ThresholdSet(
        reporting=_from_version(antibiogram, "minimum_isolates", 30),
        small_cell=_from_version(suppression, "small_cell_threshold", 5),
        map_minimum=_from_band("minimum_isolates", 30.0),
        map_amber_at=_from_band("amber_at", 20.0),
        map_red_at=_from_band("red_at", 40.0),
    )


def _next_version(db: Session, component: MethodologyComponent, on: date) -> str:
    """A version string unique within the component, and legible to a person.

    Dated rather than counted, because the question an epidemiologist asks of a
    figure is "which rules were in force when this was computed", and a date
    answers it without a lookup. A second publication on the same day gets a
    suffix.
    """
    stem = on.isoformat()
    taken = set(
        db.scalars(
            select(MethodologyVersion.version).where(MethodologyVersion.component == component)
        ).all()
    )
    if stem not in taken:
        return stem
    # Zero-padded, because the resolver breaks a same-date tie on this string:
    # unpadded, ``.10`` would sort below ``.2`` and the tenth publication of
    # the day would silently lose to the second.
    for attempt in range(2, 100):
        candidate = f"{stem}.{attempt:02d}"
        if candidate not in taken:
            return candidate
    raise ThresholdValidationError(
        "This rule has already been republished a hundred times today. "
        "Choose a later effective date."
    )


def _publish(
    db: Session,
    *,
    component: MethodologyComponent,
    parameters: dict[str, Any],
    description: str,
    effective_from: date,
    actor_label: str,
) -> MethodologyVersion:
    _close_what_this_replaces(db, component=component, effective_from=effective_from)

    version = MethodologyVersion(
        component=component,
        version=_next_version(db, component, effective_from),
        effective_from=effective_from,
        description=description,
        parameters=parameters,
        regional_block_id=None,
        # Published by a named national administrator through the console, which
        # is what "approved" means here. The seeded rule sets are the provisional
        # ones, and this is the act that replaces one.
        is_provisional=False,
        approved_by=actor_label,
        approved_on=date.today(),
    )
    db.add(version)
    db.flush()
    return version


def _close_what_this_replaces(
    db: Session,
    *,
    component: MethodologyComponent,
    effective_from: date,
) -> date:
    """End every unscoped version this one supersedes, and say when.

    The resolver picks the in-force version with the latest start date, which
    is right until a rule is published with a date in the past: without this,
    a threshold backdated to last June would sit underneath the one it was
    meant to replace and change nothing on any screen — the worst possible
    outcome, because the console would report it as published.

    Closing is the honest way to express it. The superseded rule did govern
    until now, so it is ended the day before the new one takes effect, or
    yesterday where the new one is backdated. Nothing is deleted or rewritten;
    a figure computed last week is still explained by the version that was in
    force last week, which is what ADR-0003 asks for.

    A rule replaced on the day it took effect is recorded as ending the day
    before it began. The table's grain is a day and it governed for part of
    one, so there is no range that states it; "it never governed a day of
    reporting" is the truest thing a date column can say about it.

    A version whose start date has not arrived is left alone. It is a decision
    the programme scheduled, the console shows it as such, and cancelling it
    silently from an unrelated publication would be the same quiet failure in
    the other direction.
    """
    today = date.today()
    cutoff = max(effective_from, today)
    ends_on = cutoff - timedelta(days=1)

    superseded = db.scalars(
        select(MethodologyVersion).where(
            MethodologyVersion.component == component,
            MethodologyVersion.regional_block_id.is_(None),
            # Everything that is in force, or will be before the new rule
            # starts. The second half matters on its own: a rule published
            # this morning starts today, and a rule backdated this afternoon
            # has to supersede it even though their start dates are equal.
            MethodologyVersion.effective_from <= max(ends_on, today),
            or_(
                MethodologyVersion.effective_until.is_(None),
                MethodologyVersion.effective_until > ends_on,
            ),
        )
    ).all()
    for row in superseded:
        row.effective_until = ends_on
    return ends_on


def publish_thresholds(
    db: Session,
    *,
    reporting: int,
    small_cell: int,
    reason: str,
    actor_label: str,
    effective_from: date | None = None,
) -> ThresholdChange:
    """Put a new set of thresholds in force, and say what changed.

    Idempotent in the sense that matters: a number submitted unchanged
    publishes nothing. Saving the page without editing it must not append a
    methodology version, or the version history stops being a record of
    decisions and becomes a record of page visits.
    """
    reason = reason.strip()
    if len(reason) < 3:
        raise ThresholdValidationError(
            "Say why the threshold is changing. It is recorded against the rule set and is "
            "what an epidemiologist reads when a figure moves."
        )

    if not MINIMUM_REPORTING_THRESHOLD <= reporting <= MAXIMUM_REPORTING_THRESHOLD:
        raise ThresholdValidationError(
            f"The reporting threshold must be between {MINIMUM_REPORTING_THRESHOLD} and "
            f"{MAXIMUM_REPORTING_THRESHOLD} isolates."
        )
    if not MINIMUM_SMALL_CELL <= small_cell <= MAXIMUM_SMALL_CELL:
        raise ThresholdValidationError(
            f"The small-cell floor must be between {MINIMUM_SMALL_CELL} and "
            f"{MAXIMUM_SMALL_CELL} isolates."
        )
    if small_cell > reporting:
        # Not an arbitrary ordering rule. The floor withholds a count; the
        # reporting threshold withholds a percentage computed from counts. A
        # floor above it would suppress cells the antibiogram had already
        # published a percentage for, which reads as a bug on screen.
        raise ThresholdValidationError(
            "The small-cell floor cannot sit above the reporting threshold: the antibiogram "
            "would publish a percentage for a cell the breakdowns refuse to count."
        )

    effective_from = effective_from or date.today()

    current = read_thresholds(db)
    published: list[str] = []
    changed: list[str] = []
    notes: list[str] = []

    if int(current.reporting.value) != reporting:
        row = _effective(db, MethodologyComponent.ANTIBIOGRAM)
        parameters = dict(row.parameters) if row else {"confidence_level": 0.95}
        parameters["minimum_isolates"] = reporting
        version = _publish(
            db,
            component=MethodologyComponent.ANTIBIOGRAM,
            parameters=parameters,
            description=(
                f"Reporting threshold set to n≥{reporting} "
                f"(was n≥{int(current.reporting.value)}). {reason}"
            ),
            effective_from=effective_from,
            actor_label=actor_label,
        )
        published.append(f"antibiogram {version.version}")

    if int(current.small_cell.value) != small_cell:
        row = _effective(db, MethodologyComponent.SUPPRESSION)
        parameters = dict(row.parameters) if row else {"applies_to": "cross_facility_views"}
        parameters["small_cell_threshold"] = small_cell
        version = _publish(
            db,
            component=MethodologyComponent.SUPPRESSION,
            parameters=parameters,
            description=(
                f"Small-cell floor set to n<{small_cell} "
                f"(was n<{int(current.small_cell.value)}). {reason}"
            ),
            effective_from=effective_from,
            actor_label=actor_label,
        )
        published.append(f"suppression {version.version}")
        if small_cell < RECOMMENDED_SMALL_CELL:
            notes.append(
                f"The small-cell floor is now below n<{RECOMMENDED_SMALL_CELL}. District and "
                "regional breakdowns will publish cells small enough to identify a patient to "
                "someone who knows who was admitted."
            )

    # The map's own grey-out threshold is deliberately not written here. It
    # belongs to ``map.resistance_bands``, which the Settings page already
    # owns, and a second form writing the same setting row would mean whichever
    # was saved last silently reverted the other. This page reports it so all
    # three can be read together, and links to the one place that sets it.

    if published and effective_from < date.today():
        notes.append(
            f"Recorded as in force from {effective_from.isoformat()}. Every figure on the "
            "platform already obeys it: the engine recomputes from the isolates under the rule "
            "in force now, whatever period the data covers."
        )

    if not published and not changed:
        notes.append("Nothing changed, so no new rule set was published.")

    return ThresholdChange(published_versions=published, changed_settings=changed, notes=notes)
