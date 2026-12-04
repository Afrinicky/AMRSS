"""Roles as data, per-account permission grants, and a read scope of its own

Four changes, and they are one change: making access control something an
administrator configures rather than something only a release can alter.

- **``role_definition``.** Every role gets a row. The built-in ones are seeded
  here and marked ``is_builtin``, which makes them read-only at the API: their
  permissions stay in ``amrss.security.permissions.ROLE_PERMISSIONS``, reviewed
  with the code that depends on them. A custom role is the editable case — a
  permission set attached to a built-in *tier*, which it borrows its rank and
  its geography from, so no role defined at runtime can invent a new rung on the
  authority ladder.

- **``user_permission_grant``.** One permission, added to or taken from one
  account, by somebody named, with a reason and a date. This is the "grant or
  remove access" control. A row is a decision, which is why it is a table and
  not a column; deleting the row returns the account to its role, a third state
  distinct from an explicit grant or an explicit refusal.

- **``app_user.view_scope``.** How far an account *reads*, separately from how
  far it may act. A laboratory scientist contributes to one laboratory and must
  not touch another, but reading only that laboratory's figures tells them
  nothing about the district they serve — and a resistance pattern is only a
  pattern across laboratories. ``NULL`` means the role's default.

- **Two roles retired.** ``data_steward``'s powers now sit with the two
  administrator tiers, which already held most of them; the audit trail is
  national. Accounts holding either are reassigned below. Both labels stay in
  the ``user_role`` enum type: PostgreSQL cannot drop an enum value in place,
  historical audit rows reference them, and an unused label is harmless. No new
  account can be given one, because the application enum no longer offers them.

Revision ID: f1c4a73b8d52
Revises: e4b81f2c9a07
Create Date: 2026-12-05 09:00:00.000000+00:00
"""

import uuid
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "f1c4a73b8d52"
down_revision: str | None = "e4b81f2c9a07"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


#: The built-in roles, seeded so one screen can list every role that exists.
#: ``permissions`` is left empty on purpose: for a built-in row it is never
#: read, and filling it in would create a second copy of the permission table
#: that could drift from the authoritative one in source.
BUILTIN_ROLES: tuple[tuple[str, str, str, str, str], ...] = (
    (
        "superadmin",
        "Superadmin",
        "superadmin",
        "national",
        "National authority over the whole programme. Creates regional blocks, "
        "publishes the breakpoint table every facility interprets against, reads "
        "the audit trail, and administers every account.",
    ),
    (
        "regional_amr_administrator",
        "Regional AMR administrator",
        "regional_amr_administrator",
        "regional",
        "Overall authority within one regional block: enrols its facilities, sets "
        "its methodology, reviews its uploads and administers its accounts. Sees "
        "nothing outside its own region.",
    ),
    (
        "district_amr_administrator",
        "District AMR administrator",
        "district_amr_administrator",
        "district",
        "Runs one district: enrols its laboratories, reviews and retracts what "
        "they submit, and administers their accounts. Does not set how the region "
        "operates.",
    ),
    (
        "facility_administrator",
        "Facility administrator",
        "facility_administrator",
        "facility",
        "Manages the accounts at one laboratory, and — where an override has been "
        "granted — that laboratory's local breakpoints.",
    ),
    (
        "laboratory_staff",
        "Laboratory scientist",
        "laboratory_staff",
        "district",
        "Uploads results and attests quality control for one laboratory — its own, "
        "and never another's. Reads as far as the view scope on the account allows.",
    ),
    (
        "clinician",
        "Clinician",
        "clinician",
        "district",
        "Reads and filters surveillance: the antibiogram, the empiric guidance and "
        "the patterns behind them. Contributes nothing and modifies nothing.",
    ),
)


def upgrade() -> None:
    view_scope = postgresql.ENUM(
        "facility", "district", "regional", "national", name="view_scope", create_type=False
    )
    view_scope.create(op.get_bind(), checkfirst=True)
    grant_effect = postgresql.ENUM("grant", "revoke", name="grant_effect", create_type=False)
    grant_effect.create(op.get_bind(), checkfirst=True)

    user_role = postgresql.ENUM(name="user_role", create_type=False)

    op.create_table(
        "role_definition",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("key", sa.String(length=64), nullable=False),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("description", sa.String(length=1024), nullable=False),
        sa.Column("is_builtin", sa.Boolean(), nullable=False),
        sa.Column("base_role", user_role, nullable=False),
        sa.Column("permissions", postgresql.ARRAY(sa.String(length=64)), nullable=False),
        sa.Column("default_view_scope", view_scope, nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False),
        sa.Column("created_by_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("created_by_label", sa.String(length=256), nullable=True),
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
            ["created_by_id"],
            ["app_user.id"],
            name="fk_role_definition_created_by_id_app_user",
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_role_definition"),
        sa.UniqueConstraint("key", name="uq_role_definition_key"),
    )

    op.create_table(
        "user_permission_grant",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("user_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("permission", sa.String(length=64), nullable=False),
        sa.Column("effect", grant_effect, nullable=False),
        sa.Column("reason", sa.String(length=512), nullable=False),
        sa.Column("granted_by_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("granted_by_label", sa.String(length=256), nullable=True),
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
            ["user_id"],
            ["app_user.id"],
            name="fk_user_permission_grant_user_id_app_user",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["granted_by_id"],
            ["app_user.id"],
            name="fk_user_permission_grant_granted_by_id_app_user",
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_user_permission_grant"),
        sa.UniqueConstraint("user_id", "permission", name="uq_user_permission"),
    )
    op.create_index(
        "ix_user_permission_grant_user_id", "user_permission_grant", ["user_id"], unique=False
    )

    op.add_column(
        "app_user",
        sa.Column("role_definition_id", postgresql.UUID(as_uuid=True), nullable=True),
    )
    op.create_foreign_key(
        "fk_app_user_role_definition_id_role_definition",
        "app_user",
        "role_definition",
        ["role_definition_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index(
        "ix_app_user_role_definition_id", "app_user", ["role_definition_id"], unique=False
    )
    op.add_column("app_user", sa.Column("view_scope", view_scope, nullable=True))

    for key, name, base_role, scope, description in BUILTIN_ROLES:
        op.execute(
            sa.text(
                """
                INSERT INTO role_definition
                    (id, key, name, description, is_builtin, base_role, permissions,
                     default_view_scope, is_active)
                VALUES
                    (:id, :key, :name, :description, true, CAST(:base_role AS user_role),
                     ARRAY[]::varchar[], CAST(:scope AS view_scope), true)
                ON CONFLICT (key) DO NOTHING
                """
            ).bindparams(
                id=uuid.uuid4(),
                key=key,
                name=name,
                description=description,
                base_role=base_role,
                scope=scope,
            )
        )

    # Reassign the two retired roles.
    #
    # A data steward's permissions are a subset of the regional administrator's,
    # so the move loses nothing it held; it is block-scoped already, and given a
    # block where the deployment has exactly one. An auditor becomes a clinician
    # — read-only and block-scoped, as it was — and loses ``audit:read``, which
    # is now national. That is the intended change and not an accident of the
    # migration: a named person who needs the trail is granted the permission on
    # their own account, which is itself an entry in it.
    op.execute(
        sa.text(
            """
            UPDATE app_user
            SET role = 'regional_amr_administrator',
                regional_block_id = COALESCE(
                    regional_block_id,
                    CASE
                        WHEN (SELECT count(*) FROM regional_block) = 1
                        THEN (SELECT id FROM regional_block)
                        ELSE NULL
                    END
                )
            WHERE role = 'data_steward'
            """
        )
    )
    op.execute(
        sa.text(
            """
            UPDATE app_user
            SET role = 'clinician',
                regional_block_id = COALESCE(
                    regional_block_id,
                    CASE
                        WHEN (SELECT count(*) FROM regional_block) = 1
                        THEN (SELECT id FROM regional_block)
                        ELSE NULL
                    END
                )
            WHERE role = 'auditor'
            """
        )
    )


def downgrade() -> None:
    # The role reassignments are not reversed: the original role of each migrated
    # account is not recorded, and the labels they would revert to still exist in
    # the enum, so a downgrade leaves those accounts where this migration put
    # them. Any per-account grant goes with the table, which returns every
    # account to its role's own permissions — the state the previous schema could
    # express.
    op.drop_column("app_user", "view_scope")
    op.drop_index("ix_app_user_role_definition_id", table_name="app_user")
    op.drop_constraint(
        "fk_app_user_role_definition_id_role_definition", "app_user", type_="foreignkey"
    )
    op.drop_column("app_user", "role_definition_id")
    op.drop_index("ix_user_permission_grant_user_id", table_name="user_permission_grant")
    op.drop_table("user_permission_grant")
    op.drop_table("role_definition")
    postgresql.ENUM(name="grant_effect").drop(op.get_bind(), checkfirst=True)
    postgresql.ENUM(name="view_scope").drop(op.get_bind(), checkfirst=True)
