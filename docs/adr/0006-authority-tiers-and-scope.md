# ADR-0006 — Authority runs national → regional → district → facility, and scope is not a permission

**Status:** Accepted, amended by ADR-0008
**Relates to:** SDD §7, ADR-0002

## Context

SDD §7 lists six roles against what each may *do*. It is silent on how far each
reaches, because in a single-region deployment the two questions have the same
answer: everybody who is not a laboratory is regional.

They stop having the same answer as soon as there is more than one region, and
they come apart completely once a district has somebody responsible for it. A
district administrator and a regional administrator want almost the same
permissions — review the uploads, administer the accounts, read the figures —
and differ only in which facilities those verbs apply to. A permission table
cannot express that difference, and three distinct access leaks in this codebase
came from trying: an endpoint held the right permission, loaded a row by the
identifier in its path, and acted on it.

The retired `system_administrator` of SDD §7 is a related symptom. Its authority
was "technical administration", which is not a scope at all, so it ended up
holding account management over every region with nothing bounding it.

## Decision

**Four tiers of authority, each bounded by one level of geography.**

| Tier | Role | Bounded by | Column |
|---|---|---|---|
| National | `superadmin` | nothing | — |
| Regional | `regional_amr_administrator`, `clinician` | one regional block | `regional_block_id` |
| District | `district_amr_administrator` | one district | `district_id` |
| Facility | `facility_administrator`, `laboratory_staff` | one facility | `facility_id` |

The tier list is the one this decision was written with. `data_steward` and
`auditor` were retired afterwards, and a role is now a row rather than an enum
member — ADR-0008 records both, and why neither disturbs anything below. The
tiers themselves, and everything this document says about them, still hold:
a custom role is attached to one of them and inherits its rank and geography.

`ROLE_RANK` orders them, and `outranks_or_equals` is the only rule that moves
authority: an administrator may grant a role no higher than its own. Equality is
permitted so each authority can appoint its successor. A superadmin is therefore
the only role that can create a superadmin, which is why the first one is created
from the host rather than through the API.

**Scope is answered separately from permission, and always with the database.**
(ADR-0008 splits it again, into what an account may *read* and what it may *act
on*. The functions named below are the acting half, and are blind to the reading
half by design.)
`amrss/security/scope.py` holds the whole of it. `Principal.home_facility_id` and
`Principal.home_district_id` read a column *only for the role that column
bounds*, so an account of another tier that happens to carry a district is not
silently narrowed by it — a boundary that depended on which fields were filled in
would be a coincidence, not a rule.

**What a district administrator deliberately does not get.** Everything that
decides how the *block* behaves: alerting, methodology, the dictionary, quality
gating, the breakpoint table. A district changing any of those would move figures
belonging to the districts beside it. It reviews and administers inside its own
boundary; it does not legislate for the region.

**Every list is an explicit list of facilities.** `scope_facility_ids` returns
the facilities a principal may act on, or `None` meaning national — and `None`
means nothing else. The leaks above all took the older convention, where `None`
meant "everything in the resolved block", as "no filter needed", and then omitted
the block filter that was the other half of the pair. One list, one `IN` clause.

**Out of scope is 404, never 403.** Confirming that a facility, district, report
or batch exists in the region or district beside yours is itself a disclosure.

## Consequences

- `app_user` gains a nullable `district_id`. Existing accounts are untouched; a
  deployment gains district administrators only when it appoints them.
- Three shared guards — `assert_facility_in_scope`, `assert_district_in_scope`,
  `assert_block_in_scope` — are the only correct way for a handler to act on a
  row it loaded by identifier. A new endpoint that loads a facility, district,
  batch, mapping or report and does not call one is a leak by default, which is
  why they are shared rather than written per router.
- Figures narrow as the boundary narrows because they are *computed* over what
  the account may see, not filtered after the fact. A district administrator's
  coverage figure counts its own district's laboratories, and its generated
  report covers them; the region's report is not its to read, even though its own
  facilities contributed to it.
- SDD §7 is left as the received specification. This ADR, not that table, is the
  statement of what is implemented.
