import uuid
from datetime import datetime
from typing import TYPE_CHECKING

from sqlalchemy import (
    Boolean,
    DateTime,
    ForeignKey,
    Integer,
    String,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.orm import Mapped, mapped_column, relationship

from amrss.models.base import Base, TimestampMixin, pg_enum, pk_column
from amrss.models.enums import GrantEffect, Role, ViewScope

if TYPE_CHECKING:
    from amrss.models.region import District, Facility


class AppUser(Base, TimestampMixin):
    """Named ``app_user`` rather than ``user``: ``user`` is a reserved word in
    PostgreSQL and quoting it everywhere invites mistakes."""

    __tablename__ = "app_user"

    id: Mapped[uuid.UUID] = pk_column()
    email: Mapped[str] = mapped_column(String(256), unique=True, nullable=False)
    #: Optional second login handle. Stored lower-cased and unique when present;
    #: null means the account signs in by email only. A login accepts either.
    username: Mapped[str | None] = mapped_column(String(64), unique=True)
    full_name: Mapped[str] = mapped_column(String(256), nullable=False)
    password_hash: Mapped[str] = mapped_column(String(256), nullable=False)
    role: Mapped[Role] = mapped_column(pg_enum(Role, "user_role"), nullable=False)

    #: A custom role, when the account has one. The built-in ``role`` above
    #: still decides the account's *tier* — its rank among administrators, and
    #: which geography bounds it — while this replaces the permission set that
    #: tier would otherwise carry.
    #:
    #: Two columns rather than one on purpose. A role defined by an
    #: administrator at runtime cannot be allowed to invent a new place in the
    #: authority ladder, or the first custom role would be a way to outrank the
    #: person who created it. So a custom role is a permission set attached to
    #: an existing tier, and every scope rule in ``amrss.security.scope`` keeps
    #: working unchanged because it reads the tier.
    role_definition_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("role_definition.id", ondelete="SET NULL"), index=True
    )

    #: How far this account reads. ``NULL`` means "this role's default" rather
    #: than a scope of its own — see
    #: ``amrss.security.permissions.DEFAULT_VIEW_SCOPE``. Set explicitly when an
    #: administrator widens or narrows one person.
    #:
    #: Deliberately not a write boundary. What an account may submit or modify
    #: is decided from its facility, so widening a scientist's view to a
    #: district does not let them touch a second laboratory's data.
    view_scope: Mapped[ViewScope | None] = mapped_column(pg_enum(ViewScope, "view_scope"))

    #: Scope. A facility-scoped role carries facility_id; a district role
    #: carries district_id; a regional role carries regional_block_id; a
    #: national role carries none of them. Enforced in amrss.security.rbac and
    #: amrss.security.scope, not left to callers.
    #:
    #: Only one is ever the *boundary*, and which one is decided by the role
    #: rather than by which columns happen to be filled — a national account may
    #: carry a facility because that is where its holder sits. See
    #: ``Principal.home_facility_id`` and ``Principal.home_district_id``.
    facility_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("facility.id"), index=True)
    district_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("district.id"), index=True)
    regional_block_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("regional_block.id"), index=True
    )

    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    failed_login_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    locked_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    password_changed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    #: Set when an administrator resets a password, cleared when the user
    #: chooses their own. Between those two points the password is known to
    #: someone other than its owner, so an action taken under it is not
    #: attributable — which is the whole basis of the audit trail.
    must_change_password: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)

    #: Read-only convenience for naming a user's facility or district in the
    #: console. Lazy by default: most queries touching users never need either.
    facility: Mapped["Facility | None"] = relationship(viewonly=True)
    district: Mapped["District | None"] = relationship(viewonly=True)

    #: The custom role, when there is one, and the per-account permission
    #: adjustments. Both are read on every authenticated request to build the
    #: principal, so they are eager: a lazy load here is a second round trip on
    #: every call in the system.
    # ``foreign_keys`` is required: ``role_definition.created_by_id`` points
    # back at this table, so there are two foreign keys between the pair and
    # SQLAlchemy cannot pick one.
    role_definition: Mapped["RoleDefinition | None"] = relationship(
        lazy="joined", foreign_keys=[role_definition_id]
    )

    #: The row for this account's built-in tier, matched on the tier itself
    #: rather than through a key, because an account on a tier holds no
    #: reference to it — ``role_definition_id`` is what a *custom* role sets.
    #: Read-only and eager for the same reason as the line above: it is
    #: consulted on every authenticated request, to see whether the tier's
    #: permissions have been deliberately changed from what the release
    #: shipped. Without it an override would be stored, displayed, audited and
    #: never actually applied to anybody.
    tier_definition: Mapped["RoleDefinition | None"] = relationship(
        "RoleDefinition",
        primaryjoin=(
            "and_(foreign(AppUser.role) == remote(RoleDefinition.base_role), "
            "RoleDefinition.is_builtin.is_(True))"
        ),
        viewonly=True,
        uselist=False,
        lazy="joined",
    )
    permission_grants: Mapped[list["UserPermissionGrant"]] = relationship(
        back_populates="user",
        lazy="selectin",
        cascade="all, delete-orphan",
        foreign_keys="UserPermissionGrant.user_id",
    )


class RoleDefinition(Base, TimestampMixin):
    """A role, as data.

    Built-in roles get a row here too, so one list answers "what roles exist
    and what may each do". Their ``permissions`` column is not read:
    ``amrss.security.permissions.ROLE_PERMISSIONS`` is what a built-in tier
    carries unless somebody has deliberately said otherwise, and that saying
    otherwise is ``permission_override`` — a column that is NULL for every tier
    nobody has touched.

    The override is a separate column rather than a write over ``permissions``
    because the danger in an editable tier is not the editing, it is not being
    able to see that it happened. With the source set and the chosen set stored
    apart, a screen can show exactly what was added and what was taken away,
    and one action puts the tier back to what the release shipped. A single
    mutable column would have left the database quietly disagreeing with the
    code and no way to tell which was meant.

    A custom role is the editable case: a name, a description, a tier it
    inherits its scope and rank from, and a permission set the national
    authority chose. It cannot carry a permission the tier's own ceiling
    forbids, and it cannot be given to an account by an administrator who could
    not grant that tier.
    """

    __tablename__ = "role_definition"

    id: Mapped[uuid.UUID] = pk_column()
    #: Stable slug. For a built-in row this equals the ``Role`` member's value,
    #: which is how the two tables are matched up.
    key: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str] = mapped_column(String(1024), nullable=False, default="")
    is_builtin: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)

    #: The built-in tier this role derives its authority and geography from.
    #: For a built-in row, itself.
    base_role: Mapped[Role] = mapped_column(pg_enum(Role, "user_role"), nullable=False)

    #: The permissions a custom role carries, as permission strings. Validated
    #: against ``Permission`` when written, so an unknown string cannot sit here
    #: silently granting nothing — or, worse, matching a permission added later.
    permissions: Mapped[list[str]] = mapped_column(ARRAY(String(64)), nullable=False, default=list)

    #: A built-in tier's permissions, where the national authority has chosen a
    #: set other than the one in source. NULL — the normal state — means the
    #: source table applies. Never set on a custom role, which has nothing to
    #: override, and never on the superadmin tier, which is refused at the API
    #: so that there is always an account able to undo a change made here.
    permission_override: Mapped[list[str] | None] = mapped_column(ARRAY(String(64)))

    #: The view scope accounts of this role get when they name none.
    default_view_scope: Mapped[ViewScope | None] = mapped_column(pg_enum(ViewScope, "view_scope"))

    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("app_user.id", ondelete="SET NULL")
    )
    #: Who defined it, kept as text as well as a reference, so deleting the
    #: author's account does not erase who decided a role exists.
    created_by_label: Mapped[str | None] = mapped_column(String(256))


class UserPermissionGrant(Base, TimestampMixin):
    """One permission, added to or taken from one account, by somebody named.

    This is the "grant or remove access" control, and it is a table rather than
    a column because the interesting part is not the current state but who
    decided it. A row says: this permission, this account, granted or revoked,
    by this administrator, on this date, for this reason. Dropping the row
    returns the account to whatever its role says, which is a third state
    distinct from either.

    The unique constraint is on ``(user_id, permission)``: an account cannot
    hold a grant and a revocation of the same permission, so there is never a
    pair to resolve by precedence.
    """

    __tablename__ = "user_permission_grant"
    __table_args__ = (UniqueConstraint("user_id", "permission", name="uq_user_permission"),)

    id: Mapped[uuid.UUID] = pk_column()
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("app_user.id", ondelete="CASCADE"), nullable=False, index=True
    )
    #: A ``Permission`` value. Plain text rather than a database enum: the
    #: permission vocabulary grows with the application and a migration per
    #: permission would make adding an endpoint a schema change. Validated
    #: against the enum on write.
    permission: Mapped[str] = mapped_column(String(64), nullable=False)
    effect: Mapped[GrantEffect] = mapped_column(
        pg_enum(GrantEffect, "grant_effect"), nullable=False
    )
    reason: Mapped[str] = mapped_column(String(512), nullable=False, default="")

    granted_by_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("app_user.id", ondelete="SET NULL")
    )
    #: Kept as text for the same reason as above: the decision outlives the
    #: account that made it.
    granted_by_label: Mapped[str | None] = mapped_column(String(256))

    user: Mapped["AppUser"] = relationship(
        back_populates="permission_grants", foreign_keys=[user_id]
    )
