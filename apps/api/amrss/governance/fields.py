"""Changing the platform's data headers.

The registry is editable, which means it can be edited wrongly, and some wrong
edits are unrecoverable. The guards here are what stand between a superadmin
and those:

- **A key is never editable.** Every facility's stored mapping and every value
  already carried point at it by key. Renaming one would silently detach them,
  and the detachment would look like a facility that had simply stopped
  mapping that column.
- **A built-in field cannot be deleted, and an essential one cannot even be
  made optional.** The reader refuses to produce an isolate without the four
  essentials; a registry that let somebody relax ``organism`` would produce an
  uploader that reports success and transmits nothing usable.
- **A built-in field's transmission is fixed.** Whether a built-in value leaves
  the laboratory is decided in the uploader's payload builder, which is
  compiled. A registry claiming otherwise would be a lie printed next to a
  privacy guarantee.
- **A custom field ships as ``local``.** Marking one for transmission is a
  deliberate, audited act. See ``amrss.models.fields`` for why that default is
  the de-identification guarantee rather than a preference.

Retirement, not deletion, is the normal way a field leaves: ``is_active``
false stops the mapping screen asking for it and leaves every stored mapping
and value intact. Deletion is available only for a custom field, and only
while nothing has been stored against it.
"""

from __future__ import annotations

import re
import uuid
from dataclasses import dataclass

from sqlalchemy import case, func, select
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import Case

from amrss.models import PlatformField
from amrss.models.enums import FieldGroup, FieldTransmission, FieldType

#: A label short enough to read in a mapping table's left column.
MINIMUM_LABEL = 2
MAXIMUM_LABEL = 128
MAXIMUM_ALIASES = 24
#: The prefix every programme-defined key carries. It keeps a custom key from
#: ever colliding with a built-in one a later release adds, and it makes the
#: distinction visible in a stored profile without a lookup.
CUSTOM_PREFIX = "custom_"


class FieldValidationError(ValueError):
    """An edit the registry refuses, with a sentence a form can display."""


class FieldNotFoundError(FieldValidationError):
    """No header carries that key. A missing thing, not a refused edit."""


@dataclass(frozen=True)
class FieldChange:
    key: str
    #: Property names that actually moved, for the audit note. Empty means the
    #: submission matched what was already stored.
    changed: list[str]
    notes: list[str]


#: The order the sections appear in, which is the order a technologist reads a
#: WHONET record. Sorting on the enum's stored text would put context first and
#: patient third, so the rank is written out.
GROUP_ORDER: list[FieldGroup] = [
    FieldGroup.PATIENT,
    FieldGroup.SPECIMEN,
    FieldGroup.ORGANISM,
    FieldGroup.RESULT,
    FieldGroup.CONTEXT,
]


def _group_rank() -> Case[int]:
    """The rank as a SQL expression.

    Written as explicit comparisons rather than ``case(mapping, value=column)``:
    that form binds the keys as text, and ``group`` is a PostgreSQL enum, which
    has no equality operator against text.
    """
    return case(
        *((PlatformField.group == group, rank) for rank, group in enumerate(GROUP_ORDER)),
        else_=len(GROUP_ORDER),
    )


def list_fields(db: Session, *, include_retired: bool = True) -> list[PlatformField]:
    """Every header, in the order the mapping screen presents them.

    Section first, then the position within it. ``display_order`` is only ever
    compared inside a section, so two sections holding a row numbered 6 is not
    a collision.
    """
    statement = select(PlatformField).order_by(
        _group_rank(),
        PlatformField.display_order,
        PlatformField.key,
    )
    if not include_retired:
        statement = statement.where(PlatformField.is_active.is_(True))
    return list(db.scalars(statement).all())


def get_field(db: Session, key: str) -> PlatformField:
    row = db.scalars(select(PlatformField).where(PlatformField.key == key)).one_or_none()
    if row is None:
        raise FieldNotFoundError(f"There is no data header called {key!r}.")
    return row


# ---------------------------------------------------------------------------
# Cleaning what a form submitted
# ---------------------------------------------------------------------------


def _clean_label(label: str) -> str:
    cleaned = " ".join(label.split())
    if len(cleaned) < MINIMUM_LABEL:
        raise FieldValidationError("A label of at least two characters is required.")
    if len(cleaned) > MAXIMUM_LABEL:
        raise FieldValidationError(f"A label may be at most {MAXIMUM_LABEL} characters.")
    return cleaned


def _clean_aliases(aliases: list[str]) -> list[str]:
    """Upper-case, trimmed, de-duplicated, order preserved.

    Order is the detection order, so it is the programme's decision and is not
    sorted away. Case is normalised because a WHONET header's case varies with
    whoever typed the configuration, and detection compares upper-case.
    """
    seen: set[str] = set()
    cleaned: list[str] = []
    for raw in aliases:
        alias = " ".join(raw.split()).upper()
        if not alias or alias in seen:
            continue
        if len(alias) > 128:
            raise FieldValidationError("A column name may be at most 128 characters.")
        seen.add(alias)
        cleaned.append(alias)
    if len(cleaned) > MAXIMUM_ALIASES:
        raise FieldValidationError(f"At most {MAXIMUM_ALIASES} column names per header.")
    return cleaned


def _label_taken(db: Session, label: str, *, besides: str | None = None) -> bool:
    """Whether a header already reads that way, letter case ignored.

    Two rows reading "Ward" and "WARD" in a mapping table is a trap rather
    than a distinction, so the comparison ignores case.
    """
    statement = select(PlatformField.key).where(func.lower(PlatformField.label) == label.lower())
    if besides is not None:
        statement = statement.where(PlatformField.key != besides)
    return db.scalars(statement).first() is not None


def _slug(label: str) -> str:
    """``Specimen volume`` becomes ``specimenVolume``.

    Matching the built-in keys' shape rather than inventing a second
    convention, because both end up as field names in the same column profile.
    """
    words = re.findall(r"[A-Za-z0-9]+", label)
    if not words:
        raise FieldValidationError("A label needs at least one letter or digit.")
    head, *rest = words
    return head.lower() + "".join(word[:1].upper() + word[1:].lower() for word in rest)


def _unique_key(db: Session, label: str) -> str:
    base = f"{CUSTOM_PREFIX}{_slug(label)}"[:60]
    taken = set(db.scalars(select(PlatformField.key)).all())
    if base not in taken:
        return base
    for suffix in range(2, 100):
        candidate = f"{base}{suffix}"
        if candidate not in taken:
            return candidate
    raise FieldValidationError("Too many headers share that label. Choose a different one.")


# ---------------------------------------------------------------------------
# The acts
# ---------------------------------------------------------------------------


def create_field(
    db: Session,
    *,
    label: str,
    description: str,
    group: FieldGroup,
    data_type: FieldType,
    aliases: list[str] | None = None,
    is_required: bool = False,
    transmission: FieldTransmission = FieldTransmission.LOCAL,
    actor_id: uuid.UUID | None = None,
    actor_label: str,
) -> tuple[PlatformField, FieldChange]:
    """Add a programme-defined header."""
    clean_label = _clean_label(label)
    if _label_taken(db, clean_label):
        raise FieldValidationError(f"A header called {clean_label!r} already exists.")

    row = PlatformField(
        key=_unique_key(db, clean_label),
        label=clean_label,
        description=" ".join(description.split()),
        group=group,
        data_type=data_type,
        is_required=is_required,
        is_builtin=False,
        is_essential=False,
        transmission=transmission,
        aliases=_clean_aliases(aliases or []),
        display_order=_next_order(db, group),
        is_active=True,
        updated_by_id=actor_id,
        updated_by_label=actor_label,
    )
    db.add(row)
    db.flush()

    notes = []
    if transmission is FieldTransmission.SURVEILLANCE:
        notes.append(
            "Values in this header will leave the laboratory. Do not map a column "
            "carrying a name, an address, a telephone number or a national identifier "
            "onto it."
        )
    if is_required:
        notes.append("Every facility must map a column onto it before it may upload.")
    return row, FieldChange(key=row.key, changed=["created"], notes=notes)


def _next_order(db: Session, group: FieldGroup) -> int:
    """Place a new header after the last one in its own group.

    Grouping is how the mapping screen stays readable at thirty-odd rows, so a
    new field appearing at the bottom of the whole list rather than the bottom
    of its section would be a small, permanent annoyance.
    """
    rows = db.scalars(select(PlatformField.display_order).where(PlatformField.group == group)).all()
    highest = max(rows, default=0)
    return highest + 1


def update_field(
    db: Session,
    key: str,
    *,
    label: str | None = None,
    description: str | None = None,
    group: FieldGroup | None = None,
    data_type: FieldType | None = None,
    aliases: list[str] | None = None,
    is_required: bool | None = None,
    transmission: FieldTransmission | None = None,
    is_active: bool | None = None,
    actor_id: uuid.UUID | None = None,
    actor_label: str,
) -> tuple[PlatformField, FieldChange]:
    """Change a header. Only what is passed is considered."""
    row = get_field(db, key)
    changed: list[str] = []
    notes: list[str] = []

    if label is not None:
        clean = _clean_label(label)
        if clean != row.label:
            clash = db.scalars(
                select(PlatformField).where(PlatformField.label == clean, PlatformField.key != key)
            ).one_or_none()
            if clash is not None:
                raise FieldValidationError(f"A header called {clean!r} already exists.")
            row.label = clean
            changed.append("label")

    if description is not None:
        clean_description = " ".join(description.split())
        if clean_description != row.description:
            row.description = clean_description
            changed.append("description")

    if aliases is not None:
        clean_aliases = _clean_aliases(aliases)
        if clean_aliases != list(row.aliases):
            row.aliases = clean_aliases
            changed.append("column names")

    if group is not None and group is not row.group:
        if row.is_builtin:
            raise FieldValidationError(
                "A built-in header's section is fixed. Its label and column names can be changed."
            )
        row.group = group
        row.display_order = _next_order(db, group)
        changed.append("section")

    if data_type is not None and data_type is not row.data_type:
        if row.is_builtin:
            raise FieldValidationError("A built-in header's type is fixed.")
        row.data_type = data_type
        changed.append("type")

    if transmission is not None and transmission is not row.transmission:
        if row.is_builtin:
            raise FieldValidationError(
                "Whether a built-in header is transmitted is decided in the uploader, not here."
            )
        row.transmission = transmission
        changed.append("transmission")
        if transmission is FieldTransmission.SURVEILLANCE:
            notes.append(
                "Values already collected for this header stay at the laboratory. "
                "Only records uploaded from now on will carry it."
            )

    if is_required is not None and is_required != row.is_required:
        if row.is_essential and not is_required:
            raise FieldValidationError(
                f"{row.label} is required for a record to be read at all, so mapping "
                "it cannot be made optional."
            )
        row.is_required = is_required
        changed.append("compulsory to map")
        if is_required:
            notes.append(
                "Facilities that have already completed their mapping will be asked "
                "to map this header before their next upload."
            )

    if is_active is not None and is_active != row.is_active:
        if row.is_essential and not is_active:
            raise FieldValidationError(f"{row.label} cannot be retired.")
        row.is_active = is_active
        changed.append("retired" if not is_active else "restored")
        if not is_active:
            notes.append(
                "Stored mappings and values are kept. The mapping screen stops asking "
                "for it, and new uploads stop carrying it."
            )

    if changed:
        row.updated_by_id = actor_id
        row.updated_by_label = actor_label
        db.flush()
    return row, FieldChange(key=row.key, changed=changed, notes=notes)


def delete_field(db: Session, key: str) -> FieldChange:
    """Remove a programme-defined header outright.

    Only for a custom field, and only as an undo: a header somebody has already
    mapped or stored values against is retired instead, which is why the caller
    checks for those before reaching here.
    """
    row = get_field(db, key)
    if row.is_builtin:
        raise FieldValidationError(
            f"{row.label} is a built-in header. It can be retired, not removed."
        )
    db.delete(row)
    db.flush()
    return FieldChange(key=key, changed=["removed"], notes=[])
