import uuid
from datetime import datetime
from typing import TYPE_CHECKING

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String
from sqlalchemy.orm import Mapped, mapped_column, relationship

from amrss.models.base import Base, TimestampMixin, pg_enum, pk_column
from amrss.models.enums import Role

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
