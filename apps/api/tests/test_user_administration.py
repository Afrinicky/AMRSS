"""The rules that stop account administration becoming privilege escalation.

Every test here describes a way an account could gain authority nobody granted
it, or a way the platform could end up with nobody able to administer it. These
are pure checks over the rule functions; the database round trip is covered by
the integration pass.
"""

import uuid

import pytest
from fastapi import HTTPException

from amrss.api.routers import users as user_admin
from amrss.models import AppUser
from amrss.models.enums import Role, ViewScope
from amrss.security.permissions import Permission, permissions_for
from amrss.security.scope import Principal, resolve_block_id, visible_facility_ids

FACILITY_A = uuid.UUID("00000000-0000-0000-0000-0000000000c1")
FACILITY_B = uuid.UUID("00000000-0000-0000-0000-0000000000c2")
DISTRICT = uuid.UUID("00000000-0000-0000-0000-0000000000d1")
OTHER_DISTRICT = uuid.UUID("00000000-0000-0000-0000-0000000000d2")
SAME_BLOCK_DISTRICT = uuid.UUID("00000000-0000-0000-0000-0000000000d3")
BLOCK = uuid.UUID("00000000-0000-0000-0000-0000000000f0")
OTHER_BLOCK = uuid.UUID("00000000-0000-0000-0000-0000000000f1")

#: One geography, used throughout, so that "another facility", "another
#: district" and "another region" are the same pair of fixtures everywhere.
#: FACILITY_A sits in DISTRICT, which sits in BLOCK; FACILITY_B sits in
#: OTHER_DISTRICT, which sits in OTHER_BLOCK. SAME_BLOCK_DISTRICT holds no
#: facility and exists to separate "outside my district" from "outside my
#: region" — the two cases a district administrator must be refused for
#: different reasons.
FACILITY_BLOCKS = {FACILITY_A: BLOCK, FACILITY_B: OTHER_BLOCK}
FACILITY_DISTRICTS = {FACILITY_A: DISTRICT, FACILITY_B: OTHER_DISTRICT}
DISTRICT_BLOCKS = {
    DISTRICT: BLOCK,
    SAME_BLOCK_DISTRICT: BLOCK,
    OTHER_DISTRICT: OTHER_BLOCK,
}


class FakeDb:
    """Just enough Session to answer "which block is this facility in?".

    The scope rules now depend on that lookup, and these are pure tests of the
    rules rather than of SQLAlchemy. Every query the rule functions issue here
    is that one question, so one answer suffices; anything else returning None
    would be a rule reaching for data this stub does not model, which is worth
    failing loudly on rather than passing quietly.
    """

    def __init__(self, facility_blocks=None, remaining: int = 1) -> None:
        self.facility_blocks = FACILITY_BLOCKS if facility_blocks is None else facility_blocks
        self.remaining = remaining

    def scalar(self, statement):
        # _assert_not_last_user_admin counts accounts; every other query here
        # walks one step up the geography, with the id of the row below bound
        # as a parameter. Which step is decided by the column being selected,
        # not by the parameter — a facility id and a district id are both just
        # a UUID, and reading "which block?" as "which district?" is exactly
        # the confusion these tests exist to catch.
        # Only the selected columns, never the FROM or the join condition: the
        # query that reads a facility's block joins *through* district_id, so
        # matching on the whole statement would read it as a district lookup.
        text = str(statement).split(" \nFROM ")[0]
        if "count(" in text:
            return self.remaining
        if "facility.district_id" in text:
            table = FACILITY_DISTRICTS
        elif "district.regional_block_id" in text:
            # Either from a district directly or from a facility through the
            # join. The two key spaces are disjoint, so one merged table
            # answers both without inspecting the FROM clause.
            table = {**DISTRICT_BLOCKS, **self.facility_blocks}
        else:
            return None
        for value in statement.compile().params.values():
            if value in table:
                return table[value]
        return None

    def scalars(self, statement):
        """Two questions reach here.

        ``visible_facility_ids`` asks for a district's facilities.
        ``_assert_not_last_user_admin`` asks for the accounts that could still
        administer users; ``remaining`` on this stub stands for how many there
        are, so the rule can be tested at zero without building a database.
        """
        text = str(statement).split(" \nFROM ")[0]
        if "app_user.email" in text:
            return _Scalars([account(Role.SUPERADMIN) for _ in range(self.remaining)])
        wanted = [
            value for value in statement.compile().params.values() if value in DISTRICT_BLOCKS
        ]
        found = [
            facility for facility, district in FACILITY_DISTRICTS.items() if district in wanted
        ]
        return _Scalars(found)

    def get(self, _model, identifier=None):
        return object()


class _Scalars:
    def __init__(self, rows) -> None:
        self.rows = rows

    def all(self):
        return self.rows


def principal(
    role: Role,
    *,
    facility_id=None,
    block_id=None,
    district_id=None,
    user_id=None,
    view_scope: ViewScope | None = None,
    granted=frozenset(),
    revoked=frozenset(),
) -> Principal:
    """A principal as ``principal_from_user`` would build one.

    ``view_scope`` is the override set on the account; left out, the principal
    reads as far as its role's own default says, which is what a test that does
    not care about reading wants.
    """
    return Principal(
        user_id=user_id or uuid.uuid4(),
        email="admin@example.test",
        full_name="Test Administrator",
        role=role,
        facility_id=facility_id,
        regional_block_id=block_id,
        district_id=district_id,
        granted=frozenset(granted),
        revoked=frozenset(revoked),
        declared_view_scope=view_scope,
    )


def account(
    role: Role, *, facility_id=None, block_id=None, district_id=None, user_id=None
) -> AppUser:
    user = AppUser(
        email="user@example.test",
        full_name="Test User",
        password_hash="x",
        role=role,
        facility_id=facility_id,
        regional_block_id=block_id,
        district_id=district_id,
        is_active=True,
    )
    user.id = user_id or uuid.uuid4()
    return user


#: The single overall authority, which holds MANAGE_USERS platform-wide. It
#: absorbed the former system administrator, so these tests exercise it in that
#: role.
REGIONAL_ADMIN = Role.REGIONAL_AMR_ADMINISTRATOR
DISTRICT_ADMIN = Role.DISTRICT_AMR_ADMINISTRATOR
FACILITY_ADMIN = Role.FACILITY_ADMINISTRATOR
SUPERADMIN = Role.SUPERADMIN


class TestWhoMayAdministerAccounts:
    def test_only_the_administrator_roles_can_reach_this_router(self):
        """Widening this is how account creation quietly leaks into a role that
        should not hand out logins. Four roles manage accounts and no others:
        the national authority, the regional one, the district one, and a
        facility administrator. What separates them is reach, not this
        permission — see ``TestAuthorityIsBoundedByRegion`` and
        ``TestAuthorityIsBoundedByDistrict``."""
        able = {
            role
            for role in Role
            if any(p in permissions_for(role) for p in user_admin.USER_ADMIN_PERMISSIONS)
        }
        assert able == {SUPERADMIN, REGIONAL_ADMIN, DISTRICT_ADMIN, FACILITY_ADMIN}

    def test_the_regional_administrator_may_manage_accounts(self):
        """The merged authority manages every account; the guard lets it in."""
        assert user_admin.manages_users(principal(REGIONAL_ADMIN)) is not None

    def test_a_clinician_cannot_manage_accounts(self):
        """A read-only role holds no account authority. The retired data
        steward was the other case this covered; its powers went to the
        administrator tiers, which hold account authority already."""
        with pytest.raises(HTTPException) as caught:
            user_admin.manages_users(principal(Role.CLINICIAN))
        assert caught.value.status_code == 403

    def test_the_overall_authority_holds_surveillance_and_account_management(self):
        """The whole point of the merge: one role holds both regional oversight
        and platform administration, rather than the two being split across
        accounts."""
        held = permissions_for(REGIONAL_ADMIN)
        assert Permission.VIEW_REGIONAL in held
        assert Permission.MANAGE_USERS in held
        assert Permission.SYSTEM_ADMIN in held
        assert Permission.PURGE_DATA in held


class TestFacilityAdministratorsAreContained:
    """Rule 1. The smallest administrative role must not be able to mint a
    larger one, nor reach across facilities."""

    def test_they_reach_their_own_facility(self):
        admin = principal(FACILITY_ADMIN, facility_id=FACILITY_A)
        staff = account(Role.LABORATORY_STAFF, facility_id=FACILITY_A)
        assert user_admin._may_manage(FakeDb(), admin, staff)

    def test_they_do_not_reach_another_facility(self):
        admin = principal(FACILITY_ADMIN, facility_id=FACILITY_A)
        other = account(Role.LABORATORY_STAFF, facility_id=FACILITY_B)
        assert not user_admin._may_manage(FakeDb(), admin, other)
        with pytest.raises(HTTPException) as caught:
            user_admin._assert_may_manage(FakeDb(), admin, other)
        # 404, not 403: confirming the account exists is itself a disclosure.
        assert caught.value.status_code == 404

    def test_they_do_not_reach_an_unscoped_account(self):
        """A regional account has no facility, so a facility administrator must
        never match one by both sides being None."""
        admin = principal(FACILITY_ADMIN, facility_id=FACILITY_A)
        assert not user_admin._may_manage(FakeDb(), admin, account(REGIONAL_ADMIN))
        assert not user_admin._may_manage(FakeDb(), admin, account(Role.CLINICIAN))

    @pytest.mark.parametrize("role", [Role.LABORATORY_STAFF, Role.FACILITY_ADMINISTRATOR])
    def test_they_may_grant_facility_roles(self, role):
        user_admin._assert_may_grant(principal(FACILITY_ADMIN, facility_id=FACILITY_A), role)

    @pytest.mark.parametrize(
        "role",
        [
            Role.REGIONAL_AMR_ADMINISTRATOR,
            Role.DISTRICT_AMR_ADMINISTRATOR,
            Role.CLINICIAN,
        ],
    )
    def test_they_may_not_grant_anything_wider(self, role):
        with pytest.raises(HTTPException) as caught:
            user_admin._assert_may_grant(principal(FACILITY_ADMIN, facility_id=FACILITY_A), role)
        assert caught.value.status_code == 403

    def test_the_national_authority_may_grant_every_role(self):
        for role in Role:
            user_admin._assert_may_grant(principal(SUPERADMIN), role)

    def test_a_regional_administrator_may_grant_every_role_below_national(self):
        for role in Role:
            if role is SUPERADMIN:
                continue
            user_admin._assert_may_grant(principal(REGIONAL_ADMIN, block_id=BLOCK), role)

    def test_a_regional_administrator_cannot_appoint_a_superadmin(self):
        """Rule 1b, and the reason it exists. Without precedence, the way to
        national authority is to grant it to a colleague — or, with rule 2
        sidestepped by a second regional administrator, to each other."""
        with pytest.raises(HTTPException) as caught:
            user_admin._assert_may_grant(principal(REGIONAL_ADMIN, block_id=BLOCK), SUPERADMIN)
        assert caught.value.status_code == 403
        assert "above its own" in caught.value.detail


class TestNobodyEditsThemselves:
    """Rule 2. A privilege change with nobody else in the loop is a privilege
    change nobody reviewed."""

    def test_changing_your_own_role_is_refused(self):
        me = uuid.uuid4()
        with pytest.raises(HTTPException) as caught:
            user_admin._assert_not_self(
                principal(REGIONAL_ADMIN, user_id=me),
                account(REGIONAL_ADMIN, user_id=me),
                "demote",
            )
        assert caught.value.status_code == 409

    def test_changing_someone_else_is_allowed(self):
        user_admin._assert_not_self(principal(REGIONAL_ADMIN), account(Role.CLINICIAN), "demote")


class TestAuthorityIsBoundedByRegion:
    """The rule the permission map cannot express: a regional administrator holds
    MANAGE_USERS, and it still stops at its own block."""

    def test_a_regional_administrator_reaches_its_own_blocks_accounts(self):
        admin = principal(REGIONAL_ADMIN, block_id=BLOCK)
        assert user_admin._may_manage(FakeDb(), admin, account(Role.CLINICIAN, block_id=BLOCK))

    def test_it_reaches_a_facility_account_inside_its_block(self):
        """A facility-scoped account carries no block of its own — it inherits
        one through its facility. Reading only ``regional_block_id`` would put
        every laboratory outside every regional administrator's reach."""
        admin = principal(REGIONAL_ADMIN, block_id=BLOCK)
        staff = account(Role.LABORATORY_STAFF, facility_id=FACILITY_A)
        assert user_admin._may_manage(FakeDb(), admin, staff)

    def test_it_does_not_reach_another_region(self):
        admin = principal(REGIONAL_ADMIN, block_id=BLOCK)
        elsewhere = account(REGIONAL_ADMIN, block_id=OTHER_BLOCK)
        assert not user_admin._may_manage(FakeDb(), admin, elsewhere)

    def test_it_does_not_reach_a_facility_in_another_region(self):
        admin = principal(REGIONAL_ADMIN, block_id=BLOCK)
        elsewhere = account(Role.LABORATORY_STAFF, facility_id=FACILITY_B)
        assert not user_admin._may_manage(FakeDb(), admin, elsewhere)

    def test_the_national_authority_reaches_everything(self):
        national = principal(SUPERADMIN)
        for subject in (
            account(REGIONAL_ADMIN, block_id=OTHER_BLOCK),
            account(Role.LABORATORY_STAFF, facility_id=FACILITY_B),
            account(SUPERADMIN),
        ):
            assert user_admin._may_manage(FakeDb(), national, subject)

    def test_a_national_account_posted_to_a_facility_is_still_national(self):
        """A superadmin seconded from a laboratory keeps national reach. The
        facility is recorded as their home, never as their boundary."""
        seconded = principal(SUPERADMIN, facility_id=FACILITY_A)
        assert seconded.is_national
        assert seconded.home_facility_id is None
        assert user_admin._may_manage(
            FakeDb(), seconded, account(Role.LABORATORY_STAFF, facility_id=FACILITY_B)
        )


class TestAuthorityIsBoundedByDistrict:
    """The rung below the region. A district administrator holds MANAGE_USERS
    just as a regional one does — the permission map cannot tell them apart —
    so every one of these tests is a test of scope, not of permissions."""

    def test_it_reaches_an_account_at_its_own_district(self):
        admin = principal(DISTRICT_ADMIN, district_id=DISTRICT)
        successor = account(DISTRICT_ADMIN, district_id=DISTRICT)
        assert user_admin._may_manage(FakeDb(), admin, successor)

    def test_it_reaches_a_facility_account_inside_its_district(self):
        admin = principal(DISTRICT_ADMIN, district_id=DISTRICT)
        staff = account(Role.LABORATORY_STAFF, facility_id=FACILITY_A)
        assert user_admin._may_manage(FakeDb(), admin, staff)

    def test_it_does_not_reach_a_facility_outside_its_district(self):
        admin = principal(DISTRICT_ADMIN, district_id=DISTRICT)
        elsewhere = account(Role.LABORATORY_STAFF, facility_id=FACILITY_B)
        assert not user_admin._may_manage(FakeDb(), admin, elsewhere)

    def test_it_does_not_reach_another_district(self):
        admin = principal(DISTRICT_ADMIN, district_id=DISTRICT)
        elsewhere = account(DISTRICT_ADMIN, district_id=OTHER_DISTRICT)
        assert not user_admin._may_manage(FakeDb(), admin, elsewhere)

    def test_it_does_not_reach_its_own_regions_administrator(self):
        """Authority runs downward only. The regional administrator above it
        sits in the same block, and a district administrator that could edit it
        would be able to promote itself by way of that account."""
        admin = principal(DISTRICT_ADMIN, district_id=DISTRICT)
        above = account(REGIONAL_ADMIN, block_id=BLOCK)
        assert not user_admin._may_manage(FakeDb(), admin, above)

    def test_it_does_not_reach_a_national_account(self):
        admin = principal(DISTRICT_ADMIN, district_id=DISTRICT)
        assert not user_admin._may_manage(FakeDb(), admin, account(SUPERADMIN))

    def test_a_regional_administrator_reaches_a_district_account_in_its_block(self):
        """The reciprocal of the rule above, and the reason ``_block_of`` reads
        through ``district_id``: a district-scoped account carries no block of
        its own, so reading only ``regional_block_id`` would put every district
        administrator outside its own region's reach."""
        admin = principal(REGIONAL_ADMIN, block_id=BLOCK)
        below = account(DISTRICT_ADMIN, district_id=DISTRICT)
        assert user_admin._may_manage(FakeDb(), admin, below)

    def test_a_regional_administrator_does_not_reach_another_blocks_district(self):
        admin = principal(REGIONAL_ADMIN, block_id=BLOCK)
        elsewhere = account(DISTRICT_ADMIN, district_id=OTHER_DISTRICT)
        assert not user_admin._may_manage(FakeDb(), admin, elsewhere)

    def test_it_may_appoint_its_own_successor_and_facility_roles(self):
        admin = principal(DISTRICT_ADMIN, district_id=DISTRICT)
        for role in (DISTRICT_ADMIN, Role.LABORATORY_STAFF, FACILITY_ADMIN):
            user_admin._assert_may_grant(admin, role)

    @pytest.mark.parametrize("role", [REGIONAL_ADMIN, SUPERADMIN])
    def test_it_may_not_appoint_anything_above_itself(self, role):
        admin = principal(DISTRICT_ADMIN, district_id=DISTRICT)
        with pytest.raises(HTTPException) as caught:
            user_admin._assert_may_grant(admin, role)
        assert caught.value.status_code == 403

    def test_its_accounts_land_in_its_own_district(self):
        """Whatever the request said, for the same reason a facility
        administrator's users land at their own facility."""
        _, district, block = user_admin._resolve_scope(
            FakeDb(),
            principal(DISTRICT_ADMIN, district_id=DISTRICT),
            DISTRICT_ADMIN,
            None,
            OTHER_BLOCK,
            OTHER_DISTRICT,
        )
        assert district == DISTRICT
        assert block is None

    def test_a_district_account_carries_no_facility(self):
        """A district administrator is bounded by its district alone. Were a
        facility recorded as well, ``visible_facility_ids`` would narrow it to
        that one laboratory, so the API never writes both."""
        facility, district, block = user_admin._resolve_scope(
            FakeDb(),
            principal(SUPERADMIN),
            DISTRICT_ADMIN,
            FACILITY_A,
            BLOCK,
            DISTRICT,
        )
        assert (facility, district, block) == (None, DISTRICT, None)

    def test_it_may_not_place_an_account_at_a_facility_outside_its_district(self):
        with pytest.raises(HTTPException) as caught:
            user_admin._resolve_scope(
                FakeDb(),
                principal(DISTRICT_ADMIN, district_id=DISTRICT),
                Role.LABORATORY_STAFF,
                FACILITY_B,
                None,
                None,
            )
        # 404, not 403: whether a facility exists in the next district is not a
        # question this administrator gets to have answered.
        assert caught.value.status_code == 404

    def test_it_may_not_create_an_account_above_its_district(self):
        with pytest.raises(HTTPException) as caught:
            user_admin._resolve_scope(
                FakeDb(),
                principal(DISTRICT_ADMIN, district_id=DISTRICT),
                REGIONAL_ADMIN,
                None,
                BLOCK,
                None,
            )
        assert caught.value.status_code == 403


class TestDistrictDataScope:
    """The same boundary on the reading side. ``_may_manage`` guards accounts;
    these guard the figures."""

    def test_its_block_is_read_from_its_district(self):
        """Not from the account. A district reassigned to another block has to
        carry its administrator with it, or the administrator keeps reading the
        region it left."""
        admin = principal(DISTRICT_ADMIN, district_id=DISTRICT)
        assert resolve_block_id(FakeDb(), admin) == BLOCK

    def test_it_sees_the_facilities_of_its_own_district_and_no_others(self):
        admin = principal(DISTRICT_ADMIN, district_id=DISTRICT)
        assert visible_facility_ids(FakeDb(), admin) == [FACILITY_A]

    def test_the_list_is_explicit_rather_than_unrestricted(self):
        """``None`` means "every facility in the resolved block", and the block
        is wider than the district. Returning it here — which the permission
        map alone would invite, since a district administrator holds
        VIEW_REGIONAL — hands over the whole region."""
        admin = principal(DISTRICT_ADMIN, district_id=DISTRICT)
        assert visible_facility_ids(FakeDb(), admin) is not None

    def test_a_regional_administrator_is_still_unrestricted_within_its_block(self):
        admin = principal(REGIONAL_ADMIN, block_id=BLOCK)
        assert visible_facility_ids(FakeDb(), admin) is None

    def test_a_district_is_not_read_from_an_account_of_another_role(self):
        """The column exists on every row. Only the one role it bounds reads
        it, or the boundary becomes a coincidence of which fields were filled
        in rather than a rule."""
        clinician = principal(
            Role.CLINICIAN, block_id=BLOCK, district_id=DISTRICT, view_scope=ViewScope.REGIONAL
        )
        assert clinician.home_district_id is None
        assert visible_facility_ids(FakeDb(), clinician) is None


class TestScopeMatchesRole:
    def test_a_facility_role_needs_a_facility(self):
        with pytest.raises(HTTPException) as caught:
            user_admin._resolve_scope(
                FakeDb(), principal(SUPERADMIN), Role.LABORATORY_STAFF, None, None
            )
        assert caught.value.status_code == 422

    def test_a_regional_role_needs_a_block(self):
        with pytest.raises(HTTPException) as caught:
            user_admin._resolve_scope(FakeDb(), principal(SUPERADMIN), Role.CLINICIAN, None, None)
        assert caught.value.status_code == 422

    def test_a_district_role_needs_a_district(self):
        with pytest.raises(HTTPException) as caught:
            user_admin._resolve_scope(
                FakeDb(), principal(SUPERADMIN), DISTRICT_ADMIN, None, None, None
            )
        assert caught.value.status_code == 422

    def test_the_national_role_needs_neither(self):
        """The point of the role. A national programme office is not a
        laboratory and does not sit in one region, and requiring it to name one
        would put national authority inside a single block's data."""
        facility, district, block = user_admin._resolve_scope(
            FakeDb(), principal(SUPERADMIN), SUPERADMIN, None, None
        )
        assert facility is None
        assert district is None
        assert block is None

    def test_the_national_role_may_still_record_a_home(self):
        facility, _district, block = user_admin._resolve_scope(
            FakeDb(), principal(SUPERADMIN), SUPERADMIN, FACILITY_A, BLOCK
        )
        assert facility == FACILITY_A
        assert block == BLOCK

    def test_a_regional_administrators_users_land_in_its_own_block(self):
        """Whatever the request said, for the same reason a facility
        administrator's users land at their own facility."""
        _, _district, block = user_admin._resolve_scope(
            FakeDb(),
            principal(REGIONAL_ADMIN, block_id=BLOCK),
            Role.CLINICIAN,
            None,
            OTHER_BLOCK,
        )
        assert block == BLOCK

    def test_a_facility_administrators_users_land_at_their_own_facility(self, monkeypatch):
        """Whatever the request said. Trusting the submitted facility would let
        a facility administrator place a user at a neighbouring laboratory."""

        class _Db:
            def get(self, *_args):
                return object()

        facility, district, block = user_admin._resolve_scope(
            _Db(),
            principal(FACILITY_ADMIN, facility_id=FACILITY_A),
            Role.LABORATORY_STAFF,
            FACILITY_B,
            None,
        )
        assert facility == FACILITY_A
        assert district is None
        assert block is None


class TestTheLastAdministratorSurvives:
    """Rule 3. Reaching zero here means the platform can only be administered
    from a database shell, which is a recovery procedure and not an operating
    model."""

    class _Db:
        """Stands for "how many other accounts could still administer users".

        The rule no longer counts in SQL — an account can hold user
        administration through an individual grant, and lose it through a
        revocation, so the candidates are resolved through
        ``principal_from_user`` rather than trusted from their role. This stub
        returns that many candidate rows.
        """

        def __init__(self, remaining: int) -> None:
            self.remaining = remaining

        def scalar(self, *_args):
            return self.remaining

        def scalars(self, *_args):
            return _Scalars([account(SUPERADMIN) for _ in range(self.remaining)])

    def test_deactivating_the_last_one_is_refused(self):
        with pytest.raises(HTTPException) as caught:
            user_admin._assert_not_last_user_admin(
                self._Db(0), account(REGIONAL_ADMIN), deactivating=True
            )
        assert caught.value.status_code == 409

    def test_demoting_the_last_one_is_refused(self):
        with pytest.raises(HTTPException) as caught:
            user_admin._assert_not_last_user_admin(
                self._Db(0), account(REGIONAL_ADMIN), becoming=Role.CLINICIAN
            )
        assert caught.value.status_code == 409

    def test_deactivating_one_of_several_is_allowed(self):
        user_admin._assert_not_last_user_admin(
            self._Db(1), account(REGIONAL_ADMIN), deactivating=True
        )

    def test_a_role_change_that_keeps_the_authority_is_allowed(self):
        """Moving the last overall administrator to facility administrator keeps
        someone able to manage users, so it is not a lockout."""
        user_admin._assert_not_last_user_admin(
            self._Db(0), account(REGIONAL_ADMIN), becoming=FACILITY_ADMIN
        )

    def test_an_account_without_the_authority_is_unaffected(self):
        user_admin._assert_not_last_user_admin(
            self._Db(0), account(Role.CLINICIAN), deactivating=True
        )


class TestUsernameValidation:
    """Usernames are normalised and bounded so a login handle cannot collide by
    case or be mistaken for an email address."""

    def test_blank_username_is_treated_as_absent(self):
        assert user_admin._normalise_username("   ") is None
        assert user_admin._normalise_username(None) is None

    def test_a_username_is_lower_cased(self):
        assert user_admin._normalise_username("J.Mensah") == "j.mensah"

    @pytest.mark.parametrize("handle", ["kwame", "j.mensah", "lab_01", "ward-3a"])
    def test_accepted_handles(self, handle):
        import re

        assert re.match(user_admin.USERNAME_PATTERN, handle)

    @pytest.mark.parametrize("handle", [".leading", "trailing.", "has space", "e@mail", ""])
    def test_rejected_handles(self, handle):
        import re

        assert not re.match(user_admin.USERNAME_PATTERN, handle)


def test_the_password_floor_is_shared_with_the_login_path():
    """Two different minimums would mean a password an administrator can set
    but its owner cannot replace."""
    from amrss.api.routers import auth

    assert auth.MIN_PASSWORD_LENGTH == user_admin.MIN_PASSWORD_LENGTH
