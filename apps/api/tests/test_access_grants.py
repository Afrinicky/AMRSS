"""The access-control settings, end to end, against a live database.

Three things are under test, and each has a way of going wrong that the layer
above it cannot catch:

1. **The defaults.** What every role may do and how far it reads before anybody
   configures anything. A default that is wrong is wrong for every account at
   once, and nobody notices because nobody set it.

2. **What an administrator may set.** Granting a permission, revoking one,
   widening a view scope, defining a role. Each has a ceiling, and the ceiling
   is the test: an administrator that can reach past its own authority has, in
   effect, that authority already — by way of one disposable account.

3. **That the API, and not the console, is what refuses.** Every refusal below
   is raised by the endpoint function, called directly. A rule only the console
   honours is not a rule; it is a layout.

The fixtures mirror ``test_district_scope``: one region with two districts and
three laboratories, plus a second region, so "outside my district" and "outside
my region" are different failures with different causes.
"""

import os
import uuid
from dataclasses import replace
from typing import ClassVar

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from amrss.api.routers import access as access_router
from amrss.api.routers import admin as admin_router
from amrss.api.routers import users as user_admin
from amrss.api.scope_resolution import resolve as resolve_scope
from amrss.models import AppUser, AuditLog, District, Facility, RegionalBlock, RoleDefinition
from amrss.models.enums import FacilityStatus, GrantEffect, Role, ViewScope
from amrss.security.breakpoint_scope import authority as breakpoint_authority
from amrss.security.passwords import hash_password
from amrss.security.permissions import (
    NATIONAL_ONLY_PERMISSIONS,
    ROLE_PERMISSIONS,
    Permission,
    default_view_scope,
    max_grantable_scope,
    permissions_for,
)
from amrss.security.scope import (
    Principal,
    facility_in_scope,
    principal_from_user,
    visible_facility_ids,
)

DATABASE_URL = os.environ.get("AMRSS_DATABASE_URL")


class Request:
    """``client_context`` reads two headers and the client address."""

    headers: ClassVar[dict[str, str]] = {}
    client = None


def request() -> Request:
    return Request()


class World:
    def __init__(self, db: Session) -> None:
        self.block = RegionalBlock(
            code="AG1", name="Grants Block", governing_body="Test", status="active"
        )
        self.other_block = RegionalBlock(
            code="AG2", name="Other Grants Block", governing_body="Test", status="active"
        )
        db.add_all([self.block, self.other_block])
        db.flush()

        self.near = District(regional_block_id=self.block.id, name="AG Near")
        self.far = District(regional_block_id=self.block.id, name="AG Far")
        self.abroad = District(regional_block_id=self.other_block.id, name="AG Abroad")
        db.add_all([self.near, self.far, self.abroad])
        db.flush()

        self.lab_one = Facility(
            district_id=self.near.id,
            code="AG-1",
            name="AG Lab One",
            status=FacilityStatus.ACTIVE,
        )
        self.lab_two = Facility(
            district_id=self.near.id,
            code="AG-2",
            name="AG Lab Two",
            status=FacilityStatus.ACTIVE,
        )
        self.lab_far = Facility(
            district_id=self.far.id,
            code="AG-3",
            name="AG Far Lab",
            status=FacilityStatus.ACTIVE,
        )
        db.add_all([self.lab_one, self.lab_two, self.lab_far])
        db.flush()

        self.accounts: dict[str, AppUser] = {
            "national": self._user(db, Role.SUPERADMIN),
            "regional": self._user(
                db, Role.REGIONAL_AMR_ADMINISTRATOR, regional_block_id=self.block.id
            ),
            "other_regional": self._user(
                db, Role.REGIONAL_AMR_ADMINISTRATOR, regional_block_id=self.other_block.id
            ),
            "district": self._user(db, Role.DISTRICT_AMR_ADMINISTRATOR, district_id=self.near.id),
            "facility_admin": self._user(
                db, Role.FACILITY_ADMINISTRATOR, facility_id=self.lab_one.id
            ),
            "scientist": self._user(db, Role.LABORATORY_STAFF, facility_id=self.lab_one.id),
            "scientist_two": self._user(db, Role.LABORATORY_STAFF, facility_id=self.lab_two.id),
            "clinician": self._user(db, Role.CLINICIAN, regional_block_id=self.block.id),
        }
        db.flush()
        self.db = db

    @staticmethod
    def _user(db: Session, role: Role, **scope) -> AppUser:
        user = AppUser(
            email=f"ag.{role.value}.{uuid.uuid4().hex[:8]}@test.example",
            full_name=f"AG {role.value}",
            password_hash=hash_password("x" * 12),
            role=role,
            **scope,
        )
        db.add(user)
        return user

    def principal(self, which: str) -> Principal:
        return principal_from_user(self.accounts[which])

    def user(self, which: str) -> AppUser:
        return self.accounts[which]


@pytest.fixture(scope="module")
def connection():
    if not DATABASE_URL:
        pytest.skip("AMRSS_DATABASE_URL is not set; these tests need a live database")
    engine = create_engine(DATABASE_URL)
    try:
        conn = engine.connect()
    except OperationalError as exc:  # pragma: no cover - environment-dependent
        pytest.skip(f"database unreachable: {exc}")
    transaction = conn.begin()
    try:
        yield conn
    finally:
        transaction.rollback()
        conn.close()


@pytest.fixture(scope="module")
def db(connection):
    session = Session(bind=connection, join_transaction_mode="create_savepoint")
    try:
        yield session
    finally:
        session.close()


@pytest.fixture(scope="module")
def world(db: Session) -> World:
    return World(db)


# --------------------------------------------------------------------------
# 1. The defaults
# --------------------------------------------------------------------------


class TestDefaultsAreWhatTheDesignSays:
    def test_every_role_has_an_explicit_permission_set(self) -> None:
        """A role missing from the map receives nothing, which reads as a
        working deny but is an unreviewed omission."""
        assert set(ROLE_PERMISSIONS) == set(Role)

    def test_every_role_has_an_explicit_view_scope(self) -> None:
        """Same argument, for reading. A role not named here falls back to one
        facility — safe, but silently so, and a scientist who cannot see their
        district looks like a bug in the filters rather than a missing line in a
        table."""
        from amrss.security.permissions import DEFAULT_VIEW_SCOPE

        assert set(DEFAULT_VIEW_SCOPE) == set(Role)

    def test_every_permission_is_explained(self) -> None:
        """Nobody should have to read the source to decide whether to grant
        ``breakpoints:publish_national``."""
        assert set(access_router.PERMISSION_LABELS) == set(Permission)

    def test_every_permission_belongs_to_a_group(self) -> None:
        """Two dozen ungrouped checkboxes is not a screen anyone reads."""
        grouped = {p for members in access_router.PERMISSION_GROUPS.values() for p in members}
        assert grouped == set(Permission)

    @pytest.mark.parametrize(
        ("role", "scope"),
        [
            (Role.CLINICIAN, ViewScope.DISTRICT),
            (Role.LABORATORY_STAFF, ViewScope.DISTRICT),
            (Role.FACILITY_ADMINISTRATOR, ViewScope.FACILITY),
            (Role.DISTRICT_AMR_ADMINISTRATOR, ViewScope.DISTRICT),
            (Role.REGIONAL_AMR_ADMINISTRATOR, ViewScope.REGIONAL),
            (Role.SUPERADMIN, ViewScope.NATIONAL),
        ],
    )
    def test_the_default_view_scope_of_each_role(self, role: Role, scope: ViewScope) -> None:
        assert default_view_scope(role) == scope

    def test_the_superadmin_holds_every_permission_without_exception(self) -> None:
        """Including the developer-shaped ones. Written as "every member of
        Permission" in source rather than as a list, so a permission added later
        cannot be one the national authority silently lacks — which this asserts
        rather than trusting."""
        assert permissions_for(Role.SUPERADMIN) == frozenset(Permission)

    def test_a_clinician_holds_nothing_that_writes(self) -> None:
        """ "Can see and filter but cannot contribute or modify", as a set
        difference rather than a list of examples — so a permission added later
        has to be considered rather than quietly landing on the read-only role."""
        writes = set(Permission) - {
            Permission.VIEW_REGIONAL,
            Permission.VIEW_CROSS_FACILITY,
            Permission.VIEW_OWN_FACILITY,
        }
        assert not (permissions_for(Role.CLINICIAN) & writes)

    def test_a_scientist_contributes_and_a_clinician_does_not(self) -> None:
        """The difference between the two read-mostly roles, stated once."""
        scientist = permissions_for(Role.LABORATORY_STAFF)
        clinician = permissions_for(Role.CLINICIAN)

        assert Permission.UPLOAD_SUBMIT in scientist
        assert Permission.QC_ATTEST in scientist
        assert Permission.UPLOAD_SUBMIT not in clinician
        assert Permission.QC_ATTEST not in clinician

    def test_no_data_steward_or_auditor_role_remains(self) -> None:
        assert not hasattr(Role, "DATA_STEWARD")
        assert not hasattr(Role, "AUDITOR")

    def test_the_retired_stewards_powers_are_all_still_held_somewhere(self) -> None:
        """Removing a role must not remove a capability. Every permission the
        data steward held is held by the regional tier, and the four operational
        ones by the district tier too."""
        stewarded = {
            Permission.REVIEW_BATCH,
            Permission.RETRACT_BATCH,
            Permission.MANAGE_DICTIONARY,
            Permission.REVIEW_MAPPING,
            Permission.MANAGE_QC_GATING,
            Permission.VIEW_REGIONAL,
            Permission.VIEW_CROSS_FACILITY,
        }
        assert stewarded <= permissions_for(Role.REGIONAL_AMR_ADMINISTRATOR)

        district = permissions_for(Role.DISTRICT_AMR_ADMINISTRATOR)
        assert {
            Permission.REVIEW_BATCH,
            Permission.RETRACT_BATCH,
            Permission.REVIEW_MAPPING,
            Permission.VIEW_CROSS_FACILITY,
        } <= district


# --------------------------------------------------------------------------
# 2. Reading as far as the scope says, and no further
# --------------------------------------------------------------------------


class TestTheViewScopeDecidesReading:
    def test_a_scientist_reads_their_district_by_default(self, db: Session, world: World) -> None:
        """The change the whole feature exists for. Before, carrying a facility
        was itself the read boundary, so a scientist saw one laboratory's
        figures — which is a number, not a pattern."""
        visible = visible_facility_ids(db, world.principal("scientist"))
        assert visible is not None
        assert set(visible) == {world.lab_one.id, world.lab_two.id}
        assert world.lab_far.id not in visible

    def test_a_scientist_still_writes_only_to_their_own_laboratory(
        self, db: Session, world: World
    ) -> None:
        """The other half, and the half that would be a data breach if it were
        wrong. Reading a district gives no part of contributing to it."""
        scientist = world.principal("scientist")

        assert facility_in_scope(db, scientist, world.lab_one.id)
        assert not facility_in_scope(db, scientist, world.lab_two.id)
        assert not facility_in_scope(db, scientist, world.lab_far.id)

    def test_a_scientist_narrowed_to_their_facility_reads_only_it(
        self, db: Session, world: World
    ) -> None:
        narrowed = replace(world.principal("scientist"), declared_view_scope=ViewScope.FACILITY)
        assert visible_facility_ids(db, narrowed) == [world.lab_one.id]

    def test_a_scientist_widened_to_the_region_reads_the_region(
        self, db: Session, world: World
    ) -> None:
        """``None`` means unrestricted within the resolved block, which the
        caller combines with a block filter — the region, not the country."""
        widened = replace(world.principal("scientist"), declared_view_scope=ViewScope.REGIONAL)
        assert visible_facility_ids(db, widened) is None

        scope = resolve_scope(db, widened)
        assert scope.regional_block_id == world.block.id

    def test_a_scientist_widened_to_the_nation_is_bounded_by_no_block(
        self, db: Session, world: World
    ) -> None:
        """A national view with no national authority: reads every region,
        administers none. Keeping the two apart is what lets this exist."""
        national_view = replace(
            world.principal("scientist"), declared_view_scope=ViewScope.NATIONAL
        )
        assert visible_facility_ids(db, national_view) is None
        assert resolve_scope(db, national_view).regional_block_id is None
        assert not national_view.is_national
        assert not national_view.has(Permission.MANAGE_USERS)

    def test_widening_a_view_never_widens_writing(self, db: Session, world: World) -> None:
        """Checked at every width, because it is the one invariant that makes
        the feature safe to offer at all."""
        for scope in ViewScope:
            widened = replace(world.principal("scientist"), declared_view_scope=scope)
            assert facility_in_scope(db, widened, world.lab_one.id)
            assert not facility_in_scope(db, widened, world.lab_two.id)

    def test_a_widened_scientist_still_cannot_edit_local_breakpoints(
        self, db: Session, world: World
    ) -> None:
        """A second act, through a different code path, to make the same point:
        the breakpoint editor reads the act boundary."""
        widened = replace(world.principal("scientist"), declared_view_scope=ViewScope.NATIONAL)
        authority = breakpoint_authority(db, widened, facility_id=world.lab_two.id)

        assert not authority.may_edit_locally
        assert not authority.may_publish_national

    def test_a_scientist_cannot_ask_for_a_facility_outside_their_district(
        self, db: Session, world: World
    ) -> None:
        """404 rather than 403: confirming a laboratory exists in a district
        beside yours is itself a disclosure."""
        with pytest.raises(HTTPException) as refusal:
            resolve_scope(db, world.principal("scientist"), facility_id=world.lab_far.id)
        assert refusal.value.status_code == 404

    def test_a_scientist_may_ask_for_a_sibling_laboratory_in_their_district(
        self, db: Session, world: World
    ) -> None:
        """What the district view is *for*: comparing against the laboratory
        next door. Suppression stays on, because breadth of access is what makes
        small-cell inference possible."""
        scope = resolve_scope(db, world.principal("scientist"), facility_id=world.lab_two.id)

        assert scope.filters.facility_ids == [world.lab_two.id]
        assert scope.apply_suppression

    def test_a_scientist_reading_their_own_laboratory_sees_it_unsuppressed(
        self, db: Session, world: World
    ) -> None:
        """They hold the identifiable source data anyway; suppression exists to
        stop a cross-facility viewer inferring individuals."""
        scope = resolve_scope(db, world.principal("scientist"), facility_id=world.lab_one.id)
        assert not scope.apply_suppression

    def test_a_clinician_at_the_block_reads_the_block(self, db: Session, world: World) -> None:
        """An account placed at the region is not inside one district, so a
        district-wide default resolves to the region it is in. Refusing instead
        would leave a regional clinician seeing nothing."""
        assert visible_facility_ids(db, world.principal("clinician")) is None

    def test_a_district_administrator_still_reads_only_its_district(
        self, db: Session, world: World
    ) -> None:
        visible = visible_facility_ids(db, world.principal("district"))
        assert visible is not None
        assert set(visible) == {world.lab_one.id, world.lab_two.id}


# --------------------------------------------------------------------------
# 3. What an administrator may set
# --------------------------------------------------------------------------


class TestGrantingAPermission:
    def test_a_regional_administrator_grants_within_the_subjects_tier(
        self, db: Session, world: World
    ) -> None:
        """A named scientist gets mapping review without being made an
        administrator. The role stays what it is; the account carries the
        difference, with the granter named against it."""
        response = user_admin.set_permission_grant(
            request(),
            db,
            world.user("scientist").id,
            user_admin.PermissionGrant(
                permission=Permission.REVIEW_MAPPING.value,
                effect=GrantEffect.GRANT,
                reason="Covers the district's mapping queue",
            ),
            world.principal("national"),
        )

        assert Permission.REVIEW_MAPPING.value in response.permissions
        assert Permission.REVIEW_MAPPING.value in response.granted
        assert Permission.REVIEW_MAPPING.value not in response.role_permissions
        # And the request path agrees, which is the only agreement that counts.
        db.refresh(world.user("scientist"))
        assert world.principal("scientist").has(Permission.REVIEW_MAPPING)

        # Cleared again: no row means "follow the role", a third state.
        user_admin.set_permission_grant(
            request(),
            db,
            world.user("scientist").id,
            user_admin.PermissionGrant(permission=Permission.REVIEW_MAPPING.value),
            world.principal("national"),
        )
        db.refresh(world.user("scientist"))
        assert not world.principal("scientist").has(Permission.REVIEW_MAPPING)

    def test_revoking_takes_a_permission_the_role_grants(self, db: Session, world: World) -> None:
        """How somebody loses upload without being moved out of the role that
        describes their job."""
        response = user_admin.set_permission_grant(
            request(),
            db,
            world.user("scientist_two").id,
            user_admin.PermissionGrant(
                permission=Permission.UPLOAD_SUBMIT.value,
                effect=GrantEffect.REVOKE,
                reason="On secondment",
            ),
            world.principal("national"),
        )

        assert Permission.UPLOAD_SUBMIT.value in response.role_permissions
        assert Permission.UPLOAD_SUBMIT.value not in response.permissions
        db.refresh(world.user("scientist_two"))
        assert not world.principal("scientist_two").has(Permission.UPLOAD_SUBMIT)

    def test_an_administrator_cannot_grant_what_it_does_not_hold(
        self, db: Session, world: World
    ) -> None:
        """ "What you cannot do cannot be seen and or done by you", applied to
        granting. An administrator able to grant a permission it lacks has that
        permission, by way of one disposable account."""
        with pytest.raises(HTTPException) as refusal:
            user_admin.set_permission_grant(
                request(),
                db,
                world.user("scientist").id,
                user_admin.PermissionGrant(
                    permission=Permission.READ_AUDIT.value, effect=GrantEffect.GRANT
                ),
                world.principal("regional"),
            )
        assert refusal.value.status_code == 403

    @pytest.mark.parametrize("permission", sorted(NATIONAL_ONLY_PERMISSIONS))
    def test_a_national_permission_is_not_a_regions_to_grant(
        self, db: Session, world: World, permission: Permission
    ) -> None:
        """Even the ones a regional administrator holds. ``data:purge`` is
        regional authority over its own block; it is not a thing to hand to
        somebody else."""
        with pytest.raises(HTTPException) as refusal:
            user_admin.set_permission_grant(
                request(),
                db,
                world.user("scientist").id,
                user_admin.PermissionGrant(permission=permission.value, effect=GrantEffect.GRANT),
                world.principal("regional"),
            )
        assert refusal.value.status_code == 403

    def test_a_region_cannot_grant_outside_the_subjects_tier(
        self, db: Session, world: World
    ) -> None:
        """A laboratory account granted a regional permission makes its tier a
        lie, and every scope rule in the system reads the tier. Moving the
        account to a role that carries it is the change, and it is reviewable as
        one."""
        with pytest.raises(HTTPException) as refusal:
            user_admin.set_permission_grant(
                request(),
                db,
                world.user("scientist").id,
                user_admin.PermissionGrant(
                    permission=Permission.MANAGE_METHODOLOGY.value, effect=GrantEffect.GRANT
                ),
                world.principal("regional"),
            )
        assert refusal.value.status_code == 403

    def test_a_region_cannot_touch_another_regions_account(self, db: Session, world: World) -> None:
        with pytest.raises(HTTPException) as refusal:
            user_admin.set_permission_grant(
                request(),
                db,
                world.user("scientist").id,
                user_admin.PermissionGrant(
                    permission=Permission.QC_ATTEST.value, effect=GrantEffect.REVOKE
                ),
                world.principal("other_regional"),
            )
        assert refusal.value.status_code == 404

    def test_nobody_grants_themselves_anything(self, db: Session, world: World) -> None:
        with pytest.raises(HTTPException) as refusal:
            user_admin.set_permission_grant(
                request(),
                db,
                world.user("national").id,
                user_admin.PermissionGrant(
                    permission=Permission.QC_ATTEST.value, effect=GrantEffect.GRANT
                ),
                world.principal("national"),
            )
        assert refusal.value.status_code == 409

    def test_a_facility_administrator_cannot_reach_up_to_a_posted_superadmin(
        self, db: Session, world: World
    ) -> None:
        """A national account may sit at a laboratory — many are seconded from
        one. Without the precedence check, the laboratory's own administrator
        could strip it."""
        posted = World._user(db, Role.SUPERADMIN, facility_id=world.lab_one.id)
        db.flush()
        with pytest.raises(HTTPException) as refusal:
            user_admin.set_permission_grant(
                request(),
                db,
                posted.id,
                user_admin.PermissionGrant(
                    permission=Permission.QC_ATTEST.value, effect=GrantEffect.REVOKE
                ),
                world.principal("facility_admin"),
            )
        assert refusal.value.status_code == 403

    def test_an_unknown_permission_string_is_refused_not_ignored(
        self, db: Session, world: World
    ) -> None:
        with pytest.raises(HTTPException) as refusal:
            user_admin.set_permission_grant(
                request(),
                db,
                world.user("scientist").id,
                user_admin.PermissionGrant(
                    permission="surveillance:everything", effect=GrantEffect.GRANT
                ),
                world.principal("national"),
            )
        assert refusal.value.status_code == 422


class TestGrantingAViewScope:
    def test_a_regional_administrator_lifts_one_of_its_people_to_the_region(
        self, db: Session, world: World
    ) -> None:
        response = user_admin.set_view_scope(
            request(),
            db,
            world.user("scientist").id,
            user_admin.ViewScopeChange(
                view_scope=ViewScope.REGIONAL, reason="Covers the region's stewardship"
            ),
            world.principal("regional"),
        )

        assert response.view_scope == ViewScope.REGIONAL.value
        assert response.view_scope_is_explicit
        db.refresh(world.user("scientist"))
        assert visible_facility_ids(db, world.principal("scientist")) is None

    def test_and_can_put_them_back(self, db: Session, world: World) -> None:
        """Back to the district, and then back to "whatever the role says" —
        which is a different state from naming the role's current default, and
        has to stay distinguishable or changing the default stops moving the
        account."""
        user_admin.set_view_scope(
            request(),
            db,
            world.user("scientist").id,
            user_admin.ViewScopeChange(view_scope=ViewScope.FACILITY),
            world.principal("regional"),
        )
        db.refresh(world.user("scientist"))
        assert visible_facility_ids(db, world.principal("scientist")) == [world.lab_one.id]

        cleared = user_admin.set_view_scope(
            request(),
            db,
            world.user("scientist").id,
            user_admin.ViewScopeChange(),
            world.principal("regional"),
        )
        assert not cleared.view_scope_is_explicit
        assert cleared.view_scope == ViewScope.DISTRICT.value

    def test_a_promotion_to_national_authority_carries_the_national_view(
        self, db: Session, world: World
    ) -> None:
        """A regional administrator promoted to superadmin kept the regional
        scope it was given, so it administered the country while reading one
        region — and the Accounts screen, reading the row, said regional. The
        role settles it, in what the account can see and in what the row says.
        """
        subject = world.user("regional")
        subject.view_scope = ViewScope.REGIONAL
        db.flush()

        user_admin.update_user(
            request(),
            db,
            subject.id,
            user_admin.UserUpdate(role=Role.SUPERADMIN),
            world.principal("national"),
        )
        db.refresh(subject)

        assert subject.role is Role.SUPERADMIN
        assert subject.view_scope is ViewScope.NATIONAL
        promoted = principal_from_user(subject)
        assert promoted.view_scope is ViewScope.NATIONAL
        assert promoted.reads_nationally

        # Narrowing it again is not on offer: national authority reads
        # nationally, and a row saying otherwise would be a row nobody acts on.
        back = user_admin.set_view_scope(
            request(),
            db,
            subject.id,
            user_admin.ViewScopeChange(view_scope=ViewScope.REGIONAL),
            world.principal("national"),
        )
        assert back.view_scope == ViewScope.NATIONAL.value

        user_admin.update_user(
            request(),
            db,
            subject.id,
            user_admin.UserUpdate(
                role=Role.REGIONAL_AMR_ADMINISTRATOR, regional_block_id=world.block.id
            ),
            world.principal("national"),
        )
        db.refresh(subject)

    def test_a_demotion_gives_the_national_view_back(self, db: Session, world: World) -> None:
        """The other half of the same rule.

        The national scope a promotion writes is not a grant anybody made, so
        leaving it behind would turn every demotion into a silent national
        reader — bounded on paper, reading the country in fact, with no grant
        for a reviewer to find.
        """
        subject = world.user("regional")
        subject.view_scope = None
        db.flush()

        user_admin.update_user(
            request(),
            db,
            subject.id,
            user_admin.UserUpdate(role=Role.SUPERADMIN),
            world.principal("national"),
        )
        db.refresh(subject)
        assert subject.view_scope is ViewScope.NATIONAL

        user_admin.update_user(
            request(),
            db,
            subject.id,
            user_admin.UserUpdate(
                role=Role.REGIONAL_AMR_ADMINISTRATOR, regional_block_id=world.block.id
            ),
            world.principal("national"),
        )
        db.refresh(subject)

        assert subject.view_scope is None
        assert principal_from_user(subject).view_scope is ViewScope.REGIONAL

    def test_an_edit_that_is_not_a_role_change_leaves_a_granted_scope_alone(
        self, db: Session, world: World
    ) -> None:
        """A national view deliberately given to a bounded account is a
        decision, recorded with a reason. Editing that account's name must not
        quietly undo it."""
        subject = world.user("regional")
        subject.view_scope = ViewScope.NATIONAL
        db.flush()

        user_admin.update_user(
            request(),
            db,
            subject.id,
            user_admin.UserUpdate(full_name="Renamed Administrator"),
            world.principal("national"),
        )
        db.refresh(subject)

        assert subject.view_scope is ViewScope.NATIONAL
        subject.view_scope = None
        db.flush()

    def test_a_superadmin_whose_row_says_otherwise_still_reads_nationally(
        self, db: Session, world: World
    ) -> None:
        """Rows written before the rule existed are put right by reading the
        role rather than by a migration, so an account in that state is correct
        from the next request rather than from the next deployment."""
        subject = world.user("national")
        subject.view_scope = ViewScope.FACILITY
        db.flush()
        assert principal_from_user(subject).view_scope is ViewScope.NATIONAL
        subject.view_scope = ViewScope.NATIONAL
        db.flush()

    def test_a_region_cannot_grant_a_national_view(self, db: Session, world: World) -> None:
        """The rule that stops a region appointing itself a second pair of eyes
        over the country."""
        with pytest.raises(HTTPException) as refusal:
            user_admin.set_view_scope(
                request(),
                db,
                world.user("scientist").id,
                user_admin.ViewScopeChange(view_scope=ViewScope.NATIONAL),
                world.principal("regional"),
            )
        assert refusal.value.status_code == 403

    def test_a_district_administrator_moves_its_own_between_facility_and_district(
        self, db: Session, world: World
    ) -> None:
        for scope in (ViewScope.FACILITY, ViewScope.DISTRICT):
            response = user_admin.set_view_scope(
                request(),
                db,
                world.user("scientist").id,
                user_admin.ViewScopeChange(view_scope=scope),
                world.principal("district"),
            )
            assert response.view_scope == scope.value

    def test_a_district_administrator_cannot_grant_a_regional_view(
        self, db: Session, world: World
    ) -> None:
        with pytest.raises(HTTPException) as refusal:
            user_admin.set_view_scope(
                request(),
                db,
                world.user("scientist").id,
                user_admin.ViewScopeChange(view_scope=ViewScope.REGIONAL),
                world.principal("district"),
            )
        assert refusal.value.status_code == 403

    def test_only_the_national_authority_grants_a_national_view(
        self, db: Session, world: World
    ) -> None:
        response = user_admin.set_view_scope(
            request(),
            db,
            world.user("clinician").id,
            user_admin.ViewScopeChange(view_scope=ViewScope.NATIONAL, reason="Programme review"),
            world.principal("national"),
        )
        assert response.view_scope == ViewScope.NATIONAL.value
        db.refresh(world.user("clinician"))
        clinician = world.principal("clinician")
        # Reads everything, administers nothing — still cannot write anywhere.
        assert resolve_scope(db, clinician).regional_block_id is None
        assert not clinician.has(Permission.UPLOAD_SUBMIT)
        assert not clinician.has(Permission.MANAGE_USERS)

        user_admin.set_view_scope(
            request(),
            db,
            world.user("clinician").id,
            user_admin.ViewScopeChange(),
            world.principal("national"),
        )

    @pytest.mark.parametrize(
        ("role", "ceiling"),
        [
            (Role.SUPERADMIN, ViewScope.NATIONAL),
            (Role.REGIONAL_AMR_ADMINISTRATOR, ViewScope.REGIONAL),
            (Role.DISTRICT_AMR_ADMINISTRATOR, ViewScope.DISTRICT),
            (Role.FACILITY_ADMINISTRATOR, ViewScope.FACILITY),
        ],
    )
    def test_the_ceiling_of_each_administrator(self, role: Role, ceiling: ViewScope) -> None:
        assert max_grantable_scope(role) == ceiling

    def test_nobody_widens_their_own_reading(self, db: Session, world: World) -> None:
        with pytest.raises(HTTPException) as refusal:
            user_admin.set_view_scope(
                request(),
                db,
                world.user("regional").id,
                user_admin.ViewScopeChange(view_scope=ViewScope.REGIONAL),
                world.principal("regional"),
            )
        assert refusal.value.status_code == 409


# --------------------------------------------------------------------------
# 4. Roles as data
# --------------------------------------------------------------------------


class TestCustomRoles:
    def test_the_national_authority_defines_a_role_and_it_takes_effect(
        self, db: Session, world: World
    ) -> None:
        """The role is a permission set on a tier, and an account given it is
        governed by that set rather than by the tier's own."""
        created = access_router.create_role(
            request(),
            db,
            access_router.RoleWrite(
                name="Senior scientist",
                description="Contributes, and reviews what the district submits.",
                base_role=Role.LABORATORY_STAFF,
                permissions=[
                    Permission.UPLOAD_SUBMIT.value,
                    Permission.QC_ATTEST.value,
                    Permission.VIEW_OWN_FACILITY.value,
                    Permission.VIEW_CROSS_FACILITY.value,
                ],
                default_view_scope=ViewScope.DISTRICT,
            ),
            world.principal("national"),
        )

        assert created.key == "senior_scientist"
        assert not created.is_builtin
        assert created.editable

        user_admin.update_user(
            request(),
            db,
            world.user("scientist_two").id,
            user_admin.UserUpdate(role_definition_id=created.id),
            world.principal("national"),
        )
        db.refresh(world.user("scientist_two"))
        held = world.principal("scientist_two").permissions

        assert Permission.VIEW_CROSS_FACILITY in held
        # The role's set replaces the tier's, so a permission left out is not
        # held even though the tier carries it. That is the point of defining
        # one: a narrower role, not only a wider one.
        assert Permission.VIEW_REGIONAL not in held

        # Put the account back, so later tests see the tier's own set.
        user_admin.update_user(
            request(),
            db,
            world.user("scientist_two").id,
            user_admin.UserUpdate(role_definition_id=None),
            world.principal("national"),
        )
        db.refresh(world.user("scientist_two"))

    def test_a_custom_role_cannot_carry_more_than_its_tier(self, db: Session, world: World) -> None:
        """Otherwise "custom role" is a way to mint national authority: define
        one on the laboratory tier, give it ``data:purge``, assign it."""
        with pytest.raises(HTTPException) as refusal:
            access_router.create_role(
                request(),
                db,
                access_router.RoleWrite(
                    name="Laboratory overlord",
                    base_role=Role.LABORATORY_STAFF,
                    permissions=[Permission.PURGE_DATA.value],
                ),
                world.principal("national"),
            )
        assert refusal.value.status_code == 422

    def test_a_region_cannot_define_a_role(self, db: Session, world: World) -> None:
        """A role is a statement about how the programme is organised. Two
        regions using one job title for different authority makes every later
        question about who may do what unanswerable."""
        with pytest.raises(HTTPException) as refusal:
            access_router.create_role(
                request(),
                db,
                access_router.RoleWrite(
                    name="Regional invention",
                    base_role=Role.CLINICIAN,
                    permissions=[Permission.VIEW_REGIONAL.value],
                ),
                world.principal("regional"),
            )
        assert refusal.value.status_code == 403


class TestChangingABuiltInTier:
    """A tier's permissions, changed from a screen rather than by a release.

    The source table still applies to every tier nobody has touched, which is
    what these first assertions are about: the mechanism has to be invisible
    until somebody uses it.
    """

    @staticmethod
    def _tier(db: Session, role: Role) -> RoleDefinition:
        definition = db.scalar(select(RoleDefinition).where(RoleDefinition.key == role.value))
        assert definition is not None and definition.is_builtin
        return definition

    def test_a_tier_nobody_has_touched_reads_as_the_release_shipped_it(
        self, db: Session, world: World
    ) -> None:
        tier = self._tier(db, Role.CLINICIAN)
        info = access_router._role_info(db, world.principal("national"), tier)
        assert not info.is_overridden
        assert info.permissions == info.builtin_permissions
        assert info.editable

    def test_changing_a_tier_changes_what_its_accounts_may_do(
        self, db: Session, world: World
    ) -> None:
        """The whole point. An override stored, displayed and audited but never
        applied to anybody would be worse than no feature at all."""
        tier = self._tier(db, Role.CLINICIAN)
        shipped = sorted(p.value for p in permissions_for(Role.CLINICIAN))
        assert Permission.VIEW_OWN_FACILITY.value not in shipped

        access_router.edit_role(
            request(),
            db,
            tier.id,
            access_router.RoleEdit(permissions=[*shipped, Permission.VIEW_OWN_FACILITY.value]),
            world.principal("national"),
        )

        db.expire_all()
        assert Permission.VIEW_OWN_FACILITY in world.principal("clinician").permissions

        # And putting it back takes it away again, from the same account.
        access_router.edit_role(
            request(),
            db,
            tier.id,
            access_router.RoleEdit(restore_builtin=True),
            world.principal("national"),
        )
        db.expire_all()
        assert Permission.VIEW_OWN_FACILITY not in world.principal("clinician").permissions
        assert self._tier(db, Role.CLINICIAN).permission_override is None

    def test_taking_a_permission_away_takes_it_away(self, db: Session, world: World) -> None:
        """Removal is the half that is easy to get wrong: a set stored as the
        permissions to add would leave the tier's own set still underneath."""
        tier = self._tier(db, Role.CLINICIAN)
        shipped = sorted(p.value for p in permissions_for(Role.CLINICIAN))
        kept = [value for value in shipped if value != Permission.VIEW_CROSS_FACILITY.value]

        access_router.edit_role(
            request(),
            db,
            tier.id,
            access_router.RoleEdit(permissions=kept),
            world.principal("national"),
        )
        db.expire_all()
        assert Permission.VIEW_CROSS_FACILITY not in world.principal("clinician").permissions

        access_router.edit_role(
            request(),
            db,
            tier.id,
            access_router.RoleEdit(restore_builtin=True),
            world.principal("national"),
        )
        db.expire_all()

    def test_saving_the_shipped_set_stores_no_override(self, db: Session, world: World) -> None:
        """Opening a tier, looking at it and saving must not thereafter mark it
        as deliberately changed — the mark is how a reader tells the two
        apart."""
        tier = self._tier(db, Role.CLINICIAN)
        shipped = sorted(p.value for p in permissions_for(Role.CLINICIAN))
        info = access_router.edit_role(
            request(),
            db,
            tier.id,
            access_router.RoleEdit(permissions=shipped),
            world.principal("national"),
        )
        assert not info.is_overridden
        assert self._tier(db, Role.CLINICIAN).permission_override is None

    def test_the_superadmin_tier_is_refused(self, db: Session, world: World) -> None:
        """The floor under every other change here. If the tier that
        administers accounts could have that taken away from a screen, one save
        would leave nobody able to undo it."""
        tier = self._tier(db, Role.SUPERADMIN)
        with pytest.raises(HTTPException) as refusal:
            access_router.edit_role(
                request(),
                db,
                tier.id,
                access_router.RoleEdit(permissions=[]),
                world.principal("national"),
            )
        assert refusal.value.status_code == 409
        assert not access_router._role_info(db, world.principal("national"), tier).editable

    def test_a_national_only_permission_cannot_be_written_into_a_tier(
        self, db: Session, world: World
    ) -> None:
        """Granting ``data:purge`` to a named account is reviewable; making
        every clinician hold it is not. The national-only list is about who may
        hold these at all, so it binds the tier as well as the grant."""
        tier = self._tier(db, Role.CLINICIAN)
        for permission in (Permission.PURGE_DATA, Permission.READ_AUDIT):
            with pytest.raises(HTTPException) as refusal:
                access_router.edit_role(
                    request(),
                    db,
                    tier.id,
                    access_router.RoleEdit(permissions=[permission.value]),
                    world.principal("national"),
                )
            assert refusal.value.status_code == 422
        assert self._tier(db, Role.CLINICIAN).permission_override is None

    def test_a_tier_takes_permissions_or_a_restore_and_nothing_else(
        self, db: Session, world: World
    ) -> None:
        """Rank and geography are what a tier *is*; renaming one from a screen
        would leave half the system talking about something that no longer
        exists by that name."""
        tier = self._tier(db, Role.CLINICIAN)
        with pytest.raises(HTTPException) as refusal:
            access_router.edit_role(
                request(),
                db,
                tier.id,
                access_router.RoleEdit(name="Clinicians, renamed"),
                world.principal("national"),
            )
        assert refusal.value.status_code == 422

    def test_a_region_cannot_change_a_tier(self, db: Session, world: World) -> None:
        tier = self._tier(db, Role.CLINICIAN)
        with pytest.raises(HTTPException) as refusal:
            access_router.edit_role(
                request(),
                db,
                tier.id,
                access_router.RoleEdit(restore_builtin=True),
                world.principal("regional"),
            )
        assert refusal.value.status_code == 403

    def test_the_change_is_recorded(self, db: Session, world: World) -> None:
        """A tier is what everybody's authority is built out of. A change to one
        that left no trace would be the least reviewable act in the system."""
        tier = self._tier(db, Role.CLINICIAN)
        shipped = sorted(p.value for p in permissions_for(Role.CLINICIAN))
        access_router.edit_role(
            request(),
            db,
            tier.id,
            access_router.RoleEdit(permissions=[*shipped, Permission.VIEW_OWN_FACILITY.value]),
            world.principal("national"),
        )
        entry = db.scalars(
            select(AuditLog)
            .where(AuditLog.entity_id == str(tier.id))
            .order_by(AuditLog.occurred_at.desc())
        ).first()
        assert entry is not None
        assert entry.after_state is not None and entry.after_state["is_overridden"] is True

        access_router.edit_role(
            request(),
            db,
            tier.id,
            access_router.RoleEdit(restore_builtin=True),
            world.principal("national"),
        )

    def test_a_built_in_role_cannot_be_deleted(self, db: Session, world: World) -> None:
        builtin = db.scalar(
            select(RoleDefinition).where(RoleDefinition.key == Role.SUPERADMIN.value)
        )
        assert builtin is not None
        with pytest.raises(HTTPException) as refusal:
            access_router.delete_role(
                request(),
                db,
                builtin.id,
                access_router.RoleDeletion(confirm=builtin.name),
                world.principal("national"),
            )
        assert refusal.value.status_code == 409

    def test_a_custom_role_defined_on_one_tier_is_not_given_to_another(
        self, db: Session, world: World
    ) -> None:
        """Every scope rule reads the tier, so a laboratory-tier definition on a
        regional account would be bounded by a facility it does not have."""
        definition = db.scalar(
            select(RoleDefinition).where(RoleDefinition.key == "senior_scientist")
        )
        assert definition is not None
        with pytest.raises(HTTPException) as refusal:
            user_admin.update_user(
                request(),
                db,
                world.user("clinician").id,
                user_admin.UserUpdate(role_definition_id=definition.id),
                world.principal("national"),
            )
        assert refusal.value.status_code == 422

    def test_a_custom_role_is_dropped_when_the_tier_changes(
        self, db: Session, world: World
    ) -> None:
        definition = db.scalar(
            select(RoleDefinition).where(RoleDefinition.key == "senior_scientist")
        )
        assert definition is not None
        user_admin.update_user(
            request(),
            db,
            world.user("scientist_two").id,
            user_admin.UserUpdate(role_definition_id=definition.id),
            world.principal("national"),
        )
        user_admin.change_role(
            request(),
            db,
            world.user("scientist_two").id,
            user_admin.RoleChange(role=Role.FACILITY_ADMINISTRATOR, facility_id=world.lab_two.id),
            world.principal("national"),
        )
        db.refresh(world.user("scientist_two"))
        assert world.user("scientist_two").role_definition_id is None

        # Back to a scientist, for anything that runs after this.
        user_admin.change_role(
            request(),
            db,
            world.user("scientist_two").id,
            user_admin.RoleChange(role=Role.LABORATORY_STAFF, facility_id=world.lab_two.id),
            world.principal("national"),
        )
        db.refresh(world.user("scientist_two"))


# --------------------------------------------------------------------------
# 5. What cannot be done cannot be offered — and the API refuses it anyway
# --------------------------------------------------------------------------


class TestTheCatalogueMatchesWhatTheApiWillAccept:
    def test_a_region_is_offered_only_what_it_may_grant(self, db: Session, world: World) -> None:
        """ "What you cannot do cannot be seen and or done by you". The screen is
        built from this, so anything marked grantable here must be accepted by
        the grant endpoint, and anything not must be refused by it."""
        catalogue = access_router.catalogue(db, world.principal("regional"))
        offered = {p.value for p in catalogue.permissions if p.grantable}
        held = {p.value for p in world.principal("regional").permissions}
        national = {p.value for p in NATIONAL_ONLY_PERMISSIONS}

        assert offered == held - national

    def test_a_region_is_offered_no_national_view_scope(self, db: Session, world: World) -> None:
        catalogue = access_router.catalogue(db, world.principal("regional"))
        offered = {s.value for s in catalogue.scopes if s.grantable}
        assert offered == {"facility", "district", "regional"}

    def test_the_national_authority_is_offered_everything(self, db: Session, world: World) -> None:
        catalogue = access_router.catalogue(db, world.principal("national"))
        assert {p.value for p in catalogue.permissions if p.grantable} == {
            p.value for p in Permission
        }
        assert catalogue.may_define_roles

    def test_a_region_may_not_define_roles_and_is_told_so(self, db: Session, world: World) -> None:
        catalogue = access_router.catalogue(db, world.principal("regional"))
        assert not catalogue.may_define_roles
        assert all(not role.editable for role in catalogue.roles)

    def test_a_read_only_role_cannot_open_the_catalogue_at_all(
        self, db: Session, world: World
    ) -> None:
        with pytest.raises(HTTPException) as refusal:
            access_router.catalogue(db, world.principal("clinician"))
        assert refusal.value.status_code == 403

    def test_the_user_list_offers_a_region_only_the_roles_it_may_grant(
        self, db: Session, world: World
    ) -> None:
        options = user_admin.scope_options(db, world.principal("regional"))
        offered = {role.value for role in options.roles}
        assert Role.SUPERADMIN.value not in offered
        assert Role.REGIONAL_AMR_ADMINISTRATOR.value in offered
        assert options.custom_roles == []

    def test_a_district_administrator_is_offered_its_own_district_only(
        self, db: Session, world: World
    ) -> None:
        options = user_admin.scope_options(db, world.principal("district"))
        assert [d.id for d in options.districts] == [world.near.id]
        assert {f.id for f in options.facilities} == {world.lab_one.id, world.lab_two.id}


# --------------------------------------------------------------------------
# 6. Creating regions and districts
# --------------------------------------------------------------------------


class TestWhoBringsGeographyIntoExistence:
    def test_creating_a_region_is_national(self) -> None:
        """A role able to create a block could give itself a second region to
        administer — with itself already installed as its administrator."""
        holders = {role for role in Role if Permission.CREATE_BLOCK in permissions_for(role)}
        assert holders == {Role.SUPERADMIN}

    def test_a_region_cannot_create_a_district_outside_itself(
        self, db: Session, world: World
    ) -> None:
        with pytest.raises(HTTPException) as refusal:
            admin_router.create_district(
                request(),
                db,
                world.principal("regional"),
                world.other_block.id,
                "Smuggled District",
            )
        assert refusal.value.status_code == 404

    def test_a_district_administrator_cannot_create_a_district(self) -> None:
        """Creating a district decides how the *block* is divided, so it stays
        with the region. The permission the endpoint requires is one a district
        administrator does not hold, which is what makes hiding the control in
        the console a courtesy rather than the rule."""
        assert Permission.MANAGE_BLOCK not in permissions_for(Role.DISTRICT_AMR_ADMINISTRATOR)

    def test_a_region_creates_a_district_inside_itself(self, db: Session, world: World) -> None:
        created = admin_router.create_district(
            request(), db, world.principal("regional"), world.block.id, "A New District"
        )
        assert created.regional_block_id == world.block.id
