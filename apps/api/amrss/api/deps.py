from collections.abc import Callable
from datetime import UTC, datetime
from typing import Annotated

from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from amrss.db import get_db
from amrss.models import AppUser
from amrss.security.permissions import Permission
from amrss.security.scope import Principal, principal_from_user
from amrss.security.tokens import TokenError, decode_token

_bearer = HTTPBearer(auto_error=False)

DbSession = Annotated[Session, Depends(get_db)]


def current_principal(
    db: DbSession,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
) -> Principal:
    if credentials is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required",
            headers={"WWW-Authenticate": "Bearer"},
        )
    try:
        user_id = decode_token(credentials.credentials, "access")
    except TokenError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=str(exc),
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc

    # Role and scope are read fresh rather than trusted from the token, so a
    # deactivation or role change takes effect on the next request rather than
    # at token expiry.
    user = db.get(AppUser, user_id)
    if user is None or not user.is_active:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Account is inactive")
    if user.locked_until is not None and user.locked_until > datetime.now(UTC):
        raise HTTPException(status_code=status.HTTP_423_LOCKED, detail="Account is locked")
    return principal_from_user(user)


CurrentPrincipal = Annotated[Principal, Depends(current_principal)]


def requires(*permissions: Permission) -> Callable[[Principal], Principal]:
    """Endpoint guard. All listed permissions must be held.

    Endpoints declare permissions, never roles — see amrss.security.permissions.
    """

    def guard(principal: CurrentPrincipal) -> Principal:
        missing = [p for p in permissions if not principal.has(p)]
        if missing:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Requires permission: {', '.join(missing)}",
            )
        return principal

    return guard


def requires_any(*permissions: Permission) -> Callable[[Principal], Principal]:
    """Endpoint guard where several different authorities legitimately reach
    the same reference data.

    ``requires`` takes the intersection, which is right for an action: doing a
    thing usually needs every permission that governs it. Listing the
    geography you are allowed to act in is the other shape — a regional
    administrator reads the district list because it runs the block, and a
    district administrator reads it because it enrolls laboratories into one
    district, and neither holds the other's permission. Requiring both would
    refuse both.

    The guard only decides *whether* to answer. **What** is returned is still
    narrowed by scope resolution in the endpoint, which is the half that stops
    a district administrator reading the districts beside it.
    """

    def guard(principal: CurrentPrincipal) -> Principal:
        if not any(principal.has(permission) for permission in permissions):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Requires one of: {', '.join(permissions)}",
            )
        return principal

    return guard


def national_only(principal: CurrentPrincipal) -> Principal:
    """Endpoint guard for the acts and views that belong to national authority.

    A permission cannot express this. A regional administrator holds
    ``block:manage`` — it administers its own block — so a national view gated
    on that permission would show one region's administrator every region's
    figures. What distinguishes national authority is the absence of a boundary,
    which is a property of the scope and not of the permission set.

    403 rather than 404, unlike the scope guards elsewhere: this discloses
    nothing about any particular region, only that the caller is not national,
    which they already know.
    """
    if not principal.is_national:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This view belongs to national authority.",
        )
    return principal


NationalPrincipal = Annotated[Principal, Depends(national_only)]


def client_context(request: Request) -> tuple[str | None, str | None]:
    """Source IP and user agent for the audit trail."""
    forwarded = request.headers.get("x-forwarded-for")
    ip = (
        forwarded.split(",")[0].strip()
        if forwarded
        else (request.client.host if request.client else None)
    )
    return ip, request.headers.get("user-agent")


ClientContext = Annotated[tuple[str | None, str | None], Depends(client_context)]
