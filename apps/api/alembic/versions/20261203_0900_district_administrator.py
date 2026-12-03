"""The district tier: a district administrator, and the column that bounds it

Authority in this programme runs national → regional → facility, and the
district existed in the schema as geography without anybody responsible for it.
This adds the missing rung.

- **``district_amr_administrator``** joins ``user_role``. It stands to a region
  as a region stands to the country: it runs one district's laboratories,
  reviews what they submit and administers their accounts. What it deliberately
  does not get is anything that decides how the *block* behaves — alerting,
  methodology, the dictionary, quality gating — because a district changing
  those would move figures belonging to the districts beside it.

- **``app_user.district_id``** is what makes the boundary real. Permissions
  alone cannot express it: a district administrator and a regional one would
  read almost identically from the permission table, and the difference between
  them is entirely a matter of scope. Nullable, because every other role leaves
  it empty, and read only for the role that it bounds — see
  ``Principal.home_district_id``. An account of another role that happens to
  carry a district is not narrowed by it, since a boundary that depended on
  which columns were filled in would be a coincidence rather than a rule.

Nothing is reassigned. Existing accounts keep the role and the scope they have,
and a deployment gains districts administrators only when it appoints them.

``ALTER TYPE ... ADD VALUE`` needs its own transaction: PostgreSQL 12 and later
allow it inside one but then refuse to *use* the new value until that
transaction commits. ``autocommit_block`` is the way to get one. What must not
be done is calling ``op.get_bind().commit()`` by hand — it ends the transaction
Alembic is running in, and everything after it, the ``alembic_version`` bump
included, is discarded without an error. See the 20260821 migration, which
carries the same warning for the same reason.

Revision ID: a1c93b27e5d8
Revises: d4f60b8ac215
Create Date: 2026-12-03 09:00:00.000000+00:00
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "a1c93b27e5d8"
down_revision: str | None = "d4f60b8ac215"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.get_context().autocommit_block():
        op.execute("ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'district_amr_administrator'")

    op.add_column("app_user", sa.Column("district_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        "fk_app_user_district_id_district",
        "app_user",
        "district",
        ["district_id"],
        ["id"],
    )
    op.create_index("ix_app_user_district_id", "app_user", ["district_id"])


def downgrade() -> None:
    op.drop_index("ix_app_user_district_id", table_name="app_user")
    op.drop_constraint("fk_app_user_district_id_district", "app_user", type_="foreignkey")
    op.drop_column("app_user", "district_id")
    # The enum value stays. PostgreSQL cannot drop one in place, and an unused
    # label is harmless; audit rows written while it existed still name it.
