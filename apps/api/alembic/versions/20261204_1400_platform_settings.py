"""Platform settings, and where an organism sits on the published priority lists.

Revision ID: e4b81f2c9a07
Revises: d7f2a91c6e30
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "e4b81f2c9a07"
down_revision: str | None = "d7f2a91c6e30"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "platform_setting",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("key", sa.String(length=64), nullable=False),
        sa.Column("regional_block_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("value", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("updated_by_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("updated_by_label", sa.String(length=256), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"),
                  nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.text("now()"),
                  nullable=False),
        sa.ForeignKeyConstraint(["regional_block_id"], ["regional_block.id"], ondelete="CASCADE",
                                name=op.f("fk_platform_setting_regional_block_id_regional_block")),
        sa.ForeignKeyConstraint(["updated_by_id"], ["app_user.id"], ondelete="SET NULL",
                                name=op.f("fk_platform_setting_updated_by_id_app_user")),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_platform_setting")),
        sa.UniqueConstraint("key", "regional_block_id",
                            name=op.f("uq_platform_setting_key_regional_block_id")),
    )
    op.create_index(op.f("ix_platform_setting_key"), "platform_setting", ["key"], unique=False)

    op.add_column(
        "canonical_organism", sa.Column("surveillance_tier", sa.String(length=16), nullable=True)
    )
    op.add_column(
        "canonical_organism",
        sa.Column("surveillance_source", sa.String(length=128), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("canonical_organism", "surveillance_source")
    op.drop_column("canonical_organism", "surveillance_tier")
    op.drop_index(op.f("ix_platform_setting_key"), table_name="platform_setting")
    op.drop_table("platform_setting")
