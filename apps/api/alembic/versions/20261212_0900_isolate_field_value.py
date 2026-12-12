"""Somewhere for a programme-defined header's value to land

The registry let a superadmin declare a header. A declared header is of no use
until a value can be carried, so this adds the side table that holds one.

A side table and not a JSON column on isolate, deliberately. The isolate
table's own docstring promises that a direct identifier has no column to land
in; a free-form JSON column would have retired that promise in one line. Here
a value exists only against a registry row, so ingestion can refuse a key the
registry does not hold, has retired, or has not marked for transmission.

Revision ID: 3c8f61b47ad9
Revises: 7d1e5a90c4b2
Create Date: 2026-12-12 09:00:00.000000+00:00
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "3c8f61b47ad9"
down_revision: str | None = "7d1e5a90c4b2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "isolate_field_value",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("isolate_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("platform_field_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("value", sa.String(length=512), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["isolate_id"],
            ["isolate.id"],
            name="fk_isolate_field_value_isolate_id_isolate",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["platform_field_id"],
            ["platform_field.id"],
            name="fk_isolate_field_value_platform_field_id_platform_field",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_isolate_field_value"),
        sa.UniqueConstraint("isolate_id", "platform_field_id", name="uq_isolate_field_value"),
    )
    op.create_index("ix_isolate_field_value_isolate_id", "isolate_field_value", ["isolate_id"])
    op.create_index("ix_isolate_field_value_field", "isolate_field_value", ["platform_field_id"])


def downgrade() -> None:
    op.drop_index("ix_isolate_field_value_field", table_name="isolate_field_value")
    op.drop_index("ix_isolate_field_value_isolate_id", table_name="isolate_field_value")
    op.drop_table("isolate_field_value")
