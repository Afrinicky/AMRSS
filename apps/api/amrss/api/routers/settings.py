"""Platform settings: the values an administrator changes without a deployment.

Two things are configured here and they are gated differently, for the same
reason in both cases: **a national map has to be readable across regions.**

The colour bands and the alert phenotypes are national — superadmin only. If
one region coloured its pins amber at 20% and another at 35%, the map would
still render, and it would be a lie: two facilities drawn the same colour would
mean different things, and nobody looking at it could tell. That is worse than
a map nobody can tune, so the tuning is national.

The watch list is the same judgement applied to organisms. Which organisms the
programme treats as being of public health importance decides which pins turn
red on sight, so it is one list for the country, held by national authority.

The *scope* machinery is in the store from the start — a setting row can be
narrowed to one block — but nothing here writes a block-scoped row. That is a
deliberate "not yet" rather than an oversight: relaxing it later is a UI change
and a permission change, not a migration.
"""

import uuid
from typing import Any

from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select

from amrss import audit, platform_settings
from amrss.api.deps import CurrentPrincipal, DbSession, NationalPrincipal, client_context
from amrss.audit import AuditAction
from amrss.models import CanonicalOrganism
from amrss.security.permissions import Permission

router = APIRouter(prefix="/settings", tags=["settings"])


# ---------------------------------------------------------------------------
# Values
# ---------------------------------------------------------------------------


class SettingValue(BaseModel):
    key: str
    label: str
    description: str
    #: The value in force, which is the shipped default until somebody changes it.
    value: dict[str, Any]
    #: Whether anybody has changed it, so the console can say "default" rather
    #: than presenting a shipped guess as a decision somebody made.
    is_default: bool
    updated_by: str | None
    updated_at: str | None


class SettingsResponse(BaseModel):
    settings: list[SettingValue]
    #: Whether this caller may change them. Read is broader than write: a
    #: regional administrator should be able to see the thresholds their map is
    #: drawn with, and must not be able to move them.
    can_edit: bool


def _summarise(db: DbSession) -> list[SettingValue]:
    from amrss.models import PlatformSetting

    stored = {
        row.key: row
        for row in db.scalars(
            select(PlatformSetting).where(PlatformSetting.regional_block_id.is_(None))
        )
    }
    summaries = []
    for key, setting in platform_settings.REGISTRY.items():
        row = stored.get(key)
        summaries.append(
            SettingValue(
                key=key,
                label=setting.label,
                description=setting.description,
                value=platform_settings.resolve(db, key),
                is_default=row is None,
                updated_by=row.updated_by_label if row else None,
                updated_at=row.updated_at.isoformat() if row else None,
            )
        )
    return summaries


@router.get("", response_model=SettingsResponse)
def read_settings(db: DbSession, principal: CurrentPrincipal) -> SettingsResponse:
    """What the map is drawn with.

    Readable by anyone who may read surveillance at all, because the bands are
    the legend: a user looking at an amber pin needs to know amber starts at
    20%, and hiding that behind an administrative permission would make the
    colours unreadable for exactly the people the map is for.
    """
    return SettingsResponse(settings=_summarise(db), can_edit=principal.is_national)


# ---------------------------------------------------------------------------
# The watch list
# ---------------------------------------------------------------------------


class WatchedOrganism(BaseModel):
    id: uuid.UUID
    code: str
    name: str
    kingdom: str
    #: Whether the programme watches it. The editable decision.
    is_watched: bool
    #: Which published priority group it sits in, and which list says so.
    #: Reference, not a decision — an administrator cannot untick a fact.
    tier: str | None
    source: str | None


class WatchListResponse(BaseModel):
    organisms: list[WatchedOrganism]
    can_edit: bool


def _watch_list(db: DbSession, can_edit: bool) -> WatchListResponse:
    #: Critical first, then high, medium, and the unlisted. Alphabetical
    #: within a tier. An administrator scanning for something to remove should
    #: meet the hardest decisions first rather than finding them scattered
    #: through an alphabetical list of forty-six.
    order = {"critical": 0, "high": 1, "medium": 2}
    organisms = sorted(
        db.scalars(select(CanonicalOrganism).where(CanonicalOrganism.is_active)),
        key=lambda o: (order.get(o.surveillance_tier or "", 3), o.name.lower()),
    )
    return WatchListResponse(
        organisms=[
            WatchedOrganism(
                id=o.id,
                code=o.code,
                name=o.name,
                kingdom=o.kingdom.value,
                is_watched=o.is_organism_of_special_importance,
                tier=o.surveillance_tier,
                source=o.surveillance_source,
            )
            for o in organisms
        ],
        can_edit=can_edit,
    )


@router.get("/watch-list", response_model=WatchListResponse)
def read_watch_list(db: DbSession, principal: CurrentPrincipal) -> WatchListResponse:
    return _watch_list(db, principal.has(Permission.CONFIGURE_ALERTS) and principal.is_national)


class WatchListUpdate(BaseModel):
    """The organisms the programme watches, as a whole list.

    The whole list rather than one organism at a time, because the question an
    administrator is answering is "what are we watching", not "should we add
    this one". Sending the whole set also makes a concurrent edit visible —
    two people editing from stale screens produce two different lists, and the
    last writer's is the one that stands, which is at least a state somebody
    chose.
    """

    organism_ids: list[uuid.UUID] = Field(default_factory=list)


@router.put("/watch-list", response_model=WatchListResponse)
def write_watch_list(
    request: Request,
    db: DbSession,
    principal: NationalPrincipal,
    payload: WatchListUpdate,
) -> WatchListResponse:
    """Replace the watch list.

    National authority, and additionally ``alert:configure``: the list drives
    below-threshold alerting (SDD 5.2) as well as the map, so changing it
    changes who gets told about a single isolate.
    """
    if not principal.has(Permission.CONFIGURE_ALERTS):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Requires permission: alert:configure",
        )

    wanted = set(payload.organism_ids)
    organisms = list(db.scalars(select(CanonicalOrganism)))
    known = {o.id for o in organisms}
    unknown = wanted - known
    if unknown:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"{len(unknown)} of those organisms are not in the dictionary.",
        )

    added: list[str] = []
    removed: list[str] = []
    for organism in organisms:
        should_watch = organism.id in wanted
        if should_watch == organism.is_organism_of_special_importance:
            continue
        (added if should_watch else removed).append(organism.code)
        organism.is_organism_of_special_importance = should_watch

    if added or removed:
        ip, agent = client_context(request)
        audit.record(
            db,
            action=AuditAction.ALERT_LIST_CONFIGURED,
            entity="canonical_organism",
            entity_id=None,
            principal=principal,
            before={"removed": sorted(removed)},
            after={"added": sorted(added)},
            source_ip=ip,
            user_agent=agent,
            note=f"Watch list: {len(added)} added, {len(removed)} removed",
        )
    db.commit()
    return _watch_list(db, can_edit=True)


# ---------------------------------------------------------------------------
# Changing a value
# ---------------------------------------------------------------------------
#
# Declared last, and that is load-bearing. `/settings/{key}` matches any single
# path segment, so declared above `/settings/watch-list` it would swallow it —
# and the failure is quiet: the watch-list PUT would arrive here as a setting
# named "watch-list" and come back 422 "there is no setting called that",
# which reads like a client bug rather than a routing one.


class SettingUpdate(BaseModel):
    value: dict[str, Any]


@router.put("/{key}", response_model=SettingsResponse)
def write_setting(
    request: Request,
    db: DbSession,
    principal: NationalPrincipal,
    key: str,
    payload: SettingUpdate,
) -> SettingsResponse:
    try:
        before, after = platform_settings.save(
            db,
            key,
            payload.value,
            actor_id=principal.user_id,
            actor_label=principal.label,
        )
    except platform_settings.InvalidSettingError as error:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(error)
        ) from error

    ip, agent = client_context(request)
    audit.record(
        db,
        action=AuditAction.SETTING_CHANGED,
        entity="platform_setting",
        entity_id=None,
        principal=principal,
        before=before,
        after=after,
        source_ip=ip,
        user_agent=agent,
        note=f"Setting {key} changed",
    )
    db.commit()
    return SettingsResponse(settings=_summarise(db), can_edit=True)
