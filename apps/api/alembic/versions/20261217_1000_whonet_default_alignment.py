"""Align the platform with WHONET's default configuration

Compared column by column against a default WHONET 2026 data file, the
platform disagreed with it in two places that a laboratory running that file
meets on its first upload:

1. **Two agent columns had no dictionary entry.** ``AXS_ND`` (amoxicillin-
   sulbactam) and ``GEH_ND120`` (the high-level gentamicin screen) are in the
   default configuration. Every result in either column arrived as an unknown
   antimicrobial and was skipped. They are added here, under WHONET's own
   codes, only where a deployment does not already hold them.

2. **Care setting was compulsory, and the default file has no column for it.**
   The default configuration carries no ward, ward type or patient-type column,
   so a compulsory care-setting header left the laboratory's mapping
   permanently incomplete and every upload refused — over a field that uploads
   perfectly well as "not recorded". The shipped default is now optional.

   Only the built-in header is relaxed. A programme that wants it compulsory
   can make it so again from the data-header screen; this changes the shipped
   default, it does not override a later decision, because no decision about
   it could have been taken that the default did not already force.

Downgrade removes the two agents only where no result references them, and
makes care setting compulsory again.

Revision ID: 9e3a1c7d5b20
Revises: 7b4e2d905c13
Create Date: 2026-12-17 10:00:00.000000+00:00
"""

import uuid
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "9e3a1c7d5b20"
down_revision: str | None = "7b4e2d905c13"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

AGENTS = (
    ("AXS", "Amoxicillin-sulbactam", "beta_lactam_inhibitor_combination", 22),
    ("GEH", "Gentamicin-high level", "aminoglycoside", 52),
)


def upgrade() -> None:
    bind = op.get_bind()
    for code, name, antimicrobial_class, order in AGENTS:
        exists = bind.execute(
            sa.text("SELECT 1 FROM canonical_antibiotic WHERE code = :code"), {"code": code}
        ).first()
        if exists:
            continue
        bind.execute(
            sa.text(
                "INSERT INTO canonical_antibiotic "
                "(id, code, name, antimicrobial_class, target_kingdom, display_order, is_active) "
                "VALUES (:id, :code, :name, CAST(:class AS antimicrobial_class), "
                "CAST('bacteria' AS antibiotic_target_kingdom), :order, true)"
            ),
            {
                "id": uuid.uuid4(),
                "code": code,
                "name": name,
                "class": antimicrobial_class,
                "order": order,
            },
        )

    op.execute(
        "UPDATE platform_field SET is_required = false "
        "WHERE key = 'careSetting' AND is_builtin = true"
    )


def downgrade() -> None:
    op.execute(
        "UPDATE platform_field SET is_required = true "
        "WHERE key = 'careSetting' AND is_builtin = true"
    )
    for code, *_ in AGENTS:
        op.execute(
            sa.text(
                "DELETE FROM canonical_antibiotic a WHERE a.code = :code AND NOT EXISTS "
                "(SELECT 1 FROM ast_result r WHERE r.canonical_antibiotic_id = a.id)"
            ).bindparams(code=code)
        )
