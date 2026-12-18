"""The canonical dictionary: read by every uploader, edited by national authority.

``/surveillance/reference`` already lists the dictionary for filters. This is
the full entry — kingdom, genus, CLSI groups, class, infection site — which is
what an uploader needs to interpret and validate against the platform's list
rather than the copy it was installed with, plus the version it compares to
know whether its cached copy is still current.

The rules live in ``amrss.governance.dictionary``; this module is transport
and audit.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel, Field

from amrss import audit
from amrss.analytics.query import invalidate_record_cache
from amrss.api.deps import CurrentPrincipal, DbSession, NationalPrincipal, client_context
from amrss.audit import AuditAction
from amrss.governance import dictionary as governance
from amrss.ingestion.whonet_aliases import all_aliases
from amrss.models import CanonicalAntibiotic, CanonicalOrganism, CanonicalSpecimenType
from amrss.models.enums import AntimicrobialClass, OrganismKingdom

router = APIRouter(prefix="/dictionary", tags=["dictionary"])


class DictionaryResponse(BaseModel):
    version: str
    #: Whether this caller may change it.
    can_edit: bool
    organisms: list[dict[str, Any]]
    antibiotics: list[dict[str, Any]]
    specimen_types: list[dict[str, Any]]
    #: Built-in WHONET aliases, by entity: WHONET code -> dictionary code.
    aliases: dict[str, dict[str, str]]
    choices: dict[str, list[str]]
    changed: list[str] = Field(default_factory=list)


def _organism(row: CanonicalOrganism) -> dict[str, Any]:
    return {
        "code": row.code,
        "name": row.name,
        "kingdom": row.kingdom.value,
        "genus": row.genus,
        "family": row.family,
        "gram_stain": row.gram_stain,
        "is_enterobacterales": row.is_enterobacterales,
        "clsi_organism_groups": list(row.clsi_organism_groups or []),
        "special_importance": row.is_organism_of_special_importance,
        "is_active": row.is_active,
    }


def _antibiotic(row: CanonicalAntibiotic) -> dict[str, Any]:
    return {
        "code": row.code,
        "name": row.name,
        "antimicrobial_class": row.antimicrobial_class.value,
        "target_kingdom": row.target_kingdom.value,
        "who_aware_category": row.who_aware_category,
        "clsi_agent_code": row.clsi_agent_code,
        "display_order": row.display_order,
        "is_active": row.is_active,
    }


def _specimen(row: CanonicalSpecimenType) -> dict[str, Any]:
    return {
        "code": row.code,
        "name": row.name,
        "infection_site": row.infection_site,
        "sterile_site": row.is_sterile_site,
        "is_active": row.is_active,
    }


def _response(
    db: DbSession, *, can_edit: bool, changed: list[str] | None = None
) -> DictionaryResponse:
    return DictionaryResponse(
        version=governance.dictionary_version(db),
        can_edit=can_edit,
        organisms=[_organism(row) for row in governance.list_entries(db, "organism")],  # type: ignore[arg-type]
        antibiotics=[_antibiotic(row) for row in governance.list_entries(db, "antibiotic")],  # type: ignore[arg-type]
        specimen_types=[
            _specimen(row)  # type: ignore[arg-type]
            for row in governance.list_entries(db, "specimen_type")
        ],
        aliases=all_aliases(),
        choices={
            "antimicrobial_classes": [item.value for item in AntimicrobialClass],
            "kingdoms": [item.value for item in OrganismKingdom],
            "gram_stains": list(governance.GRAM_STAINS),
            "aware_categories": list(governance.AWARE_CATEGORIES),
        },
        changed=changed or [],
    )


def _kind(kind: str) -> governance.Kind:
    for known in governance.KINDS:
        if kind == known:
            return known
    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="Dictionary lists are organism, antibiotic and specimen_type.",
    )


def _refused(error: governance.DictionaryError) -> HTTPException:
    code = (
        status.HTTP_404_NOT_FOUND
        if isinstance(error, governance.DictionaryNotFoundError)
        else status.HTTP_422_UNPROCESSABLE_ENTITY
    )
    return HTTPException(status_code=code, detail=str(error))


def _audit(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    *,
    kind: str,
    code: str,
    before: dict[str, Any] | None,
    after: dict[str, Any] | None,
    note: str,
) -> None:
    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.DICTIONARY_UPDATED,
        entity=f"dictionary.{kind}",
        entity_id=code,
        principal=principal,
        before=before,
        after=after,
        source_ip=ip,
        user_agent=agent,
        note=note,
    )


@router.get("", response_model=DictionaryResponse)
def read_dictionary(db: DbSession, principal: CurrentPrincipal) -> DictionaryResponse:
    """The whole dictionary, retired entries included and marked.

    Retired entries are listed so an uploader can say "retired on the platform"
    beside a laboratory mapping that still points at one, rather than calling
    the code unknown.
    """
    return _response(db, can_edit=principal.is_national)


class EntryWrite(BaseModel):
    """One entry's values. Only what is sent is considered on an edit."""

    code: str | None = None
    name: str | None = None
    is_active: bool | None = None
    # Organism.
    kingdom: str | None = None
    genus: str | None = None
    family: str | None = None
    gram_stain: str | None = None
    is_enterobacterales: bool | None = None
    clsi_organism_groups: list[str] | None = None
    special_importance: bool | None = None
    # Antimicrobial.
    antimicrobial_class: str | None = None
    target_kingdom: str | None = None
    who_aware_category: str | None = None
    clsi_agent_code: str | None = None
    display_order: int | None = None
    # Specimen type.
    infection_site: str | None = None
    sterile_site: bool | None = None


@router.post("/{kind}", response_model=DictionaryResponse, status_code=status.HTTP_201_CREATED)
def create_entry(
    kind: str,
    payload: EntryWrite,
    request: Request,
    db: DbSession,
    principal: NationalPrincipal,
) -> DictionaryResponse:
    list_kind = _kind(kind)
    try:
        row, change = governance.create_entry(db, list_kind, payload.model_dump(exclude_unset=True))
    except governance.DictionaryError as error:
        raise _refused(error) from error
    _audit(
        request,
        db,
        principal,
        kind=kind,
        code=row.code,
        before=None,
        after=governance.state(row),
        note="created",
    )
    db.commit()
    invalidate_record_cache()
    return _response(db, can_edit=True, changed=change.changed)


@router.patch("/{kind}/{code}", response_model=DictionaryResponse)
def update_entry(
    kind: str,
    code: str,
    payload: EntryWrite,
    request: Request,
    db: DbSession,
    principal: NationalPrincipal,
) -> DictionaryResponse:
    list_kind = _kind(kind)
    try:
        before = governance.state(governance.get_entry(db, list_kind, code))
        row, change = governance.update_entry(
            db, list_kind, code, payload.model_dump(exclude_unset=True)
        )
    except governance.DictionaryError as error:
        raise _refused(error) from error
    if change.changed:
        _audit(
            request,
            db,
            principal,
            kind=kind,
            code=row.code,
            before=before,
            after=governance.state(row),
            note=", ".join(change.changed),
        )
    db.commit()
    invalidate_record_cache()
    return _response(db, can_edit=True, changed=change.changed)


@router.delete("/{kind}/{code}", response_model=DictionaryResponse)
def retire_entry(
    kind: str,
    code: str,
    request: Request,
    db: DbSession,
    principal: NationalPrincipal,
) -> DictionaryResponse:
    """Retire, never delete. See ``amrss.governance.dictionary``."""
    list_kind = _kind(kind)
    try:
        before = governance.state(governance.get_entry(db, list_kind, code))
        row, change = governance.retire_entry(db, list_kind, code)
    except governance.DictionaryError as error:
        raise _refused(error) from error
    if change.changed:
        _audit(
            request,
            db,
            principal,
            kind=kind,
            code=row.code,
            before=before,
            after=governance.state(row),
            note="retired",
        )
    db.commit()
    invalidate_record_cache()
    return _response(db, can_edit=True, changed=change.changed)
