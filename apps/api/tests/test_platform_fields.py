"""The platform's data headers, and the edits the registry refuses.

WHONET has a configuration, not a schema, so the uploader cannot ship knowing
which column means what. The registry is how a programme declares the headers
and a facility declares its own columns against them. These tests are about
the edits that must stay impossible: renaming a key every stored mapping
points at, relaxing a field the reader cannot work without, and marking a
header for transmission by accident.
"""

from __future__ import annotations

import os
import uuid

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from amrss import governance
from amrss.api.deps import national_only
from amrss.api.routers import fields as fields_router
from amrss.models import PlatformField
from amrss.models.enums import FieldGroup, FieldTransmission, FieldType, Role
from amrss.security.scope import Principal
from amrss.seed.platform_fields import BUILTIN_FIELDS, seed_platform_fields

DATABASE_URL = os.environ.get("AMRSS_DATABASE_URL")

ACTOR = "Test Superadmin <super@example.test>"


@pytest.fixture
def db_session() -> Session:
    """A session on a registry seeded from scratch, rolled back afterwards.

    The registry is cleared and re-seeded rather than taken as found, so
    "twenty-two headers, six compulsory" is a statement about the shipped
    declaration and not about which seed last ran against this database.
    """
    if not DATABASE_URL:
        pytest.skip("AMRSS_DATABASE_URL is not set; these tests need a live database")
    engine = create_engine(DATABASE_URL)
    try:
        connection = engine.connect()
    except OperationalError as exc:  # pragma: no cover - environment-dependent
        pytest.skip(f"database unreachable: {exc}")
    transaction = connection.begin()
    session = Session(bind=connection, join_transaction_mode="create_savepoint")

    session.query(PlatformField).delete(synchronize_session=False)
    seed_platform_fields(session, commit=False)

    try:
        yield session
    finally:
        session.close()
        transaction.rollback()
        connection.close()
        engine.dispose()


# ---------------------------------------------------------------------------
# What ships
# ---------------------------------------------------------------------------


class TestWhatShips:
    def test_the_declaration_matches_what_is_seeded(self, db_session: Session) -> None:
        rows = governance.list_fields(db_session)
        assert len(rows) == len(BUILTIN_FIELDS)
        assert {row.key for row in rows} == {seed.key for seed in BUILTIN_FIELDS}
        assert all(row.is_builtin for row in rows)

    def test_the_four_the_reader_cannot_work_without_are_essential(
        self, db_session: Session
    ) -> None:
        essential = {row.key for row in governance.list_fields(db_session) if row.is_essential}
        assert essential == {
            "patientIdentifier",
            "specimenDate",
            "specimenType",
            "organism",
        }

    def test_an_essential_header_is_always_compulsory_and_active(self, db_session: Session) -> None:
        for row in governance.list_fields(db_session):
            if row.is_essential:
                assert row.is_required
                assert row.is_active

    def test_the_identifier_is_never_transmitted(self, db_session: Session) -> None:
        """The hash leaves the laboratory; the identifier does not.

        A registry that reported ``patientIdentifier`` as a surveillance field
        would be contradicting the de-identification guarantee in writing.
        """
        row = governance.get_field(db_session, "patientIdentifier")
        assert row.transmission is FieldTransmission.LOCAL

    def test_free_text_is_never_transmitted(self, db_session: Session) -> None:
        for key in ("comment", "ward", "department", "specimenNumber"):
            assert governance.get_field(db_session, key).transmission is FieldTransmission.LOCAL

    def test_every_key_matches_a_field_the_reader_reads(self, db_session: Session) -> None:
        """The keys are the uploader's own field names, not a parallel vocabulary.

        If these drift the mapping screen silently stops filling the profile,
        which looks like a facility that mapped nothing.
        """
        assert {seed.key for seed in BUILTIN_FIELDS} >= {
            "patientIdentifier",
            "specimenDate",
            "specimenDateFallback",
            "specimenType",
            "specimenNumber",
            "careSetting",
            "organism",
            "rowKey",
        }

    def test_seeding_twice_adds_nothing(self, db_session: Session) -> None:
        assert seed_platform_fields(db_session, commit=False) == 0

    def test_seeding_again_does_not_revert_a_programme_decision(self, db_session: Session) -> None:
        governance.update_field(
            db_session,
            "sex",
            label="Sex at birth",
            is_required=True,
            actor_label=ACTOR,
        )
        seed_platform_fields(db_session, commit=False)
        row = governance.get_field(db_session, "sex")
        assert row.label == "Sex at birth"
        assert row.is_required

    def test_seeding_again_restores_what_the_reader_depends_on(self, db_session: Session) -> None:
        """A release that corrects an essential flag must win over stored state."""
        row = governance.get_field(db_session, "organism")
        row.is_essential = False
        row.is_required = False
        db_session.flush()

        seed_platform_fields(db_session, commit=False)
        row = governance.get_field(db_session, "organism")
        assert row.is_essential
        assert row.is_required


# ---------------------------------------------------------------------------
# Order
# ---------------------------------------------------------------------------


class TestOrder:
    def test_sections_come_in_the_order_a_record_is_read(self, db_session: Session) -> None:
        groups = [row.group for row in governance.list_fields(db_session)]
        first_seen = []
        for group in groups:
            if group not in first_seen:
                first_seen.append(group)
        assert first_seen == governance.fields.GROUP_ORDER

    def test_a_new_header_lands_at_the_end_of_its_own_section(self, db_session: Session) -> None:
        """Not at the end of the whole list, which is where it would be useless."""
        governance.create_field(
            db_session,
            label="Specimen volume",
            description="",
            group=FieldGroup.SPECIMEN,
            data_type=FieldType.DECIMAL,
            actor_label=ACTOR,
        )
        keys = [row.key for row in governance.list_fields(db_session)]
        specimen = [
            row.key
            for row in governance.list_fields(db_session)
            if row.group is FieldGroup.SPECIMEN
        ]
        assert specimen[-1] == "custom_specimenVolume"
        assert keys[-1] != "custom_specimenVolume"

    def test_two_sections_may_hold_the_same_position_number(self, db_session: Session) -> None:
        """``display_order`` is compared inside a section, never across them."""
        governance.create_field(
            db_session,
            label="Referring clinician",
            description="",
            group=FieldGroup.PATIENT,
            data_type=FieldType.TEXT,
            actor_label=ACTOR,
        )
        orders = [row.display_order for row in governance.list_fields(db_session)]
        assert len(orders) != len(set(orders))
        # And the list still reads section by section.
        self.test_sections_come_in_the_order_a_record_is_read(db_session)


# ---------------------------------------------------------------------------
# Adding a header
# ---------------------------------------------------------------------------


class TestAdding:
    def test_a_key_is_generated_from_the_label(self, db_session: Session) -> None:
        row, _ = governance.create_field(
            db_session,
            label="  Specimen   volume (mL) ",
            description="  Volume   received. ",
            group=FieldGroup.SPECIMEN,
            data_type=FieldType.DECIMAL,
            actor_label=ACTOR,
        )
        assert row.key == "custom_specimenVolumeMl"
        assert row.label == "Specimen volume (mL)"
        assert row.description == "Volume received."

    def test_a_custom_key_can_never_collide_with_a_built_in_one(self, db_session: Session) -> None:
        """Including a built-in key a later release adds.

        The guarantee is structural rather than a check: a programme-defined
        key always carries the prefix and a built-in one never does.
        """
        row, _ = governance.create_field(
            db_session,
            label="Organism group",
            description="",
            group=FieldGroup.ORGANISM,
            data_type=FieldType.CODE,
            actor_label=ACTOR,
        )
        assert row.key == "custom_organismGroup"
        assert not any(seed.key.startswith(governance.CUSTOM_PREFIX) for seed in BUILTIN_FIELDS)

    def test_a_label_that_differs_only_in_case_is_refused(self, db_session: Session) -> None:
        with pytest.raises(governance.FieldValidationError, match="already exists"):
            governance.create_field(
                db_session,
                label="WARD",
                description="",
                group=FieldGroup.CONTEXT,
                data_type=FieldType.TEXT,
                actor_label=ACTOR,
            )

    def test_two_labels_that_slug_the_same_get_distinct_keys(self, db_session: Session) -> None:
        """Punctuation distinguishes labels and does not survive into a key."""
        first, _ = governance.create_field(
            db_session,
            label="Volume",
            description="",
            group=FieldGroup.SPECIMEN,
            data_type=FieldType.DECIMAL,
            actor_label=ACTOR,
        )
        second, _ = governance.create_field(
            db_session,
            label="Volume (mL)",
            description="",
            group=FieldGroup.SPECIMEN,
            data_type=FieldType.DECIMAL,
            actor_label=ACTOR,
        )
        third, _ = governance.create_field(
            db_session,
            label="Volume, mL",
            description="",
            group=FieldGroup.SPECIMEN,
            data_type=FieldType.DECIMAL,
            actor_label=ACTOR,
        )
        assert first.key == "custom_volume"
        assert second.key == "custom_volumeMl"
        assert third.key == "custom_volumeMl2"

    def test_a_new_header_is_local_unless_asked_for(self, db_session: Session) -> None:
        """The de-identification guarantee as a default, not as a preference."""
        row, change = governance.create_field(
            db_session,
            label="Specimen volume",
            description="",
            group=FieldGroup.SPECIMEN,
            data_type=FieldType.DECIMAL,
            actor_label=ACTOR,
        )
        assert row.transmission is FieldTransmission.LOCAL
        assert change.notes == []

    def test_marking_a_new_header_for_transmission_warns(self, db_session: Session) -> None:
        _, change = governance.create_field(
            db_session,
            label="Specimen volume",
            description="",
            group=FieldGroup.SPECIMEN,
            data_type=FieldType.DECIMAL,
            transmission=FieldTransmission.SURVEILLANCE,
            actor_label=ACTOR,
        )
        assert any("leave the laboratory" in note for note in change.notes)

    def test_column_names_are_normalised_and_order_kept(self, db_session: Session) -> None:
        row, _ = governance.create_field(
            db_session,
            label="Specimen volume",
            description="",
            group=FieldGroup.SPECIMEN,
            data_type=FieldType.DECIMAL,
            aliases=[" spec_vol ", "VOLUME", "volume", "", "Spec_Vol"],
            actor_label=ACTOR,
        )
        assert row.aliases == ["SPEC_VOL", "VOLUME"]

    def test_the_actor_is_recorded_on_the_row(self, db_session: Session) -> None:
        row, _ = governance.create_field(
            db_session,
            label="Specimen volume",
            description="",
            group=FieldGroup.SPECIMEN,
            data_type=FieldType.DECIMAL,
            actor_label=ACTOR,
        )
        assert row.updated_by_label == ACTOR

    @pytest.mark.parametrize("label", ["", " ", "A", "--", "   ?  "])
    def test_an_unusable_label_is_refused(self, db_session: Session, label: str) -> None:
        with pytest.raises(governance.FieldValidationError):
            governance.create_field(
                db_session,
                label=label,
                description="",
                group=FieldGroup.PATIENT,
                data_type=FieldType.TEXT,
                actor_label=ACTOR,
            )

    def test_a_duplicate_label_is_refused(self, db_session: Session) -> None:
        """Two rows reading "Ward" in a mapping table is a trap, not a choice."""
        with pytest.raises(governance.FieldValidationError, match="already exists"):
            governance.create_field(
                db_session,
                label="Ward",
                description="",
                group=FieldGroup.CONTEXT,
                data_type=FieldType.TEXT,
                actor_label=ACTOR,
            )

    def test_too_many_column_names_are_refused(self, db_session: Session) -> None:
        with pytest.raises(governance.FieldValidationError):
            governance.create_field(
                db_session,
                label="Specimen volume",
                description="",
                group=FieldGroup.SPECIMEN,
                data_type=FieldType.DECIMAL,
                aliases=[f"COL_{n}" for n in range(governance.MAXIMUM_ALIASES + 1)],
                actor_label=ACTOR,
            )


# ---------------------------------------------------------------------------
# Changing a header
# ---------------------------------------------------------------------------


class TestChanging:
    def test_a_key_is_never_editable(self) -> None:
        """Not an assertion about a guard — there is no parameter for it.

        Every facility's stored mapping points at the key. The protection is
        that the signature offers no way to ask.
        """
        import inspect

        assert "key" not in [
            name
            for name, parameter in inspect.signature(governance.update_field).parameters.items()
            if parameter.kind is inspect.Parameter.KEYWORD_ONLY
        ]

    def test_a_built_in_header_can_be_relabelled_and_taught_new_columns(
        self, db_session: Session
    ) -> None:
        """What a national WHONET configuration calls a field is local knowledge."""
        row, change = governance.update_field(
            db_session,
            "specimenDate",
            label="Date of specimen",
            aliases=["DATE_PRELEVEMENT", "SPEC_DATE"],
            actor_label=ACTOR,
        )
        assert row.label == "Date of specimen"
        assert row.aliases == ["DATE_PRELEVEMENT", "SPEC_DATE"]
        assert set(change.changed) == {"label", "column names"}

    def test_an_essential_header_cannot_be_made_optional(self, db_session: Session) -> None:
        with pytest.raises(governance.FieldValidationError, match="cannot be made optional"):
            governance.update_field(db_session, "organism", is_required=False, actor_label=ACTOR)

    def test_an_essential_header_cannot_be_retired(self, db_session: Session) -> None:
        with pytest.raises(governance.FieldValidationError, match="cannot be retired"):
            governance.update_field(db_session, "specimenDate", is_active=False, actor_label=ACTOR)

    def test_a_built_in_headers_section_and_type_are_fixed(self, db_session: Session) -> None:
        with pytest.raises(governance.FieldValidationError):
            governance.update_field(db_session, "ward", group=FieldGroup.PATIENT, actor_label=ACTOR)
        with pytest.raises(governance.FieldValidationError):
            governance.update_field(
                db_session, "specimenDate", data_type=FieldType.TEXT, actor_label=ACTOR
            )

    def test_a_built_in_headers_transmission_is_fixed(self, db_session: Session) -> None:
        """Whether a built-in value is sent is compiled into the payload builder.

        A registry that let it be toggled here would print a claim the uploader
        does not honour, next to a privacy guarantee.
        """
        with pytest.raises(governance.FieldValidationError, match="decided in the uploader"):
            governance.update_field(
                db_session,
                "comment",
                transmission=FieldTransmission.SURVEILLANCE,
                actor_label=ACTOR,
            )

    def test_an_optional_built_in_header_can_be_made_compulsory(self, db_session: Session) -> None:
        row, change = governance.update_field(
            db_session, "ward", is_required=True, actor_label=ACTOR
        )
        assert row.is_required
        assert change.changed == ["compulsory to map"]
        assert any("before their next upload" in note for note in change.notes)

    def test_an_optional_built_in_header_can_be_retired(self, db_session: Session) -> None:
        row, change = governance.update_field(
            db_session, "esbl", is_active=False, actor_label=ACTOR
        )
        assert not row.is_active
        assert change.changed == ["retired"]
        assert any("Stored mappings and values are kept" in note for note in change.notes)

    def test_a_retired_header_is_kept_out_of_what_a_facility_maps(
        self, db_session: Session
    ) -> None:
        governance.update_field(db_session, "esbl", is_active=False, actor_label=ACTOR)
        offered = {row.key for row in governance.list_fields(db_session, include_retired=False)}
        stored = {row.key for row in governance.list_fields(db_session, include_retired=True)}
        assert "esbl" not in offered
        assert "esbl" in stored

    def test_a_retired_header_can_be_restored(self, db_session: Session) -> None:
        governance.update_field(db_session, "esbl", is_active=False, actor_label=ACTOR)
        row, change = governance.update_field(db_session, "esbl", is_active=True, actor_label=ACTOR)
        assert row.is_active
        assert change.changed == ["restored"]

    def test_a_custom_header_can_be_marked_for_transmission(self, db_session: Session) -> None:
        created, _ = governance.create_field(
            db_session,
            label="Specimen volume",
            description="",
            group=FieldGroup.SPECIMEN,
            data_type=FieldType.DECIMAL,
            actor_label=ACTOR,
        )
        row, change = governance.update_field(
            db_session,
            created.key,
            transmission=FieldTransmission.SURVEILLANCE,
            actor_label=ACTOR,
        )
        assert row.transmission is FieldTransmission.SURVEILLANCE
        assert change.changed == ["transmission"]
        assert any("Only records uploaded from now on" in note for note in change.notes)

    def test_a_submission_that_changes_nothing_reports_nothing(self, db_session: Session) -> None:
        """So the console can say "no change" rather than claiming a publication."""
        _, change = governance.update_field(
            db_session,
            "ward",
            label="Ward",
            description="Shown on the bench record. Never transmitted.",
            is_required=False,
            actor_label=ACTOR,
        )
        assert change.changed == []

    def test_a_relabelling_that_collides_is_refused(self, db_session: Session) -> None:
        with pytest.raises(governance.FieldValidationError, match="already exists"):
            governance.update_field(db_session, "ward", label="Department", actor_label=ACTOR)

    def test_a_missing_key_is_a_missing_thing(self, db_session: Session) -> None:
        with pytest.raises(governance.FieldNotFoundError):
            governance.update_field(db_session, "nosuch", label="Whatever", actor_label=ACTOR)


# ---------------------------------------------------------------------------
# Removing a header
# ---------------------------------------------------------------------------


class TestRemoving:
    def test_a_built_in_header_cannot_be_removed(self, db_session: Session) -> None:
        with pytest.raises(governance.FieldValidationError, match="retired, not removed"):
            governance.delete_field(db_session, "comment")

    def test_a_custom_header_can_be_removed(self, db_session: Session) -> None:
        row, _ = governance.create_field(
            db_session,
            label="Specimen volume",
            description="",
            group=FieldGroup.SPECIMEN,
            data_type=FieldType.DECIMAL,
            actor_label=ACTOR,
        )
        governance.delete_field(db_session, row.key)
        assert (
            db_session.scalars(
                select(PlatformField).where(PlatformField.key == row.key)
            ).one_or_none()
            is None
        )

    def test_removing_what_is_not_there_says_so(self, db_session: Session) -> None:
        with pytest.raises(governance.FieldNotFoundError):
            governance.delete_field(db_session, "nosuch")


# ---------------------------------------------------------------------------
# Who may change them
# ---------------------------------------------------------------------------


def _principal(role: Role) -> Principal:
    return Principal(
        user_id=uuid.uuid4(),
        email="person@example.test",
        full_name="A Person",
        role=role,
        facility_id=None,
        regional_block_id=None,
    )


class TestWhoMayChangeThem:
    def test_a_superadmin_may(self) -> None:
        assert national_only(_principal(Role.SUPERADMIN)).role is Role.SUPERADMIN

    @pytest.mark.parametrize(
        "role",
        [
            Role.REGIONAL_AMR_ADMINISTRATOR,
            Role.DISTRICT_AMR_ADMINISTRATOR,
            Role.FACILITY_ADMINISTRATOR,
            Role.LABORATORY_STAFF,
            Role.CLINICIAN,
        ],
    )
    def test_nobody_else_may(self, role: Role) -> None:
        """A regional administrator holds ``block:manage``, so a permission
        cannot express this. The dependency is the gate."""
        with pytest.raises(HTTPException) as caught:
            national_only(_principal(role))
        assert caught.value.status_code == 403


# ---------------------------------------------------------------------------
# The route
# ---------------------------------------------------------------------------


class TestTheRoute:
    def test_every_section_and_type_has_a_label(self) -> None:
        """A view that renders a raw enum value is a view somebody has to decode."""
        assert set(fields_router.GROUP_LABELS) == set(FieldGroup)
        assert set(fields_router.TYPE_LABELS) == set(FieldType)

    def test_the_read_is_broader_than_the_write(self) -> None:
        from amrss.main import create_app

        app = create_app()
        schema = app.openapi()["paths"]["/api/v1/platform-fields"]
        assert set(schema) == {"get", "post"}
        assert set(app.openapi()["paths"]["/api/v1/platform-fields/{key}"]) == {
            "patch",
            "delete",
        }
