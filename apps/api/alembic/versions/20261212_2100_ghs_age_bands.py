"""Re-band isolates on the Ghana Health Service age grouping

The platform shipped five age bands — ``<5``, ``5-14``, ``15-44``, ``45-64``,
``65+`` — which are a generic surveillance grouping and not the national one. A
figure produced here could not be set beside a figure from any other Ghanaian
report without rebanding one of them, and the paediatric end hid the
distinction that matters most: a neonate, an infant and a toddler have
different flora, different exposures and different agents available to them,
and ``<5`` held all three.

This replaces the type with the GHS grouping: ``<28d``, ``1-11m``, ``1-4`` and
then five-year bands to ``80+``. ``<1y`` is added beside them for the case a
WHONET file cannot resolve — an age recorded as 0 whole years, with no date of
birth, is somewhere under one and the laboratory cannot say where.

**Existing rows are approximated, and the approximation is lossy.** The
platform never receives an exact age, only a band, so a stored ``<5`` cannot be
told apart from a neonate, an infant or a four-year-old; there is nothing to
re-derive from. Each old band is mapped to the new band holding its midpoint:

===========  ==========  =========================================
Old          New         Why
===========  ==========  =========================================
``<5``       ``1-4``     Midpoint 2. Most of the old band's span.
``5-14``     ``5-9``     Midpoint 9.5.
``15-44``    ``25-29``   Midpoint 29.5.
``45-64``    ``50-54``   Midpoint 54.5.
``65+``      ``65-69``   The youngest band it can be.
``unknown``  ``unknown``
===========  ==========  =========================================

That is defensible only because no production isolates exist yet: it was taken
as a decision for demonstration and test data, not as a way of preserving real
surveillance. A deployment that has accepted real uploads must not run this
without deciding for itself what those isolates are worth — the honest
alternative is ``unknown``, and the line below is one word to change.

PostgreSQL cannot drop a value from an enum, so the type is rebuilt rather than
altered: a new type, the column cast through text with the mapping applied,
then the old type dropped and the new one renamed into its place.

Revision ID: 7b4e2d905c13
Revises: 5a2f70c91b64
Create Date: 2026-12-12 21:00:00.000000+00:00
"""

from collections.abc import Sequence

from alembic import op

revision: str = "7b4e2d905c13"
down_revision: str | None = "5a2f70c91b64"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

NEW_BANDS = (
    "<28d",
    "1-11m",
    "<1y",
    "1-4",
    "5-9",
    "10-14",
    "15-19",
    "20-24",
    "25-29",
    "30-34",
    "35-39",
    "40-44",
    "45-49",
    "50-54",
    "55-59",
    "60-64",
    "65-69",
    "70-74",
    "75-79",
    "80+",
    "unknown",
)

OLD_BANDS = ("<5", "5-14", "15-44", "45-64", "65+", "unknown")

#: Old → new, by the midpoint of the old band. See the module docstring.
FORWARD = {"<5": "1-4", "5-14": "5-9", "15-44": "25-29", "45-64": "50-54", "65+": "65-69"}

#: New → old, by which old band contains the new one. Every new band falls
#: wholly inside exactly one old band, so coming back is unambiguous even
#: though going forward was not.
BACKWARD = {
    "<28d": "<5",
    "1-11m": "<5",
    "<1y": "<5",
    "1-4": "<5",
    "5-9": "5-14",
    "10-14": "5-14",
    "15-19": "15-44",
    "20-24": "15-44",
    "25-29": "15-44",
    "30-34": "15-44",
    "35-39": "15-44",
    "40-44": "15-44",
    "45-49": "45-64",
    "50-54": "45-64",
    "55-59": "45-64",
    "60-64": "45-64",
    "65-69": "65+",
    "70-74": "65+",
    "75-79": "65+",
    "80+": "65+",
}


def _rebuild(values: Sequence[str], mapping: dict[str, str]) -> None:
    """Swap the ``age_band`` type for one holding ``values``, remapping rows.

    The column default is dropped first and restored last: it is written in
    terms of the type being replaced, and PostgreSQL will not cast a column out
    from under one.
    """
    labels = ", ".join(f"'{value}'" for value in values)
    cases = "\n".join(f"        WHEN '{old}' THEN '{new}'" for old, new in mapping.items())

    op.execute(f"CREATE TYPE age_band_new AS ENUM ({labels})")
    op.execute("ALTER TABLE isolate ALTER COLUMN age_band DROP DEFAULT")
    op.execute(
        "ALTER TABLE isolate ALTER COLUMN age_band TYPE age_band_new USING (\n"
        "    CASE age_band::text\n"
        f"{cases}\n"
        "        ELSE age_band::text\n"
        "    END\n"
        ")::age_band_new"
    )
    op.execute("DROP TYPE age_band")
    op.execute("ALTER TYPE age_band_new RENAME TO age_band")
    op.execute("ALTER TABLE isolate ALTER COLUMN age_band SET DEFAULT 'unknown'")


def upgrade() -> None:
    _rebuild(NEW_BANDS, FORWARD)


def downgrade() -> None:
    _rebuild(OLD_BANDS, BACKWARD)
