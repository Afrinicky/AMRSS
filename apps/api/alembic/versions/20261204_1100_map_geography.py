"""Where a block, a district and a laboratory are on the map.

Three nullable additions and no backfill, deliberately.

``boundary_code`` links a row to a published administrative shape by its code.
It is nullable because the link is a claim somebody has to make: a surveillance
block is not automatically coterminous with an administrative region, and
guessing the link by name would quietly put a district's results inside the
wrong outline — a mistake nobody would see, because the map would look right.

``latitude``/``longitude`` are the laboratory's own position. Nullable because
the overwhelming majority of rows will not have them on the day this runs, and
a facility without coordinates is drawn at its district's centroid rather than
dropped.

Revision ID: d7f2a91c6e30
Revises: c58e1d4a7b92
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "d7f2a91c6e30"
down_revision: str | None = "c58e1d4a7b92"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("regional_block", sa.Column("boundary_code", sa.String(length=16), nullable=True))
    op.create_index(
        "ix_regional_block_boundary_code", "regional_block", ["boundary_code"], unique=False
    )

    op.add_column("district", sa.Column("boundary_code", sa.String(length=64), nullable=True))
    op.create_index("ix_district_boundary_code", "district", ["boundary_code"], unique=False)

    op.add_column("facility", sa.Column("latitude", sa.Float(), nullable=True))
    op.add_column("facility", sa.Column("longitude", sa.Float(), nullable=True))

    # A coordinate pair is one value: half of one places a laboratory on the
    # equator or the prime meridian, which is a plausible-looking lie rather
    # than a visible gap. Enforced here so no code path can write a half.
    op.create_check_constraint(
        "coordinates_are_a_pair",
        "facility",
        "(latitude IS NULL) = (longitude IS NULL)",
    )
    op.create_check_constraint(
        "coordinates_in_range",
        "facility",
        "latitude IS NULL OR (latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180)",
    )


def downgrade() -> None:
    op.drop_constraint("coordinates_in_range", "facility", type_="check")
    op.drop_constraint("coordinates_are_a_pair", "facility", type_="check")
    op.drop_column("facility", "longitude")
    op.drop_column("facility", "latitude")
    op.drop_index("ix_district_boundary_code", table_name="district")
    op.drop_column("district", "boundary_code")
    op.drop_index("ix_regional_block_boundary_code", table_name="regional_block")
    op.drop_column("regional_block", "boundary_code")
