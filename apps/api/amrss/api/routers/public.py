"""The public, unauthenticated surveillance API.

This is the half of the platform anyone may read: the regional aggregate that a
national AMR report publishes anyway — percent-susceptible by organism and
agent, with small numbers suppressed. It covers the whole accumulated record
unless a period is asked for, and every contributing laboratory counts towards it
(QC/EQA status is compliance, not eligibility — SDD 6.6). It exists so the public
dashboard can be read without a login, and it is served uncached: the figures
here follow the methodology in force at the moment of the request.

Two things make it safe to leave open, and both are structural rather than
promised:

* Every endpoint builds its scope with ``public_regional_scope``, which takes no
  facility or district parameter. There is no query string that makes a public
  request return one laboratory's numbers — the shape of the call forbids it.
* Each endpoint calls the very same response builder the signed-in regional view
  uses. The public figure is not a re-implementation that might round or suppress
  differently; it is the authenticated regional aggregate, reached by a caller
  who was never granted anything finer.

Anything that identifies a facility — the coverage roster, facility comparison,
a single laboratory's unsuppressed data — is deliberately absent here and lives
only behind the console's login.
"""

import uuid
from datetime import date

from fastapi import APIRouter, Depends, HTTPException, Response, status

from amrss.analytics import trends
from amrss.api.deps import DbSession
from amrss.api.empiric_sites import (
    InfectionSitesResponse,
    list_infection_sites,
    resolve_site,
)
from amrss.api.routers.surveillance import (
    AgeBandQuery,
    AntibiogramResponse,
    AntibioticExplorerResponse,
    EmpiricResponse,
    OrganismExplorerResponse,
    ReferenceResponse,
    SpecimenExplorerResponse,
    TrendResponse,
    antibiogram_response,
    antibiotic_explorer_response,
    empiric_response,
    organism_explorer_response,
    reference_response,
    specimen_explorer_response,
    trend_response,
)
from amrss.api.scope_resolution import public_regional_scope
from amrss.models.enums import CareSetting, OrganismKingdom


def _realtime(response: Response) -> None:
    """Forbid every cache between here and the reader from holding this answer.

    This is a surveillance platform, not a published report. A superadmin who
    raises the reporting threshold, or a laboratory whose upload is accepted,
    changes every figure below at once, and the public pages have to show that
    change on the next visit rather than at the end of a cache window. Nothing
    here is pre-computed — each request resolves the methodology in force now and
    recomputes from the isolates — so the only thing that could make a public
    figure stale is a copy held somewhere in front of it. These directives say
    there is to be no such copy: ``no-store`` for the browser and any proxy,
    ``no-cache`` and ``must-revalidate`` for anything that stores regardless, and
    ``s-maxage=0`` for the CDN that reads only the shared directive.

    The cost is accepted deliberately. A public visitor arriving while a free-tier
    instance is asleep now waits out the cold start instead of being served the
    previous answer from the edge, and the page's unavailable state covers the
    case where that wait runs out. A figure that contradicts the threshold shown
    beside it is the worse failure.
    """
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, s-maxage=0"


router = APIRouter(prefix="/public", tags=["public"], dependencies=[Depends(_realtime)])


@router.get("/antibiogram", response_model=AntibiogramResponse)
def public_antibiogram(
    db: DbSession,
    care_setting: CareSetting | None = None,
    age_band: AgeBandQuery = None,
    organism_kingdom: OrganismKingdom | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> AntibiogramResponse:
    scope = public_regional_scope(
        db,
        care_setting=care_setting,
        age_bands=age_band,
        organism_kingdom=organism_kingdom,
        date_from=date_from,
        date_to=date_to,
    )
    return antibiogram_response(db, scope)


@router.get("/antibiotics", response_model=AntibioticExplorerResponse)
def public_antibiotics(
    db: DbSession,
    care_setting: CareSetting | None = None,
    age_band: AgeBandQuery = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> AntibioticExplorerResponse:
    scope = public_regional_scope(
        db,
        care_setting=care_setting,
        age_bands=age_band,
        date_from=date_from,
        date_to=date_to,
    )
    return antibiotic_explorer_response(db, scope)


@router.get("/organisms", response_model=OrganismExplorerResponse)
def public_organisms(
    db: DbSession,
    care_setting: CareSetting | None = None,
    age_band: AgeBandQuery = None,
    organism_kingdom: OrganismKingdom | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> OrganismExplorerResponse:
    scope = public_regional_scope(
        db,
        care_setting=care_setting,
        age_bands=age_band,
        organism_kingdom=organism_kingdom,
        date_from=date_from,
        date_to=date_to,
    )
    return organism_explorer_response(db, scope)


@router.get("/specimens", response_model=SpecimenExplorerResponse)
def public_specimens(
    db: DbSession,
    care_setting: CareSetting | None = None,
    age_band: AgeBandQuery = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> SpecimenExplorerResponse:
    scope = public_regional_scope(
        db,
        care_setting=care_setting,
        age_bands=age_band,
        date_from=date_from,
        date_to=date_to,
    )
    return specimen_explorer_response(db, scope)


@router.get("/trend", response_model=TrendResponse)
def public_trend(
    db: DbSession,
    organism_id: uuid.UUID,
    antibiotic_id: uuid.UUID,
    bucket: trends.TimeBucket = trends.TimeBucket.MONTH,
    care_setting: CareSetting | None = None,
    age_band: AgeBandQuery = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> TrendResponse:
    scope = public_regional_scope(
        db,
        care_setting=care_setting,
        age_bands=age_band,
        organism_ids=[organism_id],
        date_from=date_from,
        date_to=date_to,
    )
    return trend_response(
        db, scope, organism_id=organism_id, antibiotic_id=antibiotic_id, bucket=bucket
    )


@router.get("/reference", response_model=ReferenceResponse)
def public_reference(db: DbSession) -> ReferenceResponse:
    return reference_response(db)


@router.get("/empiric/sites", response_model=InfectionSitesResponse)
def public_empiric_sites(db: DbSession) -> InfectionSitesResponse:
    return InfectionSitesResponse(sites=list_infection_sites(db))


@router.get("/empiric", response_model=EmpiricResponse)
def public_empiric(
    db: DbSession,
    site: str,
    care_setting: CareSetting | None = None,
    age_band: AgeBandQuery = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> EmpiricResponse:
    # The empiric evidence for a site is the regional antibiogram over that
    # site's specimens — no facility scope, suppression on, as everywhere public.
    resolved = resolve_site(db, site)
    if resolved is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown infection site")
    scope = public_regional_scope(
        db,
        specimen_type_ids=resolved.specimen_type_ids,
        care_setting=care_setting,
        age_bands=age_band,
        date_from=date_from,
        date_to=date_to,
    )
    return empiric_response(db, scope, site=resolved.site, sterile_site=resolved.sterile_site)
