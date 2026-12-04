"""What a laboratory looks like on the surveillance map.

The map answers one question per place — *how resistant is what this
laboratory is reporting, and is it reporting anything that warrants attention
on its own* — and answers it with the same numbers the antibiogram would give
for that laboratory. Nothing here recomputes susceptibility; it reuses
``statistics.summarise`` over the panels the loader already returned, so a pin
and the antibiogram behind it can never disagree.

Three deliberate choices:

**The proportion is non-susceptibility across the whole panel**, not one
organism-agent cell. A pin is a glance, and the glance a surveillance officer
wants is "is this site's resistance burden ordinary or not". Picking a single
sentinel combination would make the colour depend on which agents that
laboratory happens to test.

**A thin site is grey, never green.** Below the reporting threshold the
proportion is noise, and a green dot is a claim of good news. Grey says the
map does not know, which is the truth and is also what stops a laboratory that
stopped uploading from looking healthy.

**An alert overrides the proportion.** A site reporting a watched organism is
drawn red whatever its overall arithmetic says, because one carbapenem-resistant
isolate is a finding and a denominator of four hundred susceptible results does
not dilute it.
"""

import uuid
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

from amrss.analytics import phenotype, statistics
from amrss.analytics.phenotype import OrganismInfo
from amrss.analytics.records import IsolateRecord

#: How recently a laboratory must have delivered accepted data before the map
#: calls it "receiving". Long enough that a short poll interval does not make
#: the state flicker on and off between two requests; short enough that it means
#: "now" rather than "today".
SYNC_WINDOW = timedelta(minutes=15)

#: Tones a place can be drawn in. ``quiet`` is not a fourth severity — it is the
#: absence of a judgement, and the interface must render it as such.
GREEN = "green"
AMBER = "amber"
RED = "red"
QUIET = "quiet"


@dataclass(frozen=True)
class Bands:
    """Where the colours change. Mirrors the ``map.resistance_bands`` setting."""

    amber_at: float
    red_at: float
    minimum_isolates: int


@dataclass(frozen=True)
class Alert:
    """One reason a place is drawn red regardless of its proportion."""

    code: str
    label: str
    count: int
    #: The watched organisms this phenotype was seen in, so the hover card can
    #: say "ESBL phenotype — Escherichia coli, Klebsiella pneumoniae" rather
    #: than leaving the reader to guess which organism tripped it.
    organisms: tuple[str, ...] = ()


@dataclass
class Place:
    """A facility, district or region as the map draws it.

    Mutable during accumulation and read-only in practice afterwards: a region
    is built by folding its districts in, and each district by folding its
    facilities in, which a frozen dataclass makes needlessly awkward.
    """

    isolate_count: int = 0
    interpretable: int = 0
    non_susceptible: int = 0
    reporting_facilities: int = 0
    total_facilities: int = 0
    alerts: dict[str, Alert] = field(default_factory=dict)
    is_syncing: bool = False
    last_upload_at: datetime | None = None

    @property
    def resistant_percent(self) -> float | None:
        if self.interpretable == 0:
            return None
        return round(100.0 * self.non_susceptible / self.interpretable, 1)

    @property
    def alert_list(self) -> list[Alert]:
        return sorted(self.alerts.values(), key=lambda a: (-a.count, a.label))

    def tone(self, bands: Bands) -> str:
        """The colour this place is drawn in.

        Order matters and is the whole rule. An alert wins over arithmetic; the
        reporting floor wins over a flattering proportion; only then do the
        configured bands apply.
        """
        if self.alerts:
            return RED
        if self.isolate_count < bands.minimum_isolates or self.interpretable == 0:
            return QUIET
        percent = self.resistant_percent or 0.0
        if percent >= bands.red_at:
            return RED
        if percent >= bands.amber_at:
            return AMBER
        return GREEN

    def absorb(self, other: "Place") -> None:
        """Fold a child place into this one.

        Counts add. The reporting floor is therefore applied again at this
        level, against the rolled-up total — which is the point: a district of
        five laboratories with eight isolates each is grey as a whole even
        though no single one of them reaches the floor either.
        """
        self.isolate_count += other.isolate_count
        self.interpretable += other.interpretable
        self.non_susceptible += other.non_susceptible
        self.reporting_facilities += other.reporting_facilities
        self.total_facilities += other.total_facilities
        self.is_syncing = self.is_syncing or other.is_syncing
        if other.last_upload_at is not None and (
            self.last_upload_at is None or other.last_upload_at > self.last_upload_at
        ):
            self.last_upload_at = other.last_upload_at
        for code, alert in other.alerts.items():
            existing = self.alerts.get(code)
            self.alerts[code] = (
                alert
                if existing is None
                else Alert(
                    code=code,
                    label=alert.label,
                    count=existing.count + alert.count,
                    organisms=tuple(sorted({*existing.organisms, *alert.organisms})),
                )
            )


def summarise_facilities(
    records: Iterable[IsolateRecord],
) -> dict[uuid.UUID, Place]:
    """Counts per facility, from the isolates already loaded for this scope.

    Deliberately *not* deduplicated. The antibiogram deduplicates because a
    susceptibility rate must describe patients rather than specimens; the map's
    denominator is the same panel, so it is deduplicated by the caller passing
    retained records. Passing raw records gives a raw-volume map instead, which
    is a different and equally legitimate question — so the choice is made where
    it is visible, not hidden in here.
    """
    places: dict[uuid.UUID, Place] = {}
    for record in records:
        place = places.get(record.facility_id)
        if place is None:
            place = places[record.facility_id] = Place()
        place.isolate_count += 1
        summary = statistics.summarise(list(record.results.values()))
        place.interpretable += summary.interpretable
        place.non_susceptible += summary.resistant + summary.non_susceptible
    for place in places.values():
        place.reporting_facilities = 1
        place.total_facilities = 1
    return places


def alert_overlay(
    records: Iterable[IsolateRecord],
    rules: Sequence[dict[str, Any]],
    organisms: Mapping[uuid.UUID, OrganismInfo],
    antibiotic_codes: Mapping[uuid.UUID, str],
    enabled: Iterable[str],
    watched: Mapping[uuid.UUID, str],
) -> dict[uuid.UUID, dict[str, Alert]]:
    """Which facilities reported something that warrants attention on its own.

    Both settings govern, and the conjunction is the point. An alert is a
    *resistant phenotype* (the configurable screen list) *in an organism the
    programme watches* (the configurable watch list).

    Neither half works alone. Presence of a watched organism is not a finding:
    the watch list contains Escherichia coli, and a map that reddened every
    laboratory that had ever isolated E. coli would be a map of which
    laboratories run cultures. A phenotype on its own is closer, but it would
    fire on organisms the programme has deliberately decided not to follow.
    Together they say what a surveillance officer means by an alert — "this
    site reported a multidrug-resistant isolate of something we are watching" —
    and both halves are tunable from the settings screen when a programme
    disagrees.

    Evaluated here rather than read from ``phenotype_flag``: nothing writes that
    table yet, and a map that silently showed no alerts because a table was
    empty would be worse than one that costs a pass over the panel. The rules
    are narrowed to the enabled codes *before* the pass, so turning a phenotype
    off in settings removes its cost as well as its colour.
    """
    wanted = set(enabled)
    active = [rule for rule in rules if str(rule.get("code")) in wanted]
    if not active:
        return {}

    organism_info = dict(organisms)
    codes = dict(antibiotic_codes)
    found: dict[uuid.UUID, dict[str, Alert]] = {}
    for record in records:
        organism_name = watched.get(record.organism_id)
        if organism_name is None:
            continue
        for observation in phenotype.evaluate(record, active, organism_info, codes):
            per_facility = found.setdefault(record.facility_id, {})
            existing = per_facility.get(observation.flag_code)
            per_facility[observation.flag_code] = Alert(
                code=observation.flag_code,
                label=observation.label,
                count=1 if existing is None else existing.count + 1,
                organisms=(
                    (organism_name,)
                    if existing is None
                    else tuple(sorted({*existing.organisms, organism_name}))
                ),
            )
    return found


def is_syncing(
    *, staged_batches: int, last_accepted_at: datetime | None, now: datetime | None = None
) -> bool:
    """Whether the map should show this laboratory as actively delivering.

    Two states count, and they are different events: a batch sitting in
    ``staged`` is being processed right now, and a batch accepted moments ago
    means the data on screen changed while the user was looking at it. Either
    earns the pulse; neither is inferred from a specimen date, which says when a
    sample was taken and nothing about when it arrived.
    """
    if staged_batches > 0:
        return True
    if last_accepted_at is None:
        return False
    moment = now or datetime.now(UTC)
    if last_accepted_at.tzinfo is None:
        last_accepted_at = last_accepted_at.replace(tzinfo=UTC)
    return moment - last_accepted_at <= SYNC_WINDOW


__all__ = [
    "AMBER",
    "GREEN",
    "QUIET",
    "RED",
    "SYNC_WINDOW",
    "Alert",
    "Bands",
    "Place",
    "alert_overlay",
    "is_syncing",
    "summarise_facilities",
]
