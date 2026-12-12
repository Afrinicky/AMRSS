"""The platform's own data headers, declared rather than compiled in

WHONET has a configuration, not a schema: the same concept is SPEC_DATE at one
bench and DATE_SPEC at the next. The uploader already coped by detecting
columns against a hardcoded candidate list, which meant a programme whose
national configuration spells something differently needed a new installer on
every bench.

This moves that list into the database, where a superadmin owns it: the label,
whether mapping it is compulsory, the aliases detection recognises, and — for
fields a programme adds itself — whether the values leave the laboratory at
all. The default for that last one is local, so the isolate table keeps the
property that a direct identifier has nowhere to land.

Revision ID: 7d1e5a90c4b2
Revises: 46742a16028c
Create Date: 2026-12-11 10:00:00.000000+00:00
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "7d1e5a90c4b2"
down_revision: str | None = "46742a16028c"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    field_group = postgresql.ENUM(
        "patient",
        "specimen",
        "organism",
        "result",
        "context",
        name="platform_field_group",
        create_type=False,
    )
    field_type = postgresql.ENUM(
        "text",
        "date",
        "integer",
        "decimal",
        "code",
        name="platform_field_type",
        create_type=False,
    )
    field_transmission = postgresql.ENUM(
        "local",
        "surveillance",
        name="platform_field_transmission",
        create_type=False,
    )
    field_group.create(op.get_bind(), checkfirst=True)
    field_type.create(op.get_bind(), checkfirst=True)
    field_transmission.create(op.get_bind(), checkfirst=True)

    op.create_table(
        "platform_field",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("key", sa.String(length=64), nullable=False),
        sa.Column("label", sa.String(length=128), nullable=False),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("group", field_group, nullable=False),
        sa.Column("data_type", field_type, nullable=False),
        sa.Column("is_required", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("is_builtin", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("is_essential", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("transmission", field_transmission, nullable=False, server_default="local"),
        sa.Column(
            "aliases",
            postgresql.ARRAY(sa.String(length=128)),
            nullable=False,
            server_default="{}",
        ),
        sa.Column("display_order", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("updated_by_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("updated_by_label", sa.String(length=256), nullable=True),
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
            ["updated_by_id"], ["app_user.id"], name="fk_platform_field_updated_by_id_app_user"
        ),
        sa.PrimaryKeyConstraint("id", name="pk_platform_field"),
        sa.UniqueConstraint("key", name="uq_platform_field_key"),
    )
    op.create_index("ix_platform_field_order", "platform_field", ["display_order", "key"])


def downgrade() -> None:
    op.drop_index("ix_platform_field_order", table_name="platform_field")
    op.drop_table("platform_field")
    for name in (
        "platform_field_transmission",
        "platform_field_type",
        "platform_field_group",
    ):
        postgresql.ENUM(name=name).drop(op.get_bind(), checkfirst=True)
