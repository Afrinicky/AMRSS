"""The Word artefact of a generated report

A report was stored as a PDF and a spreadsheet. The PDF is what gets circulated
and filed; the spreadsheet is what gets re-analysed. Neither is what a
programme officer wants when the quarterly report has to become three
paragraphs of a national bulletin with the antibiogram underneath — that is an
editing job, and editing a PDF is a worse job than it looks.

Nullable, and left null for every report generated before now. A report is a
snapshot: it keeps saying in October what the committee discussed in April,
which is the whole reason the artefacts are stored rather than re-rendered on
demand. Back-filling this column would mean re-rendering old reports from an
aggregate that has since moved, producing a Word file that disagrees with the
PDF beside it. An older report offers two formats instead of three, and the
listing says so.

Revision ID: c4a1d9e77b20
Revises: b83c17ef50da
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "c4a1d9e77b20"
down_revision: str | None = "b83c17ef50da"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("generated_report", sa.Column("docx_bytes", sa.LargeBinary(), nullable=True))


def downgrade() -> None:
    op.drop_column("generated_report", "docx_bytes")
