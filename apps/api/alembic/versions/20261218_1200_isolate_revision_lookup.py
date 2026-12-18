"""Index the revision chain the figures now count by

Eligibility is the latest revision of a record in an accepted batch, not the
last one to arrive, so a correction held for review no longer takes the
accepted version out of the figures. Answering "is there a later accepted
revision of this record?" needs the record's revisions by facility and hash;
the existing unique index covers only the current row.

Revision ID: c41d8e2a7f90
Revises: 9e3a1c7d5b20
Create Date: 2026-12-18 12:00:00.000000+00:00
"""

from collections.abc import Sequence

from alembic import op

revision: str = "c41d8e2a7f90"
down_revision: str | None = "9e3a1c7d5b20"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_index(
        "ix_isolate_record_revision",
        "isolate",
        ["facility_id", "source_record_hash", "revision"],
    )


def downgrade() -> None:
    op.drop_index("ix_isolate_record_revision", table_name="isolate")
