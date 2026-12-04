"""What settings exist, what shape each takes, and how one is read and written.

Named ``platform_settings`` to keep it apart from ``amrss.config``, which holds
the deployment's environment variables. The difference is who owns the value: a
config value is set by whoever runs the server and changing it needs a restart;
a setting here is set by an administrator through the console, in the running
system, and is audited.

The registry is the single place a setting is declared. A key not declared here
cannot be read or written through the API, which is what stops the settings
table becoming a junk drawer that different parts of the system write different
spellings into.

Every setting has a **default that is a real, working value**, not a null. A
deployment that has never opened the settings page must draw the same map as
one that has, because the common case is a programme that installs AMRSS and
never touches a knob — and a map that refused to colour anything until somebody
configured it would simply read as broken.
"""

import uuid
from dataclasses import dataclass
from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from amrss.models import PlatformSetting

#: Where green becomes amber, and amber becomes red, as a resistance
#: percentage.
#:
#: The numbers are a starting point, not a standard. There is no international
#: cut-point at which a resistance proportion becomes "amber": what counts as
#: alarming depends on the organism, the agent, the specimen and what else is
#: available to prescribe. 20 and 40 are round, defensible and visibly
#: provisional — 20% is roughly where empiric use of an agent starts being
#: questioned in practice, and 40% is roughly where it stops being defensible.
#: They are configurable precisely because they are a judgement the programme
#: should own rather than one the software should make.
RESISTANCE_BANDS = "map.resistance_bands"

#: Which screening-level phenotypes make a facility's pin an alert colour
#: regardless of its overall percentage.
#:
#: Read together with the watch list, never alone: an alert is one of these
#: phenotypes *in an organism the programme watches*. Either half on its own
#: fires on most of the country — the watch list holds Escherichia coli, and
#: the phenotypes fire on organisms a programme may have decided not to
#: follow — and a map where every pin is red is a map of nothing.
#:
#: One carbapenem-resistant Enterobacterales isolate is a public health event.
#: Averaged into a facility's overall resistance proportion it disappears —
#: one isolate in four hundred moves the percentage by a quarter of a point —
#: so the map would show green at the exact moment somebody needed to look.
#: The codes are the phenotype rules in the ``phenotype_flags`` methodology
#: version; a code that no rule defines is ignored rather than rejected, so
#: retiring a rule does not wedge the settings page.
ALERT_PHENOTYPES = "map.alert_phenotypes"


@dataclass(frozen=True)
class Setting:
    key: str
    label: str
    #: What this controls, in the words shown to the person changing it.
    description: str
    default: dict[str, Any]


REGISTRY: dict[str, Setting] = {
    RESISTANCE_BANDS: Setting(
        key=RESISTANCE_BANDS,
        label="Resistance colour bands",
        description=(
            "Where a facility's overall resistance proportion turns amber, and where it turns red."
        ),
        default={
            "amber_at": 20.0,
            "red_at": 40.0,
            # Below this many isolates a facility is drawn grey rather than
            # green. A laboratory that has reported four isolates, none
            # resistant, is not a laboratory with no resistance problem — it
            # is a laboratory nobody can say anything about yet, and colouring
            # it the same green as a facility with four hundred susceptible
            # isolates is the single most misleading thing this map could do.
            "minimum_isolates": 30,
        },
    ),
    ALERT_PHENOTYPES: Setting(
        key=ALERT_PHENOTYPES,
        label="Alert phenotypes",
        description=(
            "Screening-level phenotypes that colour a facility red when reported "
            "in a watched organism, however few isolates carry them."
        ),
        default={
            # Sorted, because `validate` sorts: a default that is not already
            # in canonical form means the value changes the first time anybody
            # saves without editing it.
            "codes": ["CRE_SCREEN", "ESBL_SCREEN", "MRSA_SCREEN", "VRE_SCREEN"],
            "window_days": 30,
        },
    ),
}


class InvalidSettingError(ValueError):
    """A value that cannot be stored, with a message meant for a person."""


def validate(key: str, value: dict[str, Any]) -> dict[str, Any]:
    """Check and normalise a value on the way in.

    Returns the value as it should be stored — coerced to the right types, with
    unknown members dropped. Dropping rather than rejecting unknown members is
    deliberate: a console a version behind will post back a payload it read
    from a newer server, and refusing that would make an upgrade break every
    open tab.
    """
    if key not in REGISTRY:
        raise InvalidSettingError(f"There is no setting called {key!r}.")
    if key == RESISTANCE_BANDS:
        return _bands(value)
    if key == ALERT_PHENOTYPES:
        return _phenotypes(value)
    raise InvalidSettingError(f"No validator for {key!r}.")  # pragma: no cover


def _number(value: Any, field: str, low: float, high: float) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise InvalidSettingError(f"{field} must be a number.") from None
    if not low <= number <= high:
        raise InvalidSettingError(f"{field} must be between {low:g} and {high:g}.")
    return number


def _bands(value: dict[str, Any]) -> dict[str, Any]:
    amber = _number(value.get("amber_at"), "The amber threshold", 0, 100)
    red = _number(value.get("red_at"), "The red threshold", 0, 100)
    if amber >= red:
        # Not a style rule. Amber at or above red makes the amber band empty,
        # so a facility would jump green to red with nothing in between and
        # nobody looking at the map could tell why.
        raise InvalidSettingError("The amber threshold must be below the red threshold.")
    minimum = int(
        _number(value.get("minimum_isolates", 30), "The minimum isolate count", 0, 10_000)
    )
    return {"amber_at": amber, "red_at": red, "minimum_isolates": minimum}


def _phenotypes(value: dict[str, Any]) -> dict[str, Any]:
    raw = value.get("codes", [])
    if not isinstance(raw, list):
        raise InvalidSettingError("Alert phenotypes must be a list of phenotype codes.")
    codes = sorted({str(code).strip().upper() for code in raw if str(code).strip()})
    window = int(_number(value.get("window_days", 30), "The alert window", 1, 365))
    return {"codes": codes, "window_days": window}


# ---------------------------------------------------------------------------
# Reading and writing
# ---------------------------------------------------------------------------


def resolve(db: Session, key: str, block_id: uuid.UUID | None = None) -> dict[str, Any]:
    """The value in force: the block's own, else the national one, else the default.

    Three layers, and the fallback is total — a block row that is missing a
    member falls back member-by-member, not row-by-row. Partial overrides are
    the normal case: a block that wants a different red threshold should not
    have to restate the minimum isolate count, and should not silently revert
    to the shipped default for it when the national value moves.
    """
    setting = REGISTRY.get(key)
    if setting is None:
        raise InvalidSettingError(f"There is no setting called {key!r}.")

    merged = dict(setting.default)
    scoped = PlatformSetting.regional_block_id
    # `IN (NULL, :block)` would never match the national row: in SQL,
    # `x = NULL` is unknown rather than true, so the fallback would silently
    # skip the national value and drop straight to the shipped default. Spelled
    # as an explicit IS NULL.
    where = scoped.is_(None) if block_id is None else or_(scoped.is_(None), scoped == block_id)
    rows = db.scalars(select(PlatformSetting).where(PlatformSetting.key == key, where)).all()
    # National first, then the block, so the block wins member by member.
    for row in sorted(rows, key=lambda r: r.regional_block_id is not None):
        merged.update(row.value)
    return merged


def resolve_all(db: Session, block_id: uuid.UUID | None = None) -> dict[str, dict[str, Any]]:
    return {key: resolve(db, key, block_id) for key in REGISTRY}


def save(
    db: Session,
    key: str,
    value: dict[str, Any],
    *,
    actor_id: uuid.UUID | None,
    actor_label: str,
    block_id: uuid.UUID | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Validate and store a setting. Returns (before, after) for the audit entry.

    ``before`` is the value that was *in force*, not the row that existed —
    which is usually the shipped default, because the overwhelmingly common
    first edit is against no row at all. An audit entry reading
    ``before: null`` would be true about the table and useless to the person
    reading it.
    """
    before = resolve(db, key, block_id)
    cleaned = validate(key, value)

    row = db.scalar(
        select(PlatformSetting).where(
            PlatformSetting.key == key,
            PlatformSetting.regional_block_id.is_(None)
            if block_id is None
            else PlatformSetting.regional_block_id == block_id,
        )
    )
    if row is None:
        row = PlatformSetting(key=key, regional_block_id=block_id)
        db.add(row)
    row.value = cleaned
    row.updated_by_id = actor_id
    row.updated_by_label = actor_label
    db.flush()
    return before, resolve(db, key, block_id)
