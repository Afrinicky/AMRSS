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

from amrss.models import AppUser, District, Facility
from amrss.models.enums import Role
from amrss.security.permissions import Permission, permissions_for


@dataclass(frozen=True)
class Principal:
    user_id: uuid.UUID
    email: str
    full_name: str
    role: Role
    facility_id: uuid.UUID | None
    regional_block_id: uuid.UUID | None
    district_id: uuid.UUID | None = None

    @property
    def permissions(self) -> frozenset[Permission]:
        return permissions_for(self.role)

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
        """Whether this principal may read one named facility.

        Note what this cannot answer on its own: a district administrator's
        boundary is a set of facilities, and knowing the set needs the database.
        Callers that hold a session must use ``facility_in_scope`` below; this
        stays for the checks that have no session to hand, and deliberately
        refuses a district administrator rather than guessing in its favour.
        """
        if self.is_national:
            return True
        if self.facility_id is not None:
            return facility_id == self.facility_id
        if self.home_district_id is not None:
            return False
        return self.has(Permission.VIEW_CROSS_FACILITY) or self.has(Permission.VIEW_REGIONAL)


def principal_from_user(user: AppUser) -> Principal:
    return Principal(
        user_id=user.id,
        email=user.email,
        full_name=user.full_name,
        role=user.role,
        facility_id=user.facility_id,
        regional_block_id=user.regional_block_id,
        district_id=user.district_id,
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


def visible_facility_ids(db: Session, principal: Principal) -> list[uuid.UUID] | None:
    """Facilities this principal may read.

    ``None`` means unrestricted across the resolved block, which callers must
    still combine with a block filter. An empty list means genuinely nothing, and
    is distinct from ``None`` — treating the two alike would turn a
    correctly-empty scope into full access.
    """
    if principal.is_national:
        return None
    if principal.facility_id is not None:
        return [principal.facility_id]
    # A district administrator sees the laboratories of its own district and no
    # others. This is an explicit list rather than ``None`` on purpose: ``None``
    # means "everything in the resolved block", and the block is wider than the
    # district, so returning it here would hand a district administrator the
    # whole region. An empty district correctly yields an empty list, which the
    # caller must keep distinct from ``None``.
    if principal.home_district_id is not None:
        return list(
            db.scalars(
                select(Facility.id).where(Facility.district_id == principal.home_district_id)
            ).all()
        )
    if not (
        principal.has(Permission.VIEW_REGIONAL) or principal.has(Permission.VIEW_CROSS_FACILITY)
    ):
        return []
    return None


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
    """Whether this principal may read one named facility, with the database to hand.

    ``Principal.may_read_facility`` answers the same question from the account
    alone and therefore cannot answer it for a district administrator, whose
    boundary is a set of rows. Anything holding a session should ask here.
    """
    if principal.is_national:
        return True
    if principal.home_facility_id is not None:
        return facility_id == principal.facility_id
    visible = visible_facility_ids(db, principal)
    if visible is None:
        # Unrestricted within the resolved block, so the block is the boundary.
        block_id = resolve_block_id(db, principal)
        if block_id is None:
            return True
        owner = db.scalar(
            select(District.regional_block_id)
            .join(Facility, Facility.district_id == District.id)
            .where(Facility.id == facility_id)
        )
        return owner == block_id
    return facility_id in visible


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
