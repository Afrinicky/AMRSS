"""The platform's data headers, and who may change them.

Read by everyone, written by national authority — the same split as the
thresholds, and for a related reason. A laboratory cannot complete its mapping
without the list, and the uploader fetches it on every setup, so read access
has to reach every authenticated caller. Deciding what the national dataset
contains, and in particular which headers' values leave a laboratory at all,
is not a facility's decision to take.

The guards live in ``amrss.governance.fields``; this module is the transport
and the audit entry.
"""

from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel, Field

from amrss import audit, governance
from amrss.api.deps import CurrentPrincipal, DbSession, NationalPrincipal, client_context
from amrss.audit import AuditAction
from amrss.models import PlatformField
from amrss.models.enums import FieldGroup, FieldTransmission, FieldType

router = APIRouter(prefix="/platform-fields", tags=["platform-fields"])


GROUP_LABELS: dict[FieldGroup, str] = {
    FieldGroup.PATIENT: "Patient",
    FieldGroup.SPECIMEN: "Specimen",
    FieldGroup.ORGANISM: "Organism",
    FieldGroup.RESULT: "Result",
    FieldGroup.CONTEXT: "Context",
}

TYPE_LABELS: dict[FieldType, str] = {
    FieldType.TEXT: "Text",
    FieldType.DATE: "Date",
    FieldType.INTEGER: "Whole number",
    FieldType.DECIMAL: "Number",
    FieldType.CODE: "Code",
}


class FieldView(BaseModel):
    key: str
    label: str
    description: str
    group: FieldGroup
    group_label: str
    data_type: FieldType
    data_type_label: str
    #: Whether a facility must map a column onto it before it may upload.
    is_required: bool
    #: Shipped with the platform. Key, section, type and transmission are fixed.
    is_builtin: bool
    #: The reader will not produce a record without it. Cannot be made optional
    #: and cannot be retired.
    is_essential: bool
    transmission: FieldTransmission
    aliases: list[str]
    display_order: int
    is_active: bool
    updated_by: str | None
    updated_at: str | None


class Choice(BaseModel):
    value: str
    label: str


class FieldsResponse(BaseModel):
    fields: list[FieldView]
    #: Whether this caller may change them. Read is far broader than write: a
    #: laboratory cannot map its columns without the list.
    can_edit: bool
    groups: list[Choice]
    data_types: list[Choice]
    #: How many a facility must map before it may upload, which is the number
    #: the setup screen counts down.
    required_count: int
    #: What the call that returned this changed, if it was a write.
    changed: list[str] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list)


def _view(row: PlatformField) -> FieldView:
    return FieldView(
        key=row.key,
        label=row.label,
        description=row.description or "",
        group=row.group,
        group_label=GROUP_LABELS[row.group],
        data_type=row.data_type,
        data_type_label=TYPE_LABELS[row.data_type],
        is_required=row.is_required,
        is_builtin=row.is_builtin,
        is_essential=row.is_essential,
        transmission=row.transmission,
        aliases=list(row.aliases),
        display_order=row.display_order,
        is_active=row.is_active,
        updated_by=row.updated_by_label,
        updated_at=row.updated_at.isoformat() if row.updated_at else None,
    )


def _response(
    db: DbSession,
    *,
    can_edit: bool,
    include_retired: bool,
    change: governance.FieldChange | None = None,
) -> FieldsResponse:
    rows = governance.list_fields(db, include_retired=include_retired)
    return FieldsResponse(
        fields=[_view(row) for row in rows],
        can_edit=can_edit,
        groups=[Choice(value=group.value, label=label) for group, label in GROUP_LABELS.items()],
        data_types=[
            Choice(value=data_type.value, label=label) for data_type, label in TYPE_LABELS.items()
        ],
        required_count=sum(1 for row in rows if row.is_required and row.is_active),
        changed=change.changed if change else [],
        notes=change.notes if change else [],
    )


def _refused(error: governance.FieldValidationError) -> HTTPException:
    """422 for an edit the registry refuses, 404 for a key it does not hold.

    The distinction matters to the console, which retries a refused edit with
    the sentence shown in the form, and reloads the list when a header has
    gone.
    """
    code = (
        status.HTTP_404_NOT_FOUND
        if isinstance(error, governance.FieldNotFoundError)
        else status.HTTP_422_UNPROCESSABLE_ENTITY
    )
    return HTTPException(status_code=code, detail=str(error))


def _record(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    *,
    key: str,
    before: dict[str, object] | None,
    after: dict[str, object] | None,
    change: governance.FieldChange,
) -> None:
    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.DATA_HEADER_CHANGED,
        entity="platform_field",
        entity_id=key,
        principal=principal,
        before=before,
        after=after,
        source_ip=ip,
        user_agent=agent,
        note=", ".join(change.changed) or "no change",
    )


def _state(row: PlatformField) -> dict[str, object]:
    return {
        "key": row.key,
        "label": row.label,
        "group": row.group.value,
        "data_type": row.data_type.value,
        "is_required": row.is_required,
        "transmission": row.transmission.value,
        "aliases": list(row.aliases),
        "is_active": row.is_active,
    }


@router.get("", response_model=FieldsResponse)
def read_fields(
    db: DbSession,
    principal: CurrentPrincipal,
    include_retired: bool = False,
) -> FieldsResponse:
    """The headers the platform knows about.

    Retired headers are excluded by default, because the caller that matters
    most is the uploader's mapping screen and it must not ask for a header the
    programme has withdrawn. The console asks for them explicitly so a
    superadmin can restore one.
    """
    return _response(
        db,
        can_edit=principal.is_national,
        include_retired=include_retired,
    )


class FieldCreate(BaseModel):
    label: str
    description: str = ""
    group: FieldGroup
    data_type: FieldType
    aliases: list[str] = Field(default_factory=list)
    is_required: bool = False
    #: Local unless deliberately set otherwise. See ``amrss.models.fields``.
    transmission: FieldTransmission = FieldTransmission.LOCAL


@router.post("", response_model=FieldsResponse, status_code=status.HTTP_201_CREATED)
def create_field(
    request: Request,
    db: DbSession,
    principal: NationalPrincipal,
    payload: FieldCreate,
) -> FieldsResponse:
    try:
        row, change = governance.create_field(
            db,
            label=payload.label,
            description=payload.description,
            group=payload.group,
            data_type=payload.data_type,
            aliases=payload.aliases,
            is_required=payload.is_required,
            transmission=payload.transmission,
            actor_id=principal.user_id,
            actor_label=principal.label,
        )
    except governance.FieldValidationError as error:
        raise _refused(error) from error

    _record(request, db, principal, key=row.key, before=None, after=_state(row), change=change)
    db.commit()
    return _response(db, can_edit=True, include_retired=True, change=change)


class FieldUpdate(BaseModel):
    """Only what is sent is considered. Absent means unchanged."""

    label: str | None = None
    description: str | None = None
    group: FieldGroup | None = None
    data_type: FieldType | None = None
    aliases: list[str] | None = None
    is_required: bool | None = None
    transmission: FieldTransmission | None = None
    is_active: bool | None = None


@router.patch("/{key}", response_model=FieldsResponse)
def update_field(
    key: str,
    request: Request,
    db: DbSession,
    principal: NationalPrincipal,
    payload: FieldUpdate,
) -> FieldsResponse:
    try:
        before = _state(governance.get_field(db, key))
        row, change = governance.update_field(
            db,
            key,
            label=payload.label,
            description=payload.description,
            group=payload.group,
            data_type=payload.data_type,
            aliases=payload.aliases,
            is_required=payload.is_required,
            transmission=payload.transmission,
            is_active=payload.is_active,
            actor_id=principal.user_id,
            actor_label=principal.label,
        )
    except governance.FieldValidationError as error:
        raise _refused(error) from error

    if change.changed:
        _record(
            request,
            db,
            principal,
            key=row.key,
            before=before,
            after=_state(row),
            change=change,
        )
    db.commit()
    return _response(db, can_edit=True, include_retired=True, change=change)


@router.delete("/{key}", response_model=FieldsResponse)
def remove_field(
    key: str,
    request: Request,
    db: DbSession,
    principal: NationalPrincipal,
) -> FieldsResponse:
    """Remove a programme-defined header outright.

    Available as an undo for one added by mistake. A built-in header is
    refused; retiring is the way one of those leaves.
    """
    try:
        before = _state(governance.get_field(db, key))
        change = governance.delete_field(db, key)
    except governance.FieldValidationError as error:
        raise _refused(error) from error

    _record(request, db, principal, key=key, before=before, after=None, change=change)
    db.commit()
    return _response(db, can_edit=True, include_retired=True, change=change)


__all__ = ["GROUP_LABELS", "TYPE_LABELS", "router"]
