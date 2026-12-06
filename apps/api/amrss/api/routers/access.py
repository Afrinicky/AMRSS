"""The access-control surface: what permissions exist, and what roles there are.

Two things live here, and they are the halves of one answer to "who may do
what":

- **The permission catalogue.** Every permission the platform defines, named and
  explained in a sentence, with a flag saying whether *this* caller may hand it
  out. A console that has to invent its own labels for ``breakpoints:publish_national``
  will eventually invent a wrong one, and a console that cannot tell which
  permissions the caller may grant has to teach the rules by refusal.
- **Role definitions.** The built-in tiers, listed as data so one screen can
  show what each may do, plus the custom roles the national authority defines.
  A tier's permissions live in ``amrss.security.permissions.ROLE_PERMISSIONS``
  and that table applies to every tier nobody has deliberately changed. Where
  the national authority has changed one, the chosen set is stored *beside* the
  source set rather than over it, so the screen can always say what was added,
  what was taken away, and put it back in one action.

  Two refusals keep that from becoming a way out of the system. The superadmin
  tier cannot be changed at all, which is what guarantees there is always an
  account able to undo a change made here. And no tier can be given a
  national-only permission, because a clinician tier carrying ``audit:read``
  would hold it outright — not by a grant anybody could review, but as a
  property of being a clinician.

A custom role is a permission set attached to a built-in **tier**. It cannot
invent a new rung on the authority ladder — the first custom role that could
would be a way to outrank whoever created it — so it borrows its rank and its
geography from the tier, and every scope rule keeps working unchanged.
"""

import uuid

from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select

from amrss import audit
from amrss.api.deps import CurrentPrincipal, DbSession, client_context
from amrss.audit import AuditAction
from amrss.models import AppUser, RoleDefinition
from amrss.models.enums import Role, ViewScope
from amrss.security.permissions import (
    NATIONAL_ONLY_PERMISSIONS,
    Permission,
    default_view_scope,
    grantable_permissions,
    max_grantable_scope,
    outranks_or_equals,
    permissions_for,
    scope_at_most,
)
from amrss.security.scope import Principal

router = APIRouter(prefix="/admin/access", tags=["administration"])


#: One sentence per permission, in the terms of the work rather than of the code.
#:
#: Kept here rather than on the enum because the enum is read by the security
#: layer on every request and has no business carrying prose. Every member is
#: present; a test asserts it, so adding a permission without explaining it
#: fails rather than showing a bare string to whoever is deciding who gets it.
PERMISSION_LABELS: dict[Permission, tuple[str, str]] = {
    Permission.UPLOAD_SUBMIT: (
        "Submit uploads",
        "Send a batch of results for a laboratory. Bounded to the account's own "
        "facility unless the account administers a wider scope.",
    ),
    Permission.QC_ATTEST: (
        "Attest quality control",
        "Record that a laboratory's quality control was run and passed for a period.",
    ),
    Permission.VIEW_OWN_FACILITY: (
        "Read own facility",
        "Read the account's own laboratory's figures, un-suppressed.",
    ),
    Permission.VIEW_REGIONAL: (
        "Read surveillance",
        "Read the aggregated surveillance picture, as far as the account's view scope reaches.",
    ),
    Permission.VIEW_CROSS_FACILITY: (
        "Compare facilities",
        "Read one named facility's figures rather than only the aggregate — "
        "within the account's view scope, and with small-cell suppression applied.",
    ),
    Permission.REVIEW_BATCH: (
        "Review batches",
        "Accept or reject what laboratories submit, and read the quality findings against it.",
    ),
    Permission.RETRACT_BATCH: (
        "Retract batches",
        "Pull back a batch already accepted, removing its isolates from every figure.",
    ),
    Permission.MANAGE_DICTIONARY: (
        "Curate the dictionary",
        "Add and correct the canonical organisms, antibiotics and specimen types "
        "every facility's codes are mapped onto.",
    ),
    Permission.REVIEW_MAPPING: (
        "Approve code mappings",
        "Decide how one laboratory's local codes map onto the canonical dictionary.",
    ),
    Permission.MANAGE_QC_GATING: (
        "Set quality gating",
        "Decide which quality findings block a batch and which only warn. Applies "
        "across the whole block.",
    ),
    Permission.PROPOSE_FACILITY_DETAILS: (
        "Propose facility corrections",
        "Suggest a correction to one's own laboratory's name, contact, position or "
        "WHONET configuration version. The correction waits for an administrator "
        "above the laboratory; the facility code can never be changed this way.",
    ),
    Permission.ENROLL_FACILITY: (
        "Enrol laboratories",
        "Bring a laboratory into the programme and issue its enrollment code.",
    ),
    Permission.APPROVE_FACILITY_DETAILS: (
        "Approve facility corrections",
        "Rule on corrections laboratories propose to their register entries, and "
        "edit those entries directly.",
    ),
    Permission.MANAGE_BLOCK: (
        "Run the region",
        "Configure the region the account belongs to, and create districts within it.",
    ),
    Permission.CONFIGURE_ALERTS: (
        "Configure alerting",
        "Set the resistance thresholds and priority organisms the region's alerts fire on.",
    ),
    Permission.ACKNOWLEDGE_SIGNAL: (
        "Acknowledge signals",
        "Mark an emerging-resistance signal as seen and acted on.",
    ),
    Permission.MANAGE_METHODOLOGY: (
        "Set methodology",
        "Choose the deduplication rule, suppression threshold and breakpoint "
        "edition the region's figures are computed under.",
    ),
    Permission.CREATE_BLOCK: (
        "Create a region",
        "Bring a new regional block into existence, or retire one. National: a "
        "role that could do this could give itself a second region to administer.",
    ),
    Permission.PUBLISH_NATIONAL_BREAKPOINTS: (
        "Publish breakpoints",
        "Publish the breakpoint table the whole programme interprets against. "
        "National: two publishers means two definitions of resistance in one dataset.",
    ),
    Permission.GRANT_BREAKPOINT_OVERRIDE: (
        "Permit local breakpoints",
        "Allow one laboratory to depart from the national table. National, "
        "because permitting the exception and defining the rule are one job.",
    ),
    Permission.EDIT_LOCAL_BREAKPOINTS: (
        "Edit local breakpoints",
        "Edit a laboratory's own breakpoints — only where that laboratory has "
        "been granted an override.",
    ),
    Permission.READ_AUDIT: (
        "Read the audit trail",
        "Read the record of who did what. National, so the account examining the "
        "administration is never one of the administrators.",
    ),
    Permission.MANAGE_FACILITY_USERS: (
        "Administer facility accounts",
        "Create and manage the accounts of one laboratory.",
    ),
    Permission.MANAGE_USERS: (
        "Administer accounts",
        "Create and manage accounts across the scope the account administers.",
    ),
    Permission.SYSTEM_ADMIN: (
        "Platform administration",
        "The platform's own settings and operational screens for the administered scope.",
    ),
    Permission.PURGE_DATA: (
        "Delete data irreversibly",
        "Delete a laboratory with everything it submitted, or a whole region. "
        "National, and irreversible.",
    ),
}

#: Which part of the system each permission belongs to, so a screen can group
#: two dozen checkboxes into something a person can read.
PERMISSION_GROUPS: dict[str, tuple[Permission, ...]] = {
    "Surveillance": (
        Permission.VIEW_REGIONAL,
        Permission.VIEW_CROSS_FACILITY,
        Permission.VIEW_OWN_FACILITY,
    ),
    "Contributing data": (
        Permission.UPLOAD_SUBMIT,
        Permission.QC_ATTEST,
        Permission.REVIEW_BATCH,
        Permission.RETRACT_BATCH,
        Permission.PROPOSE_FACILITY_DETAILS,
    ),
    "Data quality": (
        Permission.MANAGE_DICTIONARY,
        Permission.REVIEW_MAPPING,
        Permission.MANAGE_QC_GATING,
    ),
    "Running a region": (
        Permission.ENROLL_FACILITY,
        Permission.APPROVE_FACILITY_DETAILS,
        Permission.MANAGE_BLOCK,
        Permission.CONFIGURE_ALERTS,
        Permission.ACKNOWLEDGE_SIGNAL,
        Permission.MANAGE_METHODOLOGY,
    ),
    "Breakpoints": (
        Permission.EDIT_LOCAL_BREAKPOINTS,
        Permission.PUBLISH_NATIONAL_BREAKPOINTS,
        Permission.GRANT_BREAKPOINT_OVERRIDE,
    ),
    "Accounts and the platform": (
        Permission.MANAGE_FACILITY_USERS,
        Permission.MANAGE_USERS,
        Permission.SYSTEM_ADMIN,
        Permission.READ_AUDIT,
        Permission.CREATE_BLOCK,
        Permission.PURGE_DATA,
    ),
}

VIEW_SCOPE_LABELS: dict[ViewScope, tuple[str, str]] = {
    ViewScope.FACILITY: (
        "Own laboratory",
        "Reads one laboratory's figures and no other's.",
    ),
    ViewScope.DISTRICT: (
        "District",
        "Reads every laboratory in the account's own district, and the district aggregate.",
    ),
    ViewScope.REGIONAL: (
        "Region",
        "Reads the whole region the account belongs to.",
    ),
    ViewScope.NATIONAL: (
        "National",
        "Reads every region. Granted by the national authority alone.",
    ),
}


class PermissionInfo(BaseModel):
    value: str
    label: str
    description: str
    group: str
    #: Whether the caller may grant or revoke this on somebody else's account.
    #: False either because the caller does not hold it, or because it is
    #: national and the caller is not.
    grantable: bool
    #: True when the only reason it is not grantable is that it is national.
    national_only: bool


class ScopeInfo(BaseModel):
    value: str
    label: str
    description: str
    grantable: bool


class RoleInfo(BaseModel):
    """One role, with everything a screen needs to show and edit it."""

    #: Present for a stored definition; absent for a built-in that has no row
    #: yet (which is only the case before the seeding migration runs).
    id: uuid.UUID | None
    key: str
    name: str
    description: str
    is_builtin: bool
    is_active: bool
    base_role: str
    permissions: list[str]
    default_view_scope: str
    #: How many live accounts hold it. A role with accounts on it cannot be
    #: deleted, and a screen that does not say so offers a button that fails.
    account_count: int
    #: Whether this caller may edit or delete it.
    editable: bool
    #: For a built-in tier: the permissions the release shipped it with, so a
    #: screen can show the difference rather than only the result, and offer to
    #: put it back. Equal to ``permissions`` wherever nobody has changed it.
    builtin_permissions: list[str] = []
    #: Whether this tier's permissions have been deliberately changed from what
    #: the release shipped. Always false for a custom role, which has no
    #: shipped set to differ from.
    is_overridden: bool = False


class AccessCatalogue(BaseModel):
    permissions: list[PermissionInfo]
    groups: list[str]
    scopes: list[ScopeInfo]
    roles: list[RoleInfo]
    #: The caller's own tier and permissions, so a screen can explain why the
    #: list stops where it does rather than simply appearing short.
    acting_as: str
    may_define_roles: bool


class RoleWrite(BaseModel):
    name: str = Field(min_length=2, max_length=128)
    description: str = Field(default="", max_length=1024)
    #: The built-in tier the role inherits its rank and geography from.
    base_role: Role
    permissions: list[str] = Field(default_factory=list)
    default_view_scope: ViewScope | None = None


class RoleEdit(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=128)
    description: str | None = Field(default=None, max_length=1024)
    permissions: list[str] | None = None
    default_view_scope: ViewScope | None = None
    is_active: bool | None = None
    #: Built-in tiers only: drop the override and go back to what the release
    #: shipped. Sent on its own; any ``permissions`` in the same call is
    #: ignored, because "set these and also restore" has no meaning.
    restore_builtin: bool = False


def _assert_national(principal: Principal) -> None:
    """National authority, checked in the body rather than as a dependency.

    A ``Depends`` guard is enforced by the framework when the endpoint is
    reached through a route, and by nothing at all when the function is called
    directly — from a test, from another handler, from a script. The rule is
    about who may define a role, not about how the call arrived, so it lives
    where it cannot be bypassed by a different caller.

    403 rather than 404: this discloses only that the caller is not national,
    which they already know.
    """
    if not principal.is_national:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Defining roles belongs to national authority.",
        )


def _validated(values: list[str]) -> list[str]:
    """Permission strings, or a 422 naming the ones that are not permissions.

    Refused rather than dropped. A role silently saved without the permission
    somebody thought they were giving it is the kind of mistake that is only
    discovered when the person it was for cannot do their job.
    """
    known = {p.value for p in Permission}
    unknown = sorted(set(values) - known)
    if unknown:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Not permissions: {', '.join(unknown)}.",
        )
    return sorted(set(values))


def _assert_within_tier(base_role: Role, permissions: list[str]) -> None:
    """A custom role may not carry a permission its tier does not.

    Without this, "custom role" is a way to mint national authority: define one
    based on the clinician tier, give it ``data:purge``, assign it to yourself.
    Only the national authority can define roles at all, so this is not about
    distrusting the caller — it is about the role staying meaningful. A role
    based on the laboratory tier that could publish breakpoints is not a
    laboratory role, and every rule that reads the tier would be wrong about it.
    """
    ceiling = permissions_for(base_role)
    over = sorted(set(permissions) - {p.value for p in ceiling})
    if over:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                f"The {base_role.value} tier does not carry: {', '.join(over)}. "
                "Choose a tier that does, or leave them out."
            ),
        )


def _assert_tier_may_change(definition: RoleDefinition) -> None:
    """The one tier that is never editable, and why.

    Every other refusal in this module is about keeping a role meaningful. This
    one is about being able to get back: if the tier that administers accounts
    and defines roles could have those permissions taken away from a screen,
    one save would leave the programme with no screen left to undo it from and
    no account able to reach the database. Superadmin is the floor under every
    other change made here.
    """
    if definition.base_role is Role.SUPERADMIN:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                "The superadmin tier cannot be changed. It is what makes every "
                "other change here reversible — including a mistaken one."
            ),
        )


def _assert_tier_may_hold(base_role: Role, permissions: list[str]) -> None:
    """A tier may not be given a permission only national authority may hand out.

    ``may_grant_permission`` stops a regional administrator *granting*
    ``audit:read`` to an account. Writing it into the clinician tier would
    bypass that entirely: every clinician would simply have it, with no grant
    for anybody to review. The national-only list is a statement about who may
    hold these at all, so it is enforced on the tier as well as on the grant.
    """
    if base_role is Role.SUPERADMIN:
        return
    national = {p.value for p in NATIONAL_ONLY_PERMISSIONS}
    over = sorted(set(permissions) & national)
    if over:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                f"Only national authority may hold: {', '.join(over)}. "
                "Grant them to a named account instead, where they can be reviewed."
            ),
        )


def _role_info(db: DbSession, principal: Principal, definition: RoleDefinition) -> RoleInfo:
    shipped = sorted(p.value for p in permissions_for(definition.base_role))
    permissions = (
        sorted(definition.permission_override)
        if definition.is_builtin and definition.permission_override is not None
        else shipped
        if definition.is_builtin
        else sorted(definition.permissions)
    )
    count = (
        db.scalar(select(func.count(AppUser.id)).where(AppUser.role_definition_id == definition.id))
        or 0
    )
    if definition.is_builtin:
        count = (
            db.scalar(
                select(func.count(AppUser.id)).where(
                    AppUser.role == definition.base_role,
                    AppUser.role_definition_id.is_(None),
                )
            )
            or 0
        )
    return RoleInfo(
        id=definition.id,
        key=definition.key,
        name=definition.name,
        description=definition.description,
        is_builtin=definition.is_builtin,
        is_active=definition.is_active,
        base_role=definition.base_role.value,
        permissions=permissions,
        default_view_scope=(
            definition.default_view_scope or default_view_scope(definition.base_role)
        ).value,
        account_count=count,
        editable=(
            principal.is_national
            and (not definition.is_builtin or definition.base_role is not Role.SUPERADMIN)
        ),
        builtin_permissions=shipped if definition.is_builtin else [],
        is_overridden=definition.is_builtin and definition.permission_override is not None,
    )


@router.get("", response_model=AccessCatalogue)
def catalogue(db: DbSession, principal: CurrentPrincipal) -> AccessCatalogue:
    """Everything an access-control screen needs, in one call.

    Gated on administering accounts rather than on a permission of its own: the
    catalogue is what a user-administration screen draws its controls from, and
    anybody who can reach that screen needs it. What it says is *grantable* is
    narrowed per caller, which is the half that matters.
    """
    if not (
        principal.has(Permission.MANAGE_USERS) or principal.has(Permission.MANAGE_FACILITY_USERS)
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Requires permission: {Permission.MANAGE_USERS}",
        )

    own = principal.permissions
    grantable = grantable_permissions(principal.role, own)
    group_of = {
        permission: group for group, members in PERMISSION_GROUPS.items() for permission in members
    }
    ceiling = max_grantable_scope(principal.role)

    definitions = list(db.scalars(select(RoleDefinition).order_by(RoleDefinition.name)))

    return AccessCatalogue(
        permissions=[
            PermissionInfo(
                value=permission.value,
                label=PERMISSION_LABELS[permission][0],
                description=PERMISSION_LABELS[permission][1],
                group=group_of.get(permission, "Other"),
                grantable=permission in grantable,
                national_only=permission in NATIONAL_ONLY_PERMISSIONS,
            )
            for permission in Permission
        ],
        groups=list(PERMISSION_GROUPS),
        scopes=[
            ScopeInfo(
                value=scope.value,
                label=VIEW_SCOPE_LABELS[scope][0],
                description=VIEW_SCOPE_LABELS[scope][1],
                grantable=scope_at_most(scope, ceiling),
            )
            for scope in ViewScope
        ],
        roles=[
            _role_info(db, principal, definition)
            for definition in definitions
            if outranks_or_equals(principal.role, definition.base_role)
        ],
        acting_as=principal.role.value,
        may_define_roles=principal.is_national,
    )


@router.post("/roles", response_model=RoleInfo, status_code=status.HTTP_201_CREATED)
def create_role(
    request: Request,
    db: DbSession,
    payload: RoleWrite,
    principal: CurrentPrincipal,
) -> RoleInfo:
    """Define a role.

    National only, and not because of the permissions it hands out — those are
    already bounded by the tier — but because a role is a statement about how
    the programme is organised. A region inventing its own roles means two
    regions with the same job title and different authority, which makes every
    later question about who may do what unanswerable.
    """
    _assert_national(principal)
    permissions = _validated(payload.permissions)
    _assert_within_tier(payload.base_role, permissions)

    key = _slug(payload.name)
    if db.scalar(select(RoleDefinition).where(RoleDefinition.key == key)):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"A role named {payload.name!r} already exists.",
        )

    definition = RoleDefinition(
        key=key,
        name=payload.name.strip(),
        description=payload.description.strip(),
        is_builtin=False,
        base_role=payload.base_role,
        permissions=permissions,
        default_view_scope=payload.default_view_scope,
        is_active=True,
        created_by_id=principal.user_id,
        created_by_label=principal.label,
    )
    db.add(definition)
    db.flush()

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.PERMISSION_CHANGED,
        entity="role_definition",
        entity_id=definition.id,
        principal=principal,
        after={
            "key": key,
            "name": definition.name,
            "base_role": payload.base_role.value,
            "permissions": permissions,
        },
        source_ip=ip,
        user_agent=agent,
        note=f"Role {definition.name!r} defined on the {payload.base_role.value} tier",
    )
    db.commit()
    db.refresh(definition)
    return _role_info(db, principal, definition)


@router.patch("/roles/{role_id}", response_model=RoleInfo)
def edit_role(
    request: Request,
    db: DbSession,
    role_id: uuid.UUID,
    payload: RoleEdit,
    principal: CurrentPrincipal,
) -> RoleInfo:
    """Change a role.

    A custom role is changed in every respect: its name, what it is for, how
    far it reads, whether it is still in use, and its permissions within its
    tier's ceiling.

    A built-in tier is changed in exactly one respect — its permissions — and
    the change is written to ``permission_override``, never over the source
    set. Its name, its rank and its geography stay where every scope rule in
    the API can still read them, because those are what the tier *is*: a tier
    renamed from a screen would leave half the system talking about something
    that no longer exists by that name.
    """
    _assert_national(principal)
    definition = db.get(RoleDefinition, role_id)
    if definition is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown role")

    if definition.is_builtin:
        return _edit_tier(request, db, definition, payload, principal)

    before = {
        "name": definition.name,
        "permissions": sorted(definition.permissions),
        "default_view_scope": (
            definition.default_view_scope.value if definition.default_view_scope else None
        ),
        "is_active": definition.is_active,
    }

    changes = payload.model_dump(exclude_unset=True)
    if payload.permissions is not None:
        permissions = _validated(payload.permissions)
        _assert_within_tier(definition.base_role, permissions)
        definition.permissions = permissions
    if payload.name is not None:
        definition.name = payload.name.strip()
    if payload.description is not None:
        definition.description = payload.description.strip()
    if "default_view_scope" in changes:
        definition.default_view_scope = payload.default_view_scope
    if payload.is_active is not None:
        definition.is_active = payload.is_active

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.PERMISSION_CHANGED,
        entity="role_definition",
        entity_id=definition.id,
        principal=principal,
        before=before,
        after={
            "name": definition.name,
            "permissions": sorted(definition.permissions),
            "default_view_scope": (
                definition.default_view_scope.value if definition.default_view_scope else None
            ),
            "is_active": definition.is_active,
        },
        source_ip=ip,
        user_agent=agent,
        note=f"Role {definition.name!r} changed",
    )
    db.commit()
    db.refresh(definition)
    return _role_info(db, principal, definition)


def _edit_tier(
    request: Request,
    db: DbSession,
    definition: RoleDefinition,
    payload: RoleEdit,
    principal: Principal,
) -> RoleInfo:
    """Change what a built-in tier may do, or put it back.

    The permission set is stored whole, not as a list of additions. "Add
    ``quality:review_batches``" and "this tier holds exactly these eleven
    things" look the same on a screen of checkboxes, and only the second
    survives a later release that changes what the tier shipped with — the
    first would silently re-apply itself to a set it was never reviewed
    against.

    An override identical to the source set is stored as no override at all, so
    a tier that has been opened, looked at and saved unchanged does not
    thereafter read as deliberately changed.
    """
    _assert_tier_may_change(definition)

    shipped = sorted(p.value for p in permissions_for(definition.base_role))
    before = {
        "permissions": (
            sorted(definition.permission_override)
            if definition.permission_override is not None
            else shipped
        ),
        "is_overridden": definition.permission_override is not None,
    }

    if payload.restore_builtin:
        definition.permission_override = None
        note = f"{definition.name} tier restored to its built-in permissions"
    elif payload.permissions is not None:
        permissions = _validated(payload.permissions)
        _assert_tier_may_hold(definition.base_role, permissions)
        definition.permission_override = None if permissions == shipped else permissions
        note = f"{definition.name} tier permissions changed"
    else:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                "A built-in tier takes a permission set or a restore. Its name, "
                "its rank and how far it reads are fixed by the release."
            ),
        )

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.PERMISSION_CHANGED,
        entity="role_definition",
        entity_id=definition.id,
        principal=principal,
        before=before,
        after={
            "permissions": (
                sorted(definition.permission_override)
                if definition.permission_override is not None
                else shipped
            ),
            "is_overridden": definition.permission_override is not None,
        },
        source_ip=ip,
        user_agent=agent,
        note=note,
    )
    db.commit()
    db.refresh(definition)
    return _role_info(db, principal, definition)


class RoleDeletion(BaseModel):
    #: Must equal the role's name, so deleting the wrong one takes a keystroke.
    confirm: str = Field(min_length=1, max_length=128)


@router.post("/roles/{role_id}/delete", status_code=status.HTTP_200_OK)
def delete_role(
    request: Request,
    db: DbSession,
    role_id: uuid.UUID,
    payload: RoleDeletion,
    principal: CurrentPrincipal,
) -> dict[str, str]:
    """Delete a custom role, once no account holds it.

    Refused while accounts hold it rather than cascading. The column is
    ``ON DELETE SET NULL``, so a cascade would quietly drop every one of those
    accounts back to its tier's default permissions — which might be wider than
    the role they were given.
    """
    _assert_national(principal)
    definition = db.get(RoleDefinition, role_id)
    if definition is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown role")
    if definition.is_builtin:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"{definition.name} is a built-in role and cannot be deleted.",
        )
    if payload.confirm.strip().lower() != definition.name.lower():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Type the role's name ({definition.name}) to confirm.",
        )
    held = (
        db.scalar(select(func.count(AppUser.id)).where(AppUser.role_definition_id == definition.id))
        or 0
    )
    if held:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"{held} account(s) still hold {definition.name}. Move them to "
                "another role first, or deactivating the role is the gentler step."
            ),
        )

    name = definition.name
    db.delete(definition)

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.PERMISSION_CHANGED,
        entity="role_definition",
        entity_id=role_id,
        principal=principal,
        before={"name": name, "permissions": sorted(definition.permissions)},
        source_ip=ip,
        user_agent=agent,
        note=f"Role {name!r} deleted",
    )
    db.commit()
    return {"message": f"{name} deleted."}


def _slug(name: str) -> str:
    """A stable key from a display name.

    Lower-cased, non-alphanumerics collapsed to underscores. The key is what the
    account rows and the audit trail reference, so renaming a role keeps its
    identity — which is the behaviour you want when somebody fixes a typo in a
    role two hundred accounts hold.
    """
    cleaned = "".join(ch if ch.isalnum() else "_" for ch in name.strip().lower())
    while "__" in cleaned:
        cleaned = cleaned.replace("__", "_")
    return cleaned.strip("_")[:64] or "role"
