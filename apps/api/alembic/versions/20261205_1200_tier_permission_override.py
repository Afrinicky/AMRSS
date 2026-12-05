"""A built-in tier's permissions, where somebody has deliberately changed them

Until now a built-in tier was fixed in source and the API refused to write to
it, so that the code and the database could never disagree about who may
publish breakpoints. The programme needs to tune a tier without waiting for a
release, so the refusal is lifted — but not by making the row mutable.

``permission_override`` is NULL for every tier nobody has touched, and
``ROLE_PERMISSIONS`` applies exactly as before. Where it is set, it is the
tier's permissions, and because the source set is still right there in code the
screen can show what was added, what was removed, and put it back in one
action. A single mutable column would have lost all three.

The superadmin tier is refused at the API rather than here: a column cannot
express "except that one", and the rule belongs where its reason can be read.
It is what guarantees there is always an account that can undo a change made
on this screen.

Revision ID: b83c17ef50da
Revises: f1c4a73b8d52
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "b83c17ef50da"
down_revision: str | None = "f1c4a73b8d52"
branch_labels: Sequence[str] | None = None
depends_on: Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "role_definition",
        sa.Column(
            "permission_override",
            postgresql.ARRAY(sa.String(length=64)),
            nullable=True,
        ),
    )


def downgrade() -> None:
    # Dropping the column restores every tier to its source permissions, which
    # is the safe direction: an override is an addition to what the release
    # shipped, never a replacement for it.
    op.drop_column("role_definition", "permission_override")
