# ADR-0008 — A role is data, and what an account may read is not what it may do

**Status:** Accepted
**Amends:** ADR-0006
**Relates to:** SDD §7, ADR-0002

## Context

ADR-0006 settled two things that have held up: authority runs in four tiers of
geography, and scope is answered from the database rather than inferred from a
permission. Two requirements arrived that it cannot express.

**A laboratory scientist must read a district and write one bench.** The
programme wants a scientist to see how the laboratories around them are doing —
that is most of the value of a regional surveillance system to the person at the
microscope — while being able to submit and correct only their own facility's
records. ADR-0006 has one boundary per account, `home_facility_id`, and it
answers both questions. Widening it to let the scientist read the district would
have let them upload for every laboratory in it.

**The same is true one tier up, and it is a setting, not a constant.** A
clinician reads a district by default; a region may want its clinicians reading
the whole region, or one named clinician reading the country, without any of
them gaining the ability to contribute. The reach has to be per account and
grantable by the administrator above, not compiled in.

**And the six roles are not the six roles forever.** `data_steward` and
`auditor` were tiers in the enum that nobody filled: their work is done by the
administrators who are accountable for it, and the audit trail is read by the
national authority precisely so that reading it is not a separable job. Meanwhile
the programme asked for roles it could define itself. A role that only exists as
a Python enum member cannot be defined without a release.

## Decision

**Reading and acting are two scopes, computed by two families of functions.**

| Question | Functions | Follows the view scope |
|---|---|---|
| What may this account *see*? | `visible_facility_ids`, `read_block_id`, `read_district_id`, `facility_readable`, `Principal.read_facility_id` | yes |
| What may this account *act on*? | `scope_facility_ids`, `facility_in_scope`, `district_in_scope` | no — blind to it |

Every surveillance read path — `scope_resolution.resolve`, the map, reports —
moved onto the first family. Every write path stayed on the second. The second
family does not consult the view scope at all, which is the property that makes
the arrangement safe rather than merely conventional: a widened view cannot widen
writing, because the code that decides writing cannot see the widening.

A test asserts the invariant directly, at all four widths, through both paths: a
scientist's principal is rebuilt at facility, district, regional and national
view, and in every case may act on its own laboratory and not on the one next
door.

**The view scope is a per-account column, with three states.** `app_user.view_scope`
is nullable, and null means "follow the role" — distinct from naming the value
that the role's default happens to be today, because changing a role's default
should move the accounts that never had an opinion recorded and leave the ones
that did. `DEFAULT_VIEW_SCOPE` gives each tier its default: district for a
clinician and a scientist, facility for a facility administrator, district for a
district administrator, regional for a regional one, national for the superadmin.
`MAX_GRANTABLE_SCOPE` bounds what each tier may hand out, so a regional
administrator may widen its own people to the region and no further.

**Single permissions are grantable per account, and also with three states.** No
row in `user_permission_grant` means "follow the role"; a row with effect
`grant` adds one; a row with effect `revoke` takes one away. `may_grant_permission`
refuses anything the actor does not hold, and refuses the national-only set to
anybody but the national authority — so an administrator cannot hand out what it
does not have, and cannot hand out block creation, breakpoint publication,
override grants, audit reading or purging at all.

**A role is a row, and a custom role is a permission set attached to a tier.**
`role_definition` carries a name, a `base_role` naming one of the six tiers, and
an array of permissions. It is *not* a new rung on the ladder: `ROLE_RANK`,
`outranks_or_equals` and every geography rule in ADR-0006 read the tier, so they
keep working unchanged, and a role defined at runtime cannot outrank the person
who defined it. `_assert_within_tier` refuses a definition carrying anything its
tier does not. Built-in roles are seeded as rows but their permissions are never
read from the table — `permissions_for` remains the source of truth for them, so
a database edit cannot quietly widen a tier.

**Retiring a role removes it from Python and leaves the label in Postgres.**
`data_steward` and `auditor` are gone from the `Role` enum; the labels remain in
the `user_role` type, because Postgres cannot drop an enum value in place and
historical audit rows still name them. Accounts holding either were reassigned by
migration — steward to regional administrator, auditor to clinician — which is the
precedent `system_administrator` set. A test asserts that no permission either
role held was lost: the regional tier holds all seven of the steward's.

**Enforcement is in the function body where the caller might not be the router.**
`create_role`, `edit_role` and `delete_role` check national authority with
`_assert_national(principal)` inside the body rather than with `Depends`. A
`Depends` guard is applied by FastAPI when the endpoint is reached through
routing and by nothing at all when the function is called directly — which is how
the tests call it, and how any internal caller would. A test that expected a
refusal and got a created role is what found this.

## Consequences

The access-control surface is now four questions per account — its tier, its
role's permission set, its view scope, its individual grants — where it was one.
That is more to hold in your head, and the user-administration screen is
correspondingly busier. It is the price of the requirement: the scientist who
reads a district and writes a bench cannot be described with fewer.

A custom role can be defined that is indistinguishable in power from a built-in
tier. That is intended. What it cannot be is *above* its tier, and nothing about
it is editable by anyone below the national authority.

Two permissions a district administrator might reasonably want —
`dictionary:manage` and `qc:manage_gating` — stayed regional, against the first
reading of "fold the steward's powers into the admin tiers". Both are block-wide
settings, and ADR-0006 is explicit that a district changing them would move
figures belonging to its neighbours. The regional tier holds all seven, so
nothing is lost; a district that needs one gets it as a per-account grant, which
is now expressible and audited.
