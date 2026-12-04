"""Binding a freshly installed uploader to the right facility.

Two halves, with deliberately different front doors.

**Minting and managing codes** is ordinary scoped administration: a regional or
district administrator issues a code for a facility inside its own scope, sees
the codes it has issued, and revokes one it should not have sent. It needs
``facility:enroll`` and it answers 404 across a scope boundary, like every other
administrative endpoint here.

**Redeeming a code** cannot be authenticated, and that is not a shortcut. The
machine redeeming one has no account on the platform yet — learning which
facility it is comes *before* anybody signs in, because the sign-in screen has
to name the facility it is signing into. So redemption is open, and everything
that makes it safe to be open is structural:

* a code is 75 random bits, so it is not guessable;
* redeeming one returns a facility's name, code and the programme's addresses,
  and no token, session or permission — it grants nothing;
* every redemption is audited with the address that made it, so a code being
  used from somewhere unexpected is visible afterwards;
* codes expire, carry a redemption limit, and can be revoked.

What is deliberately *not* here is any way to list or search facilities without
a code. The endpoint answers a code it was given; it never answers "what
facilities exist".
"""

import uuid
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from amrss import audit, enrollment
from amrss.api.deps import CurrentPrincipal, DbSession, client_context
from amrss.audit import AuditAction
from amrss.config import get_settings
from amrss.models import District, Facility, FacilityEnrollmentCode, RegionalBlock
from amrss.security.permissions import Permission
from amrss.security.scope import Principal, scope_facility_ids

router = APIRouter(tags=["enrollment"])


# ---------------------------------------------------------------------------
# What this deployment says about itself
# ---------------------------------------------------------------------------


class DeploymentDocument(BaseModel):
    """Where this programme's service lives, for a client that has an address
    for us and wants to know whether it is still the right one.

    Served unauthenticated and cached, because the one client that needs it has
    not signed in yet. It discloses nothing a laboratory did not already have:
    the addresses are how they reached this endpoint in the first place.
    """

    api_url: str
    web_url: str
    support_contact: str | None
    minimum_uploader_version: str
    #: Whether this deployment issues enrollment codes at all. A deployment that
    #: bakes one facility per installer does not need them, and the uploader's
    #: first-run screen should not ask for something that will never arrive.
    enrollment_codes_enabled: bool = True


def deployment_document(request: Request) -> DeploymentDocument:
    settings = get_settings()
    # Empty configuration means "the address you reached me on". Right for
    # development, and right for any deployment not behind a proxy that
    # rewrites the host — where one is, the configured value is the only
    # reliable answer, because the request we see names the proxy.
    base = settings.public_api_url.rstrip("/") or str(request.base_url).rstrip("/")
    return DeploymentDocument(
        api_url=base,
        web_url=settings.public_web_url.rstrip("/"),
        support_contact=settings.support_contact or None,
        minimum_uploader_version=settings.minimum_uploader_version,
    )


# ---------------------------------------------------------------------------
# Administration
# ---------------------------------------------------------------------------


class EnrollmentCodeSummary(BaseModel):
    """An outstanding or spent code, as its issuer sees it.

    Note what is absent: the code. It cannot be shown again, because only its
    hash was kept — the same reason a password cannot be shown again, applied to
    a thing that names a facility. ``code_hint`` is the one group that makes a
    list of codes tellable apart.
    """

    id: uuid.UUID
    facility_id: uuid.UUID
    facility_code: str
    facility_name: str
    code_hint: str
    label: str | None
    issued_by_label: str
    issued_at: datetime
    expires_at: datetime
    max_redemptions: int
    redemption_count: int
    last_redeemed_at: datetime | None
    revoked_at: datetime | None
    revoked_reason: str | None
    #: Computed rather than stored, because it depends on the clock. "Spent" and
    #: "expired" are different answers to "why will this not work", and an
    #: administrator chasing a laboratory that cannot connect needs the right one.
    state: str


def summarise(code: FacilityEnrollmentCode, now: datetime) -> EnrollmentCodeSummary:
    if code.revoked_at is not None:
        state = "revoked"
    elif code.redemption_count >= code.max_redemptions:
        state = "spent"
    elif code.expires_at <= now:
        state = "expired"
    else:
        state = "outstanding"
    return EnrollmentCodeSummary(
        id=code.id,
        facility_id=code.facility_id,
        facility_code=code.facility.code,
        facility_name=code.facility.name,
        code_hint=code.code_hint,
        label=code.label,
        issued_by_label=code.issued_by_label,
        issued_at=code.created_at,
        expires_at=code.expires_at,
        max_redemptions=code.max_redemptions,
        redemption_count=code.redemption_count,
        last_redeemed_at=code.last_redeemed_at,
        revoked_at=code.revoked_at,
        revoked_reason=code.revoked_reason,
        state=state,
    )


class MintRequest(BaseModel):
    facility_id: uuid.UUID
    #: Why this code exists and who it went to. Not required by the database,
    #: required here: a code with no stated purpose is one nobody can decide to
    #: revoke six weeks later.
    label: str = Field(min_length=3, max_length=256)
    #: More than one only for a laboratory that genuinely installs on several
    #: workstations against the same WHONET database. Capped low on purpose —
    #: a code redeemable twenty times is a shared secret, not an enrollment.
    max_redemptions: int = Field(default=1, ge=1, le=5)


class MintedCode(BaseModel):
    """The one response that carries the code itself.

    Returned once, at minting, and never again. The field is named to say so,
    because an administrator who closes the dialog without copying it has to
    mint another — which is the correct outcome and needs to be the expected one.
    """

    code: str
    shown_once: bool = True
    summary: EnrollmentCodeSummary


def facility_in_issuing_scope(
    db: Session, principal: Principal, facility_id: uuid.UUID
) -> Facility:
    """The facility, or 404.

    404 and not 403, consistently with every other scoped lookup in this
    codebase: confirming that a facility exists in a district the caller does
    not administer is itself the disclosure.
    """
    facility = db.get(Facility, facility_id)
    if facility is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such facility.")
    allowed = scope_facility_ids(db, principal)
    if allowed is not None and facility_id not in allowed:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such facility.")
    return facility


@router.post(
    "/enrollment/codes", response_model=MintedCode, status_code=status.HTTP_201_CREATED
)
def mint_code(
    payload: MintRequest,
    request: Request,
    principal: CurrentPrincipal,
    db: DbSession,
) -> MintedCode:
    """Issue a code for one facility in the caller's scope."""
    if not principal.has(Permission.ENROLL_FACILITY):
        raise HTTPException(
            status.HTTP_403_FORBIDDEN, "Issuing enrollment codes needs facility:enroll."
        )

    facility = facility_in_issuing_scope(db, principal, payload.facility_id)
    settings = get_settings()
    now = datetime.now(UTC)

    plaintext = enrollment.mint()
    normalised = enrollment.normalise(plaintext)
    if normalised is None:  # pragma: no cover - our own generator; this is a bug
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR, "Could not generate an enrollment code."
        )

    code = FacilityEnrollmentCode(
        facility_id=facility.id,
        code_hash=enrollment.fingerprint(normalised),
        code_hint=enrollment.hint(normalised),
        label=payload.label.strip(),
        issued_by_id=principal.user_id,
        issued_by_label=principal.label,
        expires_at=now + timedelta(days=settings.enrollment_code_ttl_days),
        max_redemptions=payload.max_redemptions,
    )
    db.add(code)
    db.flush()

    source_ip, user_agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.ENROLLMENT_CODE_ISSUED,
        entity="facility_enrollment_code",
        entity_id=code.id,
        principal=principal,
        after={
            "facility_code": facility.code,
            "code_hint": code.code_hint,
            "expires_at": code.expires_at.isoformat(),
            "max_redemptions": code.max_redemptions,
        },
        source_ip=source_ip,
        user_agent=user_agent,
        note=payload.label.strip(),
    )
    db.commit()
    db.refresh(code)

    return MintedCode(code=plaintext, summary=summarise(code, now))


@router.get("/enrollment/codes", response_model=list[EnrollmentCodeSummary])
def list_codes(
    principal: CurrentPrincipal,
    db: DbSession,
    facility_id: uuid.UUID | None = None,
    include_spent: bool = False,
) -> list[EnrollmentCodeSummary]:
    """Codes for facilities in the caller's scope, newest first."""
    if not principal.has(Permission.ENROLL_FACILITY):
        raise HTTPException(
            status.HTTP_403_FORBIDDEN, "Reading enrollment codes needs facility:enroll."
        )

    now = datetime.now(UTC)
    query = (
        select(FacilityEnrollmentCode)
        .join(Facility, FacilityEnrollmentCode.facility_id == Facility.id)
        .order_by(FacilityEnrollmentCode.created_at.desc())
    )

    allowed = scope_facility_ids(db, principal)
    if allowed is not None:
        if not allowed:
            return []
        query = query.where(FacilityEnrollmentCode.facility_id.in_(allowed))
    if facility_id is not None:
        facility_in_issuing_scope(db, principal, facility_id)
        query = query.where(FacilityEnrollmentCode.facility_id == facility_id)

    rows = list(db.scalars(query).unique().all())
    summaries = [summarise(code, now) for code in rows]
    if include_spent:
        return summaries
    return [summary for summary in summaries if summary.state == "outstanding"]


class RevokeRequest(BaseModel):
    reason: str = Field(min_length=3, max_length=512)


@router.post("/enrollment/codes/{code_id}/revoke", response_model=EnrollmentCodeSummary)
def revoke_code(
    code_id: uuid.UUID,
    payload: RevokeRequest,
    request: Request,
    principal: CurrentPrincipal,
    db: DbSession,
) -> EnrollmentCodeSummary:
    """Stop a code working, with a stated reason."""
    if not principal.has(Permission.ENROLL_FACILITY):
        raise HTTPException(
            status.HTTP_403_FORBIDDEN, "Revoking enrollment codes needs facility:enroll."
        )

    code = db.get(FacilityEnrollmentCode, code_id)
    if code is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No such enrollment code.")
    facility_in_issuing_scope(db, principal, code.facility_id)

    now = datetime.now(UTC)
    if code.revoked_at is None:
        code.revoked_at = now
        code.revoked_reason = payload.reason.strip()
        source_ip, user_agent = client_context(request)
        audit.record(
            db,
            action=AuditAction.ENROLLMENT_CODE_REVOKED,
            entity="facility_enrollment_code",
            entity_id=code.id,
            principal=principal,
            before={"code_hint": code.code_hint, "redemption_count": code.redemption_count},
            source_ip=source_ip,
            user_agent=user_agent,
            note=payload.reason.strip(),
        )
        db.commit()
        db.refresh(code)

    return summarise(code, now)


# ---------------------------------------------------------------------------
# Redemption — unauthenticated, by necessity
# ---------------------------------------------------------------------------


class RedeemRequest(BaseModel):
    #: Taken as typed. ``enrollment.normalise`` handles the grouping, the case,
    #: the prefix and the four character confusions; bounds here are only to
    #: stop an unbounded body reaching the parser.
    code: str = Field(min_length=10, max_length=64)


class RedeemedFacility(BaseModel):
    code: str
    name: str
    district: str
    region: str


class RedeemResponse(BaseModel):
    """Everything a fresh installation needs, and nothing that signs it in.

    There is no token here, and that is the design rather than an omission. The
    machine now knows which laboratory it is and where the service lives; the
    person in front of it still signs in with their own account, which is the
    only thing that should ever produce a session.
    """

    facility: RedeemedFacility
    deployment: DeploymentDocument


#: Deliberately the same message for every failure. "Expired", "already used"
#: and "no such code" are three different disclosures to somebody guessing, and
#: the laboratory's remedy is identical in all three: ask for another code.
#: The audit trail records which it actually was.
REFUSED = "That code is not usable. Ask your regional or district AMR administrator for a new one."


@router.post("/enrollment/redeem", response_model=RedeemResponse)
def redeem(
    payload: RedeemRequest,
    request: Request,
    db: DbSession,
) -> RedeemResponse:
    """Exchange a code for a facility identity and this deployment's addresses."""
    source_ip, user_agent = client_context(request)
    now = datetime.now(UTC)

    normalised = enrollment.normalise(payload.code)
    if normalised is None:
        # Not even the right shape. Nothing was looked up, so there is nothing
        # to audit against a facility — and auditing every malformed string
        # would turn the trail into a log of typing mistakes.
        raise HTTPException(status.HTTP_400_BAD_REQUEST, REFUSED)

    code = db.scalar(
        select(FacilityEnrollmentCode).where(
            FacilityEnrollmentCode.code_hash == enrollment.fingerprint(normalised)
        )
    )
    if code is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, REFUSED)

    if not code.is_redeemable(now):
        # A real code presented after it stopped working. Worth a line in the
        # trail: it is either a laboratory working from a stale email, or
        # somebody trying a code they should not have.
        audit.record(
            db,
            action=AuditAction.ENROLLMENT_CODE_REFUSED,
            entity="facility_enrollment_code",
            entity_id=code.id,
            actor_label="unauthenticated enrollment",
            before={
                "code_hint": code.code_hint,
                "revoked": code.revoked_at is not None,
                "expired": code.expires_at <= now,
                "redemption_count": code.redemption_count,
                "max_redemptions": code.max_redemptions,
            },
            source_ip=source_ip,
            user_agent=user_agent,
        )
        db.commit()
        raise HTTPException(status.HTTP_400_BAD_REQUEST, REFUSED)

    facility = code.facility
    district = db.get(District, facility.district_id)
    region = db.get(RegionalBlock, district.regional_block_id) if district else None

    code.redemption_count += 1
    code.last_redeemed_at = now
    audit.record(
        db,
        action=AuditAction.ENROLLMENT_CODE_REDEEMED,
        entity="facility_enrollment_code",
        entity_id=code.id,
        actor_label="unauthenticated enrollment",
        after={
            "facility_code": facility.code,
            "code_hint": code.code_hint,
            "redemption_count": code.redemption_count,
        },
        source_ip=source_ip,
        user_agent=user_agent,
    )
    db.commit()

    return RedeemResponse(
        facility=RedeemedFacility(
            code=facility.code,
            name=facility.name,
            district=district.name if district else "",
            region=region.name if region else "",
        ),
        deployment=deployment_document(request),
    )
