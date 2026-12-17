"""The canonical dictionary, and who may change it.

Every laboratory's codes are mapped onto these entries, and every aggregate on
the platform counts by them. That makes the dictionary national in the same way
the breakpoint table is: an organism renamed or retired here changes what every
facility's data means at once. So reading is open to any signed-in account —
an uploader cannot map a laboratory's codes without the list — and writing
belongs to national authority.

Three rules carry the weight:

- **A code is permanent.** Isolates reference an entry by row, but uploaders,
  facility mappings and breakpoint rows reference it by code. Renaming a code
  would orphan every one of those silently, so a code cannot be edited; a wrong
  one is retired and the right one added.
- **Nothing is deleted.** An entry that ever counted an isolate has to keep
  existing for that isolate to mean anything. Removing an entry retires it:
  it leaves every list a laboratory maps onto, and every historical figure
  that used it still resolves. Restoring it is an edit.
- **Codes follow WHONET's case convention.** Organism and specimen codes are
  lower case, antimicrobial codes upper case, which is what WHONET writes and
  what the uploader normalises to. A code entered in the other case would never
  match a laboratory's file.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from typing import Any, Literal

from sqlalchemy import select
from sqlalchemy.orm import Session

from amrss.models import CanonicalAntibiotic, CanonicalOrganism, CanonicalSpecimenType
from amrss.models.enums import AntimicrobialClass, OrganismKingdom

Kind = Literal["organism", "antibiotic", "specimen_type"]
KINDS: tuple[Kind, ...] = ("organism", "antibiotic", "specimen_type")

#: Lower case for organisms and specimens, upper for agents — see the module
#: docstring. WHONET organism group codes end in a hyphen or a dot (``kl-``),
#: so both are allowed.
_CODE_PATTERNS: dict[Kind, re.Pattern[str]] = {
    "organism": re.compile(r"^[a-z0-9][a-z0-9.+_-]{0,31}$"),
    "specimen_type": re.compile(r"^[a-z0-9][a-z0-9.+_-]{0,31}$"),
    "antibiotic": re.compile(r"^[A-Z0-9][A-Z0-9_-]{0,31}$"),
}

GRAM_STAINS = ("positive", "negative", "variable")
AWARE_CATEGORIES = ("Access", "Watch", "Reserve", "Not recommended")


class DictionaryError(ValueError):
    """An edit the dictionary refuses, with the sentence the screen shows."""


class DictionaryNotFoundError(DictionaryError):
    pass


@dataclass
class DictionaryChange:
    changed: list[str] = field(default_factory=list)


Entry = CanonicalOrganism | CanonicalAntibiotic | CanonicalSpecimenType

_MODELS: dict[Kind, type[Entry]] = {
    "organism": CanonicalOrganism,
    "antibiotic": CanonicalAntibiotic,
    "specimen_type": CanonicalSpecimenType,
}


def normalise_code(kind: Kind, code: str) -> str:
    token = code.strip()
    return token.upper() if kind == "antibiotic" else token.lower()


def _check_code(kind: Kind, code: str) -> str:
    normalised = normalise_code(kind, code)
    if not _CODE_PATTERNS[kind].match(normalised):
        expected = (
            "upper-case letters and digits, as WHONET writes an agent (e.g. AMP)"
            if kind == "antibiotic"
            else "lower-case letters and digits, as WHONET writes it (e.g. eco, ur, kl-)"
        )
        raise DictionaryError(f"'{code}' is not a usable code. Use {expected}, at most 32.")
    return normalised


def _check_name(name: str | None) -> str:
    cleaned = (name or "").strip()
    if len(cleaned) < 2:
        raise DictionaryError("Give the entry a name of at least two characters.")
    if len(cleaned) > 128:
        raise DictionaryError("A name is at most 128 characters.")
    return cleaned


def get_entry(db: Session, kind: Kind, code: str) -> Entry:
    model = _MODELS[kind]
    row = db.scalar(select(model).where(model.code == normalise_code(kind, code)))
    if row is None:
        raise DictionaryNotFoundError(f"The dictionary holds no {_noun(kind)} with code '{code}'.")
    return row  # type: ignore[return-value]


_NOUNS: dict[Kind, str] = {
    "organism": "organism",
    "antibiotic": "antimicrobial",
    "specimen_type": "specimen type",
}


def _noun(kind: Kind) -> str:
    return _NOUNS[kind]


def list_entries(db: Session, kind: Kind) -> list[Entry]:
    model = _MODELS[kind]
    return list(db.scalars(select(model).order_by(model.code)))


def create_entry(db: Session, kind: Kind, values: dict[str, Any]) -> tuple[Entry, DictionaryChange]:
    code = _check_code(kind, str(values.get("code") or ""))
    model = _MODELS[kind]
    if db.scalar(select(model).where(model.code == code)) is not None:
        raise DictionaryError(
            f"The dictionary already has a {_noun(kind)} with code '{code}'. "
            "Edit that one, or restore it if it was retired."
        )
    name = _check_name(values.get("name"))

    row: Entry
    if kind == "organism":
        row = CanonicalOrganism(
            code=code,
            name=name,
            kingdom=_kingdom(values.get("kingdom"), default=OrganismKingdom.BACTERIA),
            genus=_optional(values.get("genus")),
            family=_optional(values.get("family")),
            gram_stain=_gram(values.get("gram_stain")),
            is_enterobacterales=bool(values.get("is_enterobacterales", False)),
            clsi_organism_groups=_groups(values.get("clsi_organism_groups")),
            is_organism_of_special_importance=bool(values.get("special_importance", False)),
            is_active=True,
        )
    elif kind == "antibiotic":
        row = CanonicalAntibiotic(
            code=code,
            name=name,
            antimicrobial_class=_class(values.get("antimicrobial_class")),
            target_kingdom=_kingdom(values.get("target_kingdom"), default=OrganismKingdom.BACTERIA),
            who_aware_category=_aware(values.get("who_aware_category")),
            clsi_agent_code=_optional(values.get("clsi_agent_code")),
            display_order=int(values.get("display_order") or 1000),
            is_active=True,
        )
    else:
        row = CanonicalSpecimenType(
            code=code,
            name=name,
            infection_site=_optional(values.get("infection_site")) or "other",
            is_sterile_site=bool(values.get("sterile_site", False)),
            is_active=True,
        )
    db.add(row)
    db.flush()
    return row, DictionaryChange(changed=["created"])


def update_entry(
    db: Session, kind: Kind, code: str, values: dict[str, Any]
) -> tuple[Entry, DictionaryChange]:
    row = get_entry(db, kind, code)
    proposed = values.get("code")
    if proposed is not None and normalise_code(kind, str(proposed)) != row.code:
        raise DictionaryError(
            "A code cannot be changed: uploaders, mappings and breakpoints refer to it. "
            "Retire this entry and add one under the new code."
        )

    change = DictionaryChange()

    def assign(attribute: str, value: Any) -> None:
        if getattr(row, attribute) != value:
            setattr(row, attribute, value)
            change.changed.append(attribute)

    if values.get("name") is not None:
        assign("name", _check_name(values["name"]))
    if values.get("is_active") is not None:
        assign("is_active", bool(values["is_active"]))

    if isinstance(row, CanonicalOrganism):
        if values.get("kingdom") is not None:
            assign("kingdom", _kingdom(values["kingdom"], default=row.kingdom))
        for attribute in ("genus", "family"):
            if attribute in values:
                assign(attribute, _optional(values[attribute]))
        if "gram_stain" in values:
            assign("gram_stain", _gram(values["gram_stain"]))
        if values.get("is_enterobacterales") is not None:
            assign("is_enterobacterales", bool(values["is_enterobacterales"]))
        if values.get("clsi_organism_groups") is not None:
            assign("clsi_organism_groups", _groups(values["clsi_organism_groups"]))
        if values.get("special_importance") is not None:
            assign("is_organism_of_special_importance", bool(values["special_importance"]))
    elif isinstance(row, CanonicalAntibiotic):
        if values.get("antimicrobial_class") is not None:
            assign("antimicrobial_class", _class(values["antimicrobial_class"]))
        if values.get("target_kingdom") is not None:
            assign("target_kingdom", _kingdom(values["target_kingdom"], default=row.target_kingdom))
        if "who_aware_category" in values:
            assign("who_aware_category", _aware(values["who_aware_category"]))
        if "clsi_agent_code" in values:
            assign("clsi_agent_code", _optional(values["clsi_agent_code"]))
        if values.get("display_order") is not None:
            assign("display_order", int(values["display_order"]))
    else:
        if values.get("infection_site") is not None:
            assign("infection_site", _optional(values["infection_site"]) or "other")
        if values.get("sterile_site") is not None:
            assign("is_sterile_site", bool(values["sterile_site"]))

    db.flush()
    return row, change


def retire_entry(db: Session, kind: Kind, code: str) -> tuple[Entry, DictionaryChange]:
    row = get_entry(db, kind, code)
    if not row.is_active:
        return row, DictionaryChange()
    row.is_active = False
    db.flush()
    return row, DictionaryChange(changed=["is_active"])


def dictionary_version(db: Session) -> str:
    """A digest of everything an uploader caches.

    Compared rather than timestamped: a clock says when something was written,
    and what an uploader needs to know is whether what it holds still matches.
    """
    snapshot = [
        [(row.code, row.name, row.is_active) for row in list_entries(db, kind)] for kind in KINDS
    ]
    return hashlib.sha256(json.dumps(snapshot).encode("utf-8")).hexdigest()[:16]


def state(row: Entry) -> dict[str, Any]:
    """What the audit trail records before and after an edit."""
    base: dict[str, Any] = {"code": row.code, "name": row.name, "is_active": row.is_active}
    if isinstance(row, CanonicalOrganism):
        base.update(kingdom=row.kingdom.value, genus=row.genus, gram_stain=row.gram_stain)
    elif isinstance(row, CanonicalAntibiotic):
        base.update(antimicrobial_class=row.antimicrobial_class.value)
    else:
        base.update(infection_site=row.infection_site)
    return base


def _optional(value: Any) -> str | None:
    text = str(value).strip() if value is not None else ""
    return text[:128] or None


def _kingdom(value: Any, *, default: OrganismKingdom) -> OrganismKingdom:
    if value in (None, ""):
        return default
    try:
        return OrganismKingdom(str(value))
    except ValueError as exc:
        raise DictionaryError("Kingdom is bacteria or fungi.") from exc


def _class(value: Any) -> AntimicrobialClass:
    if value in (None, ""):
        return AntimicrobialClass.OTHER
    try:
        return AntimicrobialClass(str(value))
    except ValueError as exc:
        raise DictionaryError(
            f"'{value}' is not an antimicrobial class the platform holds."
        ) from exc


def _gram(value: Any) -> str | None:
    text = _optional(value)
    if text is None:
        return None
    if text.lower() not in GRAM_STAINS:
        raise DictionaryError("Gram stain is positive, negative or variable, or left blank.")
    return text.lower()


def _aware(value: Any) -> str | None:
    text = _optional(value)
    if text is None:
        return None
    for category in AWARE_CATEGORIES:
        if text.lower() == category.lower():
            return category
    raise DictionaryError("AWaRe is Access, Watch, Reserve or Not recommended, or left blank.")


def _groups(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        value = [part for part in value.split(",")]
    return [str(item).strip() for item in value if str(item).strip()][:12]
