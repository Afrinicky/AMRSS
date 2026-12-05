"""Data scope resolution.

Separate from permissions on purpose. A permission answers *may this user do
this kind of thing*; a scope answers *over which facilities, and at what level of
detail*. Both are enforced server-side. Two users with identical permissions can
legitimately see different data, and conflating the two questions is how
cross-facility leakage happens.
"""

import uuid
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from amrss.models import AppUser, District, Facility, RoleDefinition
from amrss.models.enums import GrantEffect, Role, ViewScope
from amrss.security.permissions import (
    Permission,
    default_view_scope,
    effective_permissions,
    permissions_for,
)


@dataclass(frozen=True)
class Principal:
    user_id: uuid.UUID
    email: str
    full_name: str
    role: Role
    facility_id: uuid.UUID | None
    regional_block_id: uuid.UUID | None
    district_id: uuid.UUID | None = None

    #: Three layers over the role's own permissions, resolved once here so that
    #: every endpoint keeps asking one question — ``principal.has(X)`` — and
    #: gets an answer that already accounts for all of them.
    #:
    #: ``role_permissions`` replaces the role's table entry outright when the
    #: account carries a custom role; ``granted`` adds and ``revoked``
    #: subtracts, per account, by somebody named in the audit trail.
    role_permissions: frozenset[Permission] | None = None
    granted: frozenset[Permission] = frozenset()
    revoked: frozenset[Permission] = frozenset()

    #: The view scope set *on the account*, if any. ``None`` means the role's
    #: default, which ``view_scope`` below resolves.
    #:
    #: Stored as the override rather than as the resolved value on purpose: a
    #: principal built by hand — in a test, or by a future caller — then
    #: behaves as its role says instead of silently becoming the narrowest
    #: thing the dataclass could default to. A default of ``FACILITY`` here
    #: would have made every such principal a one-laboratory account, which
    #: fails in the direction nobody notices: it refuses rather than leaks, so
    #: it survives review and surfaces as a bug months later.
    declared_view_scope: ViewScope | None = None

    @property
    def base_permissions(self) -> frozenset[Permission]:
        """What the role alone says, before per-account adjustment."""
        if self.role_permissions is not None:
            return self.role_permissions
        return permissions_for(self.role)

    @property
    def permissions(self) -> frozenset[Permission]:
        return effective_permissions(self.base_permissions, self.granted, self.revoked)

    def has(self, permission: Permission) -> bool:
        return permission in self.permissions

    @property
    def is_national(self) -> bool:
        """Whether this principal's authority is unbounded by geography.

        The superadmin may hold a facility and a block — a national programme
        officer is often seconded from somewhere — and those are recorded as
        their *home*, not as their limit. Every scope decision below asks this
        first, so a national account posted to a facility does not silently
        become a facility account.
        """
        return self.role is Role.SUPERADMIN

    @property
    def home_facility_id(self) -> uuid.UUID | None:
        """The facility whose data this principal is confined to, if any.

        ``facility_id`` says where the account sits; this says where it is
        *bounded*. They differ for exactly one role, and conflating them is what
        would put a national account inside one laboratory.
        """
        return None if self.is_national else self.facility_id

    @property
    def home_district_id(self) -> uuid.UUID | None:
        """The district this principal is confined to, if any.

        Only the district administrator is bounded this way. The column exists
        on every row and is read here alone, so an account of another role that
        happens to carry a district is not silently narrowed by it — a boundary
        has to come from the role, or it is not a rule, just a coincidence of
        which fields were filled in.
        """
        if self.role is not Role.DISTRICT_AMR_ADMINISTRATOR:
            return None
        return self.district_id

    @property
    def view_scope(self) -> ViewScope:
        """How far this account reads: what was set on it, else its role's default.

        National authority is the exception, and it is not a default that a
        stored value may override. A superadmin whose row still carried the
        regional scope it had before the promotion read one region while
        administering the country — the account could enrol a laboratory in a
        block it could not see the figures for. The role is the answer, so it
        is read from the role, which also puts every account already in that
        state right without a migration.
        """
        if self.is_national:
            return ViewScope.NATIONAL
        return self.declared_view_scope or default_view_scope(self.role)

    @property
    def reads_nationally(self) -> bool:
        """Whether this account's *reading* is unbounded by geography.

        Distinct from ``is_national``, which is about authority. A clinician
        granted a national view reads the whole country and administers
        nothing; the superadmin does both. Keeping them apart is what lets the
        first exist without becoming the second.
        """
        return self.view_scope is ViewScope.NATIONAL

    @property
    def read_facility_id(self) -> uuid.UUID | None:
        """The one facility this account may read, if it is pinned to one.

        Only a facility-scoped *view* pins it. ``home_facility_id`` is the write
        boundary and stays at the facility whatever the view scope says — which
        is the whole arrangement: a scientist reads a district and contributes
        to one laboratory.
        """
        if self.view_scope is not ViewScope.FACILITY:
            return None
        return self.facility_id

    @property
    def label(self) -> str:
        return f"{self.full_name} <{self.email}>"

    def sees_unsuppressed(self, facility_id: uuid.UUID | None) -> bool:
        """A facility always sees its own full, un-suppressed data (SDD 3.2).

        Small-cell suppression exists to stop a cross-facility viewer inferring
        individuals from thin cells. It is not a secret kept from the facility
        that generated the record, which holds the identifiable source data
        anyway.
        """
        return facility_id is not None and facility_id == self.facility_id

    def may_read_facility(self, facility_id: uuid.UUID) -> bool:
        """Whether this principal may read one named facility, from the account alone.

        Note what this cannot answer: a district-wide view is a *set* of
        facilities, and knowing the set needs the database. Callers that hold a
        session must use ``facility_readable`` below; this stays for the checks
        that have no session to hand, and deliberately refuses a district-wide
        view for a facility other than its own rather than guessing in its
        favour.
        """
        if self.reads_nationally:
            return True
        if self.view_scope is ViewScope.FACILITY:
            return facility_id == self.facility_id
        if self.view_scope is ViewScope.DISTRICT:
            return facility_id == self.facility_id
        return self.has(Permission.VIEW_CROSS_FACILITY) or self.has(Permission.VIEW_REGIONAL)


def _declared_permissions(values: list[str]) -> frozenset[Permission]:
    """Permission strings from the database, as members of the enum.

    Anything the enum does not recognise is dropped rather than carried.
    A stored string that matches no permission grants nothing today; keeping it
    would mean a permission added later silently arriving on accounts nobody
    reviewed for it.
    """
    known = {p.value: p for p in Permission}
    return frozenset(known[value] for value in values if value in known)


def _definition_permissions(definition: RoleDefinition | None) -> frozenset[Permission] | None:
    """What a role definition says this account may do, or None for the tier's own set.

    Three cases, and the middle one is the new one:

    - A custom role: its stored permission set, provided it is still active.
    - A built-in tier somebody has deliberately changed: the override. The
      source table is still what the tier carries everywhere it has not been
      changed, so a tier nobody has touched reads exactly as it did before this
      column existed.
    - Anything else: ``None``, meaning fall through to ``ROLE_PERMISSIONS``.

    An override on a custom role is ignored rather than merged. A custom role
    has nothing to override — its whole permission set is already chosen — and
    reading both would make the answer depend on which column was written last.
    """
    if definition is None:
        return None
    if definition.is_builtin:
        if definition.permission_override is None:
            return None
        return _declared_permissions(list(definition.permission_override))
    if not definition.is_active:
        return None
    return _declared_permissions(list(definition.permissions))


def principal_from_user(user: AppUser) -> Principal:
    """Build the principal every request is answered against.

    Everything an access decision needs is resolved here, once: the role's
    permissions or its custom role's, the account's own grants and
    revocations, and its read boundary. An endpoint that had to remember to
    consult three tables would eventually not.
    """
    # A custom role when the account has one, otherwise the row for its tier,
    # which carries an override only where somebody has deliberately set one.
    definition = user.role_definition or user.tier_definition
    role_permissions = _definition_permissions(definition)

    granted: set[Permission] = set()
    revoked: set[Permission] = set()
    known = {p.value: p for p in Permission}
    for grant in user.permission_grants:
        permission = known.get(grant.permission)
        if permission is None:
            continue
        if grant.effect is GrantEffect.GRANT:
            granted.add(permission)
        else:
            revoked.add(permission)

    scope = user.view_scope
    if scope is None and definition is not None and definition.default_view_scope is not None:
        scope = definition.default_view_scope
    if scope is None:
        scope = default_view_scope(user.role)

    return Principal(
        user_id=user.id,
        email=user.email,
        full_name=user.full_name,
        role=user.role,
        facility_id=user.facility_id,
        regional_block_id=user.regional_block_id,
        district_id=user.district_id,
        role_permissions=role_permissions,
        granted=frozenset(granted),
        revoked=frozenset(revoked),
        declared_view_scope=scope,
    )


def resolve_block_id(db: Session, principal: Principal) -> uuid.UUID | None:
    """The regional block a principal's queries are scoped to.

    Facility-scoped users inherit their facility's block rather than carrying it
    redundantly, so a facility moving district can never leave a user pointing at
    the wrong block.
    """
    # National authority is not scoped to a block even when it belongs to one:
    # ``None`` here means "every block", which is precisely the intent.
    if principal.is_national:
        return None
    # A district administrator's block is its district's, read from the
    # district rather than from the account, so a district moved between blocks
    # cannot leave its administrator pointing at the old one.
    if principal.home_district_id is not None:
        return db.scalar(
            select(District.regional_block_id).where(District.id == principal.home_district_id)
        )
    if principal.regional_block_id is not None:
        return principal.regional_block_id
    if principal.facility_id is None:
        return None
    return db.scalar(
        select(District.regional_block_id)
        .join(Facility, Facility.district_id == District.id)
        .where(Facility.id == principal.facility_id)
    )


def read_block_id(db: Session, principal: Principal) -> uuid.UUID | None:
    """The block a principal's *reading* is bounded by, or ``None`` for none.

    Differs from ``resolve_block_id`` in exactly one case, and that case is the
    point of the view scope: an account granted a national view reads every
    block while administering none. Authority and visibility are separate
    properties, so they get separate functions rather than one with a flag.
    """
    if principal.reads_nationally:
        return None
    return resolve_block_id(db, principal)


def read_district_id(db: Session, principal: Principal) -> uuid.UUID | None:
    """The district a district-wide view is pinned to, if one can be resolved.

    ``None`` has two causes and the caller treats them the same way: the view is
    wider than a district, or the account sits at the block and so is not in a
    district at all. The second is not a widening — an account placed at the
    block was never inside one district — and refusing to answer would leave a
    block-scoped clinician seeing nothing.
    """
    if principal.view_scope is not ViewScope.DISTRICT:
        return None
    if principal.district_id is not None:
        return principal.district_id
    if principal.facility_id is not None:
        return db.scalar(select(Facility.district_id).where(Facility.id == principal.facility_id))
    return None


def visible_facility_ids(db: Session, principal: Principal) -> list[uuid.UUID] | None:
    """Facilities this principal may read.

    ``None`` means unrestricted across the block ``read_block_id`` resolves,
    which callers must still combine with a block filter. An empty list means
    genuinely nothing, and is distinct from ``None`` — treating the two alike
    would turn a correctly-empty scope into full access.

    Read entirely from the account's **view scope**, not from which of its
    geography columns happen to be filled in. That is the change that lets a
    laboratory scientist read their district: before, carrying a facility was
    itself the boundary, so the only way to widen the reading was to move the
    account out of its laboratory — which would also have widened what it may
    submit.
    """
    if principal.reads_nationally:
        return None

    if not (
        principal.has(Permission.VIEW_REGIONAL)
        or principal.has(Permission.VIEW_CROSS_FACILITY)
        or principal.has(Permission.VIEW_OWN_FACILITY)
    ):
        return []

    if principal.view_scope is ViewScope.FACILITY:
        # Pinned to one laboratory. An account with a facility-wide view and no
        # facility reads nothing rather than everything.
        return [principal.facility_id] if principal.facility_id is not None else []

    if principal.view_scope is ViewScope.DISTRICT:
        district_id = read_district_id(db, principal)
        if district_id is None:
            # Placed at the block, so a district view is the block it is in.
            return None
        # An explicit list rather than ``None``: ``None`` means "everything in
        # the resolved block", and the block is wider than the district, so
        # returning it here would hand a district's reader the whole region. An
        # empty district correctly yields an empty list.
        return list(
            db.scalars(select(Facility.id).where(Facility.district_id == district_id)).all()
        )

    # Regional. Unrestricted within the block, which the caller filters on.
    return None


def facility_readable(db: Session, principal: Principal, facility_id: uuid.UUID) -> bool:
    """Whether this principal may *read* one named facility.

    The read counterpart of ``facility_in_scope``, which answers the same
    question for acting. They differ for every account whose view is wider than
    its facility, which since the view scope became grantable is most of them.
    """
    if principal.reads_nationally:
        return True
    visible = visible_facility_ids(db, principal)
    if visible is not None:
        return facility_id in visible
    block_id = read_block_id(db, principal)
    if block_id is None:
        return True
    owner = db.scalar(
        select(District.regional_block_id)
        .join(Facility, Facility.district_id == District.id)
        .where(Facility.id == facility_id)
    )
    return owner == block_id


def administers_users_of(db: Session, principal: Principal) -> tuple[str, uuid.UUID | None]:
    """How far this principal's account administration reaches.

    Returns the breadth and the boundary it is measured against:

    - ``("national", None)`` — every account on the platform.
    - ``("block", block_id)`` — every account belonging to that block, whether
      it sits at the block itself or at one of its facilities.
    - ``("district", district_id)`` — every account at that district or at one
      of its facilities.
    - ``("facility", facility_id)`` — that facility's accounts and no others.
    - ``("none", None)`` — no account authority at all.

    The block case is the one that used to be missing. ``MANAGE_USERS`` was
    read as "every account anywhere", which made a regional administrator a
    national one the moment it opened the user list. The permission still says
    *may administer accounts*; this says *whose*.

    The district case is tested before it, and has to be: a district
    administrator also holds ``MANAGE_USERS``, so without the earlier branch it
    would fall through and administer its whole region.
    """
    if principal.is_national:
        return "national", None
    if principal.home_district_id is not None and principal.has(Permission.MANAGE_USERS):
        return "district", principal.home_district_id
    if principal.has(Permission.MANAGE_USERS):
        return "block", resolve_block_id(db, principal)
    if principal.has(Permission.MANAGE_FACILITY_USERS) and principal.facility_id is not None:
        return "facility", principal.facility_id
    return "none", None


def facility_in_scope(db: Session, principal: Principal, facility_id: uuid.UUID) -> bool:
    """Whether this principal may **act on** one named facility.

    Deliberately blind to the view scope. Submitting a batch for a laboratory,
    attesting its quality control, editing its breakpoints and enrolling it are
    acts, and widening what somebody may *read* gives them no part of any of
    them — that separation is the whole reason the view scope exists. A
    scientist granted a district-wide view still submits for one laboratory.

    ``facility_readable`` is the read counterpart.
    """
    permitted = scope_facility_ids(db, principal)
    return permitted is None or facility_id in permitted


def scope_facility_ids(db: Session, principal: Principal) -> list[uuid.UUID] | None:
    """Every facility this principal may act on, or ``None`` meaning all of them.

    The administrative counterpart of ``visible_facility_ids``, and deliberately
    blunter: where that returns ``None`` for "everything in the resolved block",
    leaving the caller to apply a block filter as well, this returns the block's
    facilities as an explicit list. ``None`` here means national authority and
    nothing else.

    That distinction is not pedantry. Every list endpoint that leaked across a
    boundary did so by taking ``None`` as "no filter needed" and then forgetting
    the second half of the pair. One list, one ``IN`` clause, no second step to
    forget. The extra query costs a region's worth of rows.
    """
    if principal.is_national:
        return None
    if principal.home_facility_id is not None:
        return [principal.facility_id] if principal.facility_id is not None else []
    if principal.home_district_id is not None:
        return list(
            db.scalars(
                select(Facility.id).where(Facility.district_id == principal.home_district_id)
            ).all()
        )
    block_id = resolve_block_id(db, principal)
    if block_id is None:
        # Not national, yet bounded by nothing: an account whose scope was never
        # set. It administers nothing rather than everything.
        return []
    return list(
        db.scalars(
            select(Facility.id)
            .join(District, Facility.district_id == District.id)
            .where(District.regional_block_id == block_id)
        ).all()
    )


def district_in_scope(db: Session, principal: Principal, district_id: uuid.UUID) -> bool:
    """Whether this principal may read one named district.

    A district administrator may read its own and no other. Everyone else is
    bounded by their block, which the caller checks separately — this returns
    True for them so the two rules do not have to be spelled out twice.
    """
    if principal.home_district_id is not None:
        return district_id == principal.home_district_id
    return True
