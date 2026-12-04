import uuid

import pytest

from amrss.models.enums import Role, ViewScope
from amrss.security.permissions import ROLE_PERMISSIONS, Permission, permissions_for
from amrss.security.scope import Principal

FACILITY_A = uuid.UUID("00000000-0000-0000-0000-0000000000c1")
FACILITY_B = uuid.UUID("00000000-0000-0000-0000-0000000000c2")
BLOCK = uuid.UUID("00000000-0000-0000-0000-0000000000f0")


def principal(
    role: Role, *, facility_id=None, regional_block_id=None, view_scope=None
) -> Principal:
    """A principal as ``principal_from_user`` would build one.

    ``view_scope`` is the override set on the account; left out, the principal
    reads as far as its role's own default says.
    """
    return Principal(
        user_id=uuid.uuid4(),
        email="user@example.test",
        full_name="Test User",
        role=role,
        facility_id=facility_id,
        regional_block_id=regional_block_id,
        declared_view_scope=view_scope,
    )


def test_every_role_has_an_explicit_permission_set():
    """A role missing from the map would silently receive no permissions, which
    reads as a working deny but is actually an unreviewed omission."""
    assert set(ROLE_PERMISSIONS) == set(Role)


@pytest.mark.parametrize(
    "forbidden",
    [
        Permission.UPLOAD_SUBMIT,
        Permission.RETRACT_BATCH,
        Permission.MANAGE_DICTIONARY,
        Permission.MANAGE_QC_GATING,
        Permission.ENROLL_FACILITY,
        Permission.MANAGE_USERS,
    ],
)
def test_clinician_is_read_only(forbidden: Permission):
    """SDD 7: a clinician cannot upload, edit, modify QC, or administer anything."""
    assert not principal(Role.CLINICIAN).has(forbidden)


def test_clinician_can_view_regional_surveillance():
    assert principal(Role.CLINICIAN).has(Permission.VIEW_REGIONAL)


def test_the_audit_trail_is_read_nationally_and_by_nobody_operational():
    """Accountability has to be independent of the administration it examines.

    The separate auditor role that used to hold ``READ_AUDIT`` is retired, so
    the separation is now expressed the other way round: the permission belongs
    to the national authority alone, which administers no single region, and no
    regional or district administrator can read the record of its own actions.
    A named person who needs the trail without national authority is granted the
    permission on their own account — which is itself an entry in it — and no
    administrator below national may grant it (see NATIONAL_ONLY_PERMISSIONS).
    """
    readers = {role for role in Role if Permission.READ_AUDIT in permissions_for(role)}

    assert readers == {Role.SUPERADMIN}


def test_regional_administrator_is_the_single_overall_authority():
    """The regional AMR administrator absorbed the former system administrator:
    one role now holds both regional surveillance oversight and platform-wide
    account and system administration."""
    admin = principal(Role.REGIONAL_AMR_ADMINISTRATOR)

    # Regional oversight.
    assert admin.has(Permission.VIEW_REGIONAL)
    assert admin.has(Permission.ENROLL_FACILITY)
    assert admin.has(Permission.MANAGE_METHODOLOGY)
    # Acts on the ground too: uploads, QC attestation and data stewardship, so
    # one authority covers the whole pipeline (it can perform every operational
    # role, not only oversee them).
    assert admin.has(Permission.UPLOAD_SUBMIT)
    assert admin.has(Permission.QC_ATTEST)
    assert admin.has(Permission.REVIEW_MAPPING)
    assert admin.has(Permission.MANAGE_DICTIONARY)
    # Platform administration, formerly the system administrator's.
    assert admin.has(Permission.MANAGE_USERS)
    assert admin.has(Permission.SYSTEM_ADMIN)
    # The one irreversible authority: clearing data to begin a new cycle.
    assert admin.has(Permission.PURGE_DATA)


def test_purge_data_is_held_only_by_the_overall_authorities():
    """Deleting facilities or wiping the dataset is irreversible, so no other
    role — not even a data steward who retracts batches — can reach it.

    Two roles hold it, at two levels: the regional administrator inside its own
    block, and the national superadmin everywhere. Scope, not this permission,
    is what keeps the first from reaching the second's range.
    """
    holders = {role for role in Role if Permission.PURGE_DATA in permissions_for(role)}

    assert holders == {Role.REGIONAL_AMR_ADMINISTRATOR, Role.SUPERADMIN}


def test_no_administrator_below_national_reads_the_trail():
    """Reading is not tampering — the trail is append-only and hash-chained at
    the database, so the national authority that reads it still cannot alter it
    (see test_audit_chain). What matters is that the administrators whose
    actions it records cannot read it, and cannot grant themselves the ability
    to."""
    for role in (
        Role.REGIONAL_AMR_ADMINISTRATOR,
        Role.DISTRICT_AMR_ADMINISTRATOR,
        Role.FACILITY_ADMINISTRATOR,
        Role.LABORATORY_STAFF,
        Role.CLINICIAN,
    ):
        assert Permission.READ_AUDIT not in permissions_for(role)


def test_facility_administrator_cannot_upload_or_edit_surveillance_data():
    facility_admin = principal(Role.FACILITY_ADMINISTRATOR, facility_id=FACILITY_A)

    assert not facility_admin.has(Permission.UPLOAD_SUBMIT)
    assert not facility_admin.has(Permission.RETRACT_BATCH)
    assert facility_admin.has(Permission.MANAGE_FACILITY_USERS)


def test_facility_scoped_user_cannot_read_another_facility():
    lab = principal(Role.LABORATORY_STAFF, facility_id=FACILITY_A, view_scope=ViewScope.FACILITY)

    assert lab.may_read_facility(FACILITY_A)
    assert not lab.may_read_facility(FACILITY_B)


def test_a_district_view_does_not_answer_for_a_sibling_facility_without_a_session():
    """``may_read_facility`` reads the account alone, and a district-wide view
    is a set of rows. It refuses rather than guessing in the caller's favour;
    ``facility_readable`` is the one with the database to hand."""
    lab = principal(Role.LABORATORY_STAFF, facility_id=FACILITY_A, view_scope=ViewScope.DISTRICT)

    assert lab.may_read_facility(FACILITY_A)
    assert not lab.may_read_facility(FACILITY_B)


def test_only_the_owning_facility_sees_unsuppressed_cells():
    lab = principal(Role.LABORATORY_STAFF, facility_id=FACILITY_A)
    regional = principal(Role.REGIONAL_AMR_ADMINISTRATOR, regional_block_id=BLOCK)

    assert lab.sees_unsuppressed(FACILITY_A)
    assert not lab.sees_unsuppressed(FACILITY_B)
    # A regional administrator has the broadest view and still gets suppression:
    # breadth of access is what makes small-cell inference possible.
    assert not regional.sees_unsuppressed(FACILITY_A)


def test_a_regional_view_reads_across_facilities():
    """What decides this is the view scope, not the role. The retired data
    steward was the case this used to cover; a clinician lifted to a regional
    view is the same shape, which is the point of making the scope grantable."""
    wide = principal(Role.CLINICIAN, regional_block_id=BLOCK, view_scope=ViewScope.REGIONAL)

    assert wide.may_read_facility(FACILITY_A)
    assert wide.may_read_facility(FACILITY_B)
