"""Facility enrollment codes

A laboratory scientist who installs the uploader has to tell it two things
before it can do anything: which server to talk to, and which facility this
machine is. The first is deployment configuration and arrives baked into the
installer or from the programme's discovery document. The second cannot be,
because one installer serves every facility in the country — so somebody has to
say which one, and the only person present is a scientist who should not be
asked to pick their own laboratory out of a national list.

This table is the answer. A regional or district administrator mints a short
code for a named facility and sends it with the installer; the scientist types
it once.

Three properties are built into the columns rather than left to the application:

- **Only the hash is stored.** ``code_hash`` is unique and indexed because
  redemption looks a code up by it, and because two codes hashing alike would
  mean the generator had collided. The plaintext is returned once, at minting,
  and is unrecoverable after that — the same reason a password is not stored,
  applied to a thing that names a facility. ``code_hint`` keeps the first group
  in clear so an administrator can tell two outstanding codes apart without
  storing enough to redeem either.

- **Every code is spendable.** ``expires_at`` is not nullable: a code that
  worked forever would be a standing invitation in an old inbox, long after the
  installer it travelled with was superseded. ``max_redemptions`` defaults to
  one and exists only for a laboratory that genuinely installs on several
  workstations against the same WHONET database.

- **A code is not a credential.** Nothing here stores or grants a permission,
  and redemption returns no token. That is what makes it safe to redeem over an
  unauthenticated endpoint, which it must be: the machine redeeming one has no
  account yet, by definition.

``ON DELETE CASCADE`` on the facility, because an outstanding code for a
facility that has been removed is not a record worth keeping — and the audit
trail, which is never cascaded, keeps the fact that it was issued.

Revision ID: c58e1d4a7b92
Revises: a1c93b27e5d8
Create Date: 2026-12-04 09:00:00.000000+00:00
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "c58e1d4a7b92"
down_revision: str | None = "a1c93b27e5d8"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "facility_enrollment_code",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("facility_id", sa.Uuid(), nullable=False),
        sa.Column("code_hash", sa.String(length=64), nullable=False),
        sa.Column("code_hint", sa.String(length=16), nullable=False),
        sa.Column("label", sa.String(length=256), nullable=True),
        sa.Column("issued_by_id", sa.Uuid(), nullable=True),
        sa.Column("issued_by_label", sa.String(length=256), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("max_redemptions", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("redemption_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("last_redeemed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_reason", sa.Text(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.ForeignKeyConstraint(["facility_id"], ["facility.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["issued_by_id"], ["app_user.id"], ondelete="SET NULL"),
    )
    op.create_index(
        "ix_facility_enrollment_code_facility_id",
        "facility_enrollment_code",
        ["facility_id"],
    )
    op.create_index(
        "ix_facility_enrollment_code_code_hash",
        "facility_enrollment_code",
        ["code_hash"],
        unique=True,
    )


def downgrade() -> None:
    op.drop_index("ix_facility_enrollment_code_code_hash", table_name="facility_enrollment_code")
    op.drop_index("ix_facility_enrollment_code_facility_id", table_name="facility_enrollment_code")
    op.drop_table("facility_enrollment_code")
