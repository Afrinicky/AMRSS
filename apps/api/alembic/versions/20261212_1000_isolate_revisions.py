"""Let a corrected bench result replace the one the platform holds

Until now a record was identified by its source hash and a second arrival of
the same hash was skipped. That is right for a retransmission and wrong for a
correction: a laboratory that fixes a susceptibility reading in WHONET had no
way to make the platform agree with its own bench book, because the hash does
not cover what the record says.

An amendment is therefore a new row that supersedes the old one, never an
update in place. The earlier revision stays, so a figure that changed can be
traced to the correction that changed it, and it leaves every aggregate at
once because eligibility is enforced in a single statement.

The unique constraint becomes a partial unique index for the same reason: one
*current* revision per source record, with its history unconstrained beside it.

Revision ID: 5a2f70c91b64
Revises: 3c8f61b47ad9
Create Date: 2026-12-12 10:00:00.000000+00:00
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "5a2f70c91b64"
down_revision: str | None = "3c8f61b47ad9"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("isolate", sa.Column("content_hash", sa.String(length=64), nullable=True))
    op.add_column(
        "isolate",
        sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
    )
    op.add_column(
        "isolate", sa.Column("superseded_at", sa.DateTime(timezone=True), nullable=True)
    )
    op.add_column("isolate", sa.Column("superseded_by_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        "fk_isolate_superseded_by_id_isolate",
        "isolate",
        "isolate",
        ["superseded_by_id"],
        ["id"],
    )

    # Every row that exists is current, so the partial index accepts exactly
    # what the plain constraint accepted and the swap cannot fail on live data.
    op.drop_constraint("isolate_source_record", "isolate", type_="unique")
    op.create_index(
        "isolate_source_record",
        "isolate",
        ["facility_id", "source_record_hash"],
        unique=True,
        postgresql_where=sa.text("superseded_at IS NULL"),
    )


def downgrade() -> None:
    # A record amended since the upgrade has more than one row per source hash,
    # so the plain constraint cannot be restored while they are there. The
    # superseded rows are what the upgrade added; dropping them returns the
    # table to one row per record, which is what the constraint describes.
    op.execute(sa.text("DELETE FROM isolate WHERE superseded_at IS NOT NULL"))

    op.drop_index("isolate_source_record", table_name="isolate")
    op.create_unique_constraint(
        "isolate_source_record", "isolate", ["facility_id", "source_record_hash"]
    )
    op.drop_constraint("fk_isolate_superseded_by_id_isolate", "isolate", type_="foreignkey")
    op.drop_column("isolate", "superseded_by_id")
    op.drop_column("isolate", "superseded_at")
    op.drop_column("isolate", "revision")
    op.drop_column("isolate", "content_hash")
