"""Facility contact details, and changes a laboratory proposes

A laboratory knows its own name, its contact and where it stands better than
head office does. But the facility register is programme infrastructure —
regional and national figures are grouped by it and the map is drawn from it —
so the laboratory proposes and a district, regional or national administrator
rules. This adds the contact columns there was nowhere to put before, and the
table those proposals live in.

The facility code is deliberately not proposable and gets no column here: it is
the identity every batch ever submitted is tied to.

Revision ID: 46742a16028c
Revises: c4a1d9e77b20
Create Date: 2026-12-06 12:06:01.659814+00:00
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "46742a16028c"
down_revision: str | None = "c4a1d9e77b20"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "facility_change_request",
        sa.Column("id", sa.UUID(), nullable=False),
        sa.Column("facility_id", sa.UUID(), nullable=False),
        sa.Column("requested_by_id", sa.UUID(), nullable=True),
        sa.Column("requested_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("reason", sa.Text(), nullable=False),
        sa.Column(
            "status",
            sa.Enum(
                "pending",
                "approved",
                "rejected",
                "withdrawn",
                name="facility_change_status",
            ),
            nullable=False,
        ),
        # Only the fields actually being changed, so a request to correct one
        # coordinate is not also a silent re-assertion of the name.
        sa.Column("proposed", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        # The same fields as they stood when the request was made, which is
        # what makes the decision reviewable later.
        sa.Column("previous", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("decided_by_id", sa.UUID(), nullable=True),
        sa.Column("decided_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("decision_reason", sa.Text(), nullable=True),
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
            ["decided_by_id"],
            ["app_user.id"],
            name=op.f("fk_facility_change_request_decided_by_id_app_user"),
        ),
        sa.ForeignKeyConstraint(
            ["facility_id"],
            ["facility.id"],
            name=op.f("fk_facility_change_request_facility_id_facility"),
        ),
        sa.ForeignKeyConstraint(
            ["requested_by_id"],
            ["app_user.id"],
            name=op.f("fk_facility_change_request_requested_by_id_app_user"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_facility_change_request")),
    )
    op.create_index(
        op.f("ix_facility_change_request_facility_id"),
        "facility_change_request",
        ["facility_id"],
        unique=False,
    )
    op.create_index(
        op.f("ix_facility_change_request_status"),
        "facility_change_request",
        ["status"],
        unique=False,
    )

    # Institutional, not clinical: the person reachable about uploads and
    # quality. Never published, and never carried in a batch.
    op.add_column("facility", sa.Column("contact_name", sa.String(length=128), nullable=True))
    op.add_column("facility", sa.Column("contact_email", sa.String(length=256), nullable=True))
    op.add_column("facility", sa.Column("contact_phone", sa.String(length=64), nullable=True))


def downgrade() -> None:
    op.drop_column("facility", "contact_phone")
    op.drop_column("facility", "contact_email")
    op.drop_column("facility", "contact_name")
    op.drop_index(
        op.f("ix_facility_change_request_status"), table_name="facility_change_request"
    )
    op.drop_index(
        op.f("ix_facility_change_request_facility_id"), table_name="facility_change_request"
    )
    op.drop_table("facility_change_request")
    # The table is gone but its enum type is not: Postgres keeps it, and a
    # re-upgrade would fail trying to create one that already exists.
    postgresql.ENUM(name="facility_change_status").drop(op.get_bind(), checkfirst=True)
