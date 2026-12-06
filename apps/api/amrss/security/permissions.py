"""Permission vocabulary and the role-to-permission map.

SDD 7 requires access control enforced at the API layer, consistently across
dashboard and export endpoints, never solely as a UI restriction. Endpoints
therefore declare the *permission* they need; they never test the role directly.
That keeps the role definitions in one reviewable table rather than scattered
across route handlers where a single missed check silently widens access.
"""

from enum import StrEnum

from amrss.models.enums import Role, ViewScope


class Permission(StrEnum):
    # Data submission
    UPLOAD_SUBMIT = "upload:submit"
    QC_ATTEST = "qc:attest"

    # Surveillance viewing
    VIEW_OWN_FACILITY = "surveillance:view_own_facility"
    VIEW_REGIONAL = "surveillance:view_regional"
    VIEW_CROSS_FACILITY = "surveillance:view_cross_facility"

    # Data stewardship
    REVIEW_BATCH = "batch:review"
    RETRACT_BATCH = "batch:retract"
    MANAGE_DICTIONARY = "dictionary:manage"
    REVIEW_MAPPING = "mapping:review"
    MANAGE_QC_GATING = "qc:manage_gating"

    #: Propose a correction to one's own facility's details — its name,
    #: contact, position and WHONET configuration version. Proposing is not
    #: applying: the facility register is what regional and national figures
    #: are grouped by, so a change to it is ruled on from above. The facility
    #: *code* is not proposable at all; it is the identity every batch ever
    #: submitted is tied to.
    PROPOSE_FACILITY_DETAILS = "facility:propose_details"

    # Regional administration
    ENROLL_FACILITY = "facility:enroll"
    #: Rule on those proposals. Held by the district, regional and national
    #: tiers — the three that already answer for the register in their scope.
    APPROVE_FACILITY_DETAILS = "facility:approve_details"
    MANAGE_BLOCK = "block:manage"
    CONFIGURE_ALERTS = "alert:configure"
    ACKNOWLEDGE_SIGNAL = "signal:acknowledge"
    MANAGE_METHODOLOGY = "methodology:manage"

    #: Bring a regional block into existence, or retire one.
    #:
    #: Separate from MANAGE_BLOCK, which is *running* the block you belong to.
    #: A regional administrator configures its own region; deciding that a new
    #: region exists at all is a national act, and a role that could do it would
    #: be able to mint itself a second region to administer.
    CREATE_BLOCK = "block:create"

    # Breakpoint governance
    #:
    #: Publish the table the whole programme interprets against. National, and
    #: national only: two authorities publishing breakpoints means two
    #: definitions of resistance in one surveillance dataset.
    PUBLISH_NATIONAL_BREAKPOINTS = "breakpoints:publish_national"
    #: Decide which facilities may depart from that table locally. Held with the
    #: publishing permission, because permitting an exception and defining the
    #: rule are the same job.
    GRANT_BREAKPOINT_OVERRIDE = "breakpoints:grant_override"
    #: Edit breakpoints for one's own facility. Necessary but not sufficient:
    #: the facility must also carry the grant above. See
    #: ``amrss.security.breakpoint_scope``.
    EDIT_LOCAL_BREAKPOINTS = "breakpoints:edit_local"

    # Accountability
    READ_AUDIT = "audit:read"

    # User and system administration
    MANAGE_FACILITY_USERS = "user:manage_facility"
    MANAGE_USERS = "user:manage"
    SYSTEM_ADMIN = "system:admin"

    #: Destroy surveillance data. Deleting a facility with everything it
    #: submitted, or wiping the whole surveillance dataset to start a block
    #: over, is irreversible in a way no other administrative action is — so it
    #: is its own permission rather than folded into SYSTEM_ADMIN, and only the
    #: single overall authority holds it.
    PURGE_DATA = "data:purge"


#: SDD 7, rendered as data.
#:
#: Two separations are deliberate and must not be collapsed.
#:
#: **The audit trail is read nationally.** ``READ_AUDIT`` belongs to the
#: superadmin alone, so the account that examines the administration is never
#: one of the administrators it examines. The separate auditor role that used to
#: hold it is retired; a named person who needs the trail without national
#: authority is granted the permission on their own account, which is itself an
#: entry in the trail.
#:
#: **Authority is a ladder, and each rung is bounded by the one above.** The
#: Superadmin holds every permission there is; the Regional AMR Administrator
#: holds nearly as many but is confined by scope resolution to its own block;
#: the District AMR Administrator holds the operational subset of that and is
#: confined to one district. Permissions alone never express the boundary — two
#: of these three roles would read identically from this table — so the table
#: says what may be done and ``amrss.security.scope`` says to what.
#:
#: This table is the *default* for a role, not the last word on an account. An
#: administrator may grant or revoke single permissions per user
#: (``user_permission_grant``), and the superadmin may define whole custom roles
#: (``role_definition``). Both are resolved in ``Principal.permissions``, so an
#: endpoint still asks one question — does this caller hold this permission —
#: and gets an answer that already accounts for every layer.
#:
#: The regional role lacks outright the three permissions that are national by
#: nature — creating a regional block, publishing the
#: programme's breakpoint table, and permitting a facility to depart from it.
#: A regional role that could create blocks could hand itself a second region;
#: one that could publish breakpoints would put a second definition of
#: resistance into a shared dataset.
ROLE_PERMISSIONS: dict[Role, frozenset[Permission]] = {
    #: The laboratory scientist. Contributes for one laboratory — its own, and
    #: never another's, which ``scope_facility_ids`` enforces from the account's
    #: facility rather than from this table — and reads as far as its view scope
    #: reaches, which is a district by default.
    Role.LABORATORY_STAFF: frozenset(
        {
            Permission.UPLOAD_SUBMIT,
            Permission.QC_ATTEST,
            Permission.VIEW_OWN_FACILITY,
            Permission.VIEW_CROSS_FACILITY,
            Permission.PROPOSE_FACILITY_DETAILS,
        }
    ),
    Role.FACILITY_ADMINISTRATOR: frozenset(
        {
            Permission.VIEW_OWN_FACILITY,
            Permission.VIEW_CROSS_FACILITY,
            Permission.MANAGE_FACILITY_USERS,
            Permission.PROPOSE_FACILITY_DETAILS,
            # Holding this does not by itself allow a local departure from the
            # national table: the facility must also carry the superadmin's
            # grant. See amrss.security.breakpoint_scope.may_edit_locally.
            Permission.EDIT_LOCAL_BREAKPOINTS,
        }
    ),
    Role.REGIONAL_AMR_ADMINISTRATOR: frozenset(
        {
            # Regional surveillance oversight.
            Permission.VIEW_REGIONAL,
            Permission.VIEW_CROSS_FACILITY,
            Permission.VIEW_OWN_FACILITY,
            Permission.REVIEW_BATCH,
            Permission.ENROLL_FACILITY,
            Permission.APPROVE_FACILITY_DETAILS,
            Permission.MANAGE_BLOCK,
            Permission.CONFIGURE_ALERTS,
            Permission.ACKNOWLEDGE_SIGNAL,
            Permission.MANAGE_METHODOLOGY,
            # Also acts on the ground: the overall authority can submit uploads
            # and QC attestations for any facility in its block, not only review
            # them — so a regional programme can enter data itself where a
            # laboratory cannot.
            Permission.UPLOAD_SUBMIT,
            Permission.QC_ATTEST,
            # Data stewardship, so one authority covers the whole pipeline.
            Permission.RETRACT_BATCH,
            Permission.MANAGE_DICTIONARY,
            Permission.REVIEW_MAPPING,
            Permission.MANAGE_QC_GATING,
            # Account administration across the block. Scope resolution — not
            # this table — is what keeps it inside the block: see
            # amrss.security.scope.administers_users_of.
            Permission.MANAGE_USERS,
            Permission.SYSTEM_ADMIN,
            Permission.PURGE_DATA,
            # Local breakpoint editing for facilities in the block that the
            # superadmin has granted an override to.
            Permission.EDIT_LOCAL_BREAKPOINTS,
            # Deliberately absent: CREATE_BLOCK, PUBLISH_NATIONAL_BREAKPOINTS,
            # GRANT_BREAKPOINT_OVERRIDE. All three are national.
        }
    ),
    Role.DISTRICT_AMR_ADMINISTRATOR: frozenset(
        {
            # The district's own surveillance picture, across its laboratories.
            # Scope resolution — not this table — is what stops it being the
            # region's: see amrss.security.scope.visible_facility_ids.
            Permission.VIEW_REGIONAL,
            Permission.VIEW_CROSS_FACILITY,
            Permission.VIEW_OWN_FACILITY,
            # Running the district's submissions: reviewing what arrives,
            # pulling back what should not have, and entering data itself where
            # a laboratory cannot.
            Permission.REVIEW_BATCH,
            Permission.RETRACT_BATCH,
            Permission.UPLOAD_SUBMIT,
            Permission.QC_ATTEST,
            Permission.REVIEW_MAPPING,
            Permission.ACKNOWLEDGE_SIGNAL,
            # Enrolling a laboratory into its own district, and administering
            # the accounts of the district's facilities.
            Permission.ENROLL_FACILITY,
            Permission.APPROVE_FACILITY_DETAILS,
            Permission.MANAGE_USERS,
            # Deliberately absent, and each for the same reason: they decide how
            # the *block* behaves, so a district holding one would move figures
            # belonging to districts beside it. MANAGE_BLOCK, CONFIGURE_ALERTS,
            # MANAGE_METHODOLOGY, MANAGE_DICTIONARY, MANAGE_QC_GATING. The
            # retired data steward held the last two; they went to the regional
            # tier, which is the level they act at. A district that needs one
            # can be granted it on the account — see
            # ``amrss.models.identity.UserPermissionGrant`` — which records who
            # decided it and when, rather than widening the role for everyone.
            #
            # Also absent: SYSTEM_ADMIN and PURGE_DATA, which are irreversible;
            # READ_AUDIT, which is national, so the account examining the
            # administration is never one of the administrators; and the three
            # national acts.
        }
    ),
    #: Reads, and only reads. A clinician choosing empiric therapy needs the
    #: pattern across the laboratories around them, which is what the view
    #: scope on the account decides; it carries no permission that writes,
    #: reviews or configures anything, so no view scope can turn one into a
    #: contributor.
    Role.CLINICIAN: frozenset(
        {
            Permission.VIEW_REGIONAL,
            Permission.VIEW_CROSS_FACILITY,
        }
    ),
    # The national authority: everything, without exception. Written as "every
    # member of Permission" rather than as a list, so a permission added later
    # cannot be one the superadmin silently lacks.
    Role.SUPERADMIN: frozenset(Permission),
}


#: Precedence, for the one question the permission set cannot answer: may this
#: administrator hand out that role?
#:
#: An administrator may grant a role no higher than its own. Without an ordering
#: the rule has to be written as a matrix that grows quadratically and gets one
#: cell wrong; with it, the rule is a comparison. Roles that confer no
#: administrative authority sit at the bottom together — the ordering is about
#: *authority over accounts*, not about seniority in a laboratory.
ROLE_RANK: dict[Role, int] = {
    Role.CLINICIAN: 0,
    Role.LABORATORY_STAFF: 0,
    Role.FACILITY_ADMINISTRATOR: 2,
    Role.DISTRICT_AMR_ADMINISTRATOR: 3,
    Role.REGIONAL_AMR_ADMINISTRATOR: 4,
    Role.SUPERADMIN: 5,
}


def outranks_or_equals(actor: Role, subject: Role) -> bool:
    """Whether ``actor`` may create, edit or become ``subject``.

    Equality is allowed on purpose: a superadmin appoints the next superadmin,
    and a regional administrator appoints its successor. What is refused is
    reaching *upward* — the rule that stops a regional administrator promoting
    itself, or anyone else, to national authority.
    """
    return ROLE_RANK.get(actor, 0) >= ROLE_RANK.get(subject, 0)


def permissions_for(role: Role) -> frozenset[Permission]:
    return ROLE_PERMISSIONS.get(role, frozenset())


def role_has(role: Role, permission: Permission) -> bool:
    return permission in permissions_for(role)


#: How far each role reads when nobody has said otherwise.
#:
#: The two that changed are the point of the table. A clinician and a
#: laboratory scientist both default to **district**: a resistance pattern is
#: only a pattern across laboratories, and a clinician who can see one
#: hospital's figures has been given a number, not a picture. Neither default
#: lets them *write* anywhere new — the write boundary is the account's facility
#: and is resolved separately (``scope_facility_ids``), which is what lets a
#: scientist read a district and contribute to one laboratory.
#:
#: An administrator reads exactly as far as it administers, so these mirror the
#: tiers rather than widening them.
DEFAULT_VIEW_SCOPE: dict[Role, ViewScope] = {
    Role.CLINICIAN: ViewScope.DISTRICT,
    Role.LABORATORY_STAFF: ViewScope.DISTRICT,
    Role.FACILITY_ADMINISTRATOR: ViewScope.FACILITY,
    Role.DISTRICT_AMR_ADMINISTRATOR: ViewScope.DISTRICT,
    Role.REGIONAL_AMR_ADMINISTRATOR: ViewScope.REGIONAL,
    Role.SUPERADMIN: ViewScope.NATIONAL,
}

#: Width, so "no wider than your own" is a comparison rather than a matrix.
SCOPE_RANK: dict[ViewScope, int] = {
    ViewScope.FACILITY: 0,
    ViewScope.DISTRICT: 1,
    ViewScope.REGIONAL: 2,
    ViewScope.NATIONAL: 3,
}

#: The widest view an administrator may hand out, by its own tier.
#:
#: A regional administrator may lift one of its people to a regional view and no
#: further; a district administrator may move its own between facility and
#: district. Only the national authority can grant a national view, which is the
#: rule that stops a region quietly appointing itself a second pair of eyes over
#: the country.
MAX_GRANTABLE_SCOPE: dict[Role, ViewScope] = {
    Role.SUPERADMIN: ViewScope.NATIONAL,
    Role.REGIONAL_AMR_ADMINISTRATOR: ViewScope.REGIONAL,
    Role.DISTRICT_AMR_ADMINISTRATOR: ViewScope.DISTRICT,
    Role.FACILITY_ADMINISTRATOR: ViewScope.FACILITY,
}

#: Permissions only the national authority may hand to anybody, however senior
#: the administrator asking.
#:
#: Each would let a region act beyond itself if a regional administrator could
#: grant it: creating a second block to administer, publishing a second
#: definition of resistance into a shared dataset, permitting departures from
#: it, reading the trail that records the granter's own actions, or wiping data
#: irreversibly. ``SYSTEM_ADMIN`` is deliberately *not* here — a regional
#: administrator holds it for its own block already.
NATIONAL_ONLY_PERMISSIONS: frozenset[Permission] = frozenset(
    {
        Permission.CREATE_BLOCK,
        Permission.PUBLISH_NATIONAL_BREAKPOINTS,
        Permission.GRANT_BREAKPOINT_OVERRIDE,
        Permission.READ_AUDIT,
        Permission.PURGE_DATA,
    }
)


def default_view_scope(role: Role) -> ViewScope:
    """The view scope a role carries when the account names none.

    Defaults to the narrowest rather than the widest: a role added later and
    forgotten here sees one facility, not the country.
    """
    return DEFAULT_VIEW_SCOPE.get(role, ViewScope.FACILITY)


def scope_at_most(scope: ViewScope, ceiling: ViewScope) -> bool:
    return SCOPE_RANK[scope] <= SCOPE_RANK[ceiling]


def max_grantable_scope(role: Role) -> ViewScope:
    """The widest view this role may set on somebody else's account."""
    return MAX_GRANTABLE_SCOPE.get(role, ViewScope.FACILITY)


def may_grant_permission(
    actor_role: Role, actor_permissions: frozenset[Permission], permission: Permission
) -> bool:
    """Whether this administrator may hand out — or take back — one permission.

    Three rules, and all three are needed:

    1. **You cannot give what you do not hold.** The rule the user stated as
       "what you cannot do cannot be seen and or done by you", applied to
       granting: an administrator that could grant a permission it lacks has
       that permission, by way of one disposable account.
    2. **National acts are national.** See ``NATIONAL_ONLY_PERMISSIONS``.
    3. **Granting is itself an administrative act**, so the caller needs user
       administration — checked by the endpoint, not here, because it also
       decides *whose* accounts.
    """
    if permission not in actor_permissions:
        return False
    return not (permission in NATIONAL_ONLY_PERMISSIONS and actor_role is not Role.SUPERADMIN)


def grantable_permissions(
    actor_role: Role, actor_permissions: frozenset[Permission]
) -> frozenset[Permission]:
    return frozenset(
        permission
        for permission in Permission
        if may_grant_permission(actor_role, actor_permissions, permission)
    )


def effective_permissions(
    base: frozenset[Permission],
    granted: frozenset[Permission] = frozenset(),
    revoked: frozenset[Permission] = frozenset(),
) -> frozenset[Permission]:
    """A role's permissions, as adjusted for one account.

    Revocation wins over a grant for the same permission. The two cannot both
    be stored for one account and one permission — the table has a unique
    constraint — but resolving in a fixed order means a future caller that
    passes overlapping sets gets the safe answer rather than an arbitrary one.
    """
    return (base | granted) - revoked
