"""The surveillance map.

Two halves with different failure modes, and the tests are split the same way.

The *colour rule* is pure arithmetic over counts, and it is where a mistake is
quiet: a pin drawn green because a flattering proportion beat the reporting
floor says "this laboratory is fine" to someone who will not go and check the
denominator. Every ordering in ``Place.tone`` is pinned here, including the
orderings that only matter when two rules disagree.

The *scope* is the other half. A map is a picture of other people's
laboratories, so each role's reach is asserted against a live database rather
than reasoned about — and the assertions are written as "this role must not see
X", because a scope bug widens silently and no figure on the screen looks
wrong when it happens.
"""

import os
import uuid
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from amrss.analytics import mapping
from amrss.analytics.phenotype import OrganismInfo
from amrss.analytics.records import IsolateRecord
from amrss.models.enums import AgeBand, CareSetting, OrganismKingdom, Sex, SirResult

DATABASE_URL = os.environ.get("AMRSS_DATABASE_URL")

BANDS = mapping.Bands(amber_at=20.0, red_at=40.0, minimum_isolates=30)


# ---------------------------------------------------------------------------
# What colour a place is drawn in
# ---------------------------------------------------------------------------


def place(**overrides: object) -> mapping.Place:
    defaults: dict[str, object] = {
        "isolate_count": 100,
        "interpretable": 1000,
        "non_susceptible": 100,
    }
    return mapping.Place(**{**defaults, **overrides})  # type: ignore[arg-type]


def test_the_bands_are_inclusive_at_their_lower_edge() -> None:
    """Exactly 20% is amber and exactly 40% is red. A setting of "amber from
    20" that left 20 green would make the number on the settings screen mean
    something other than what it says."""
    assert place(interpretable=1000, non_susceptible=199).tone(BANDS) == mapping.GREEN
    assert place(interpretable=1000, non_susceptible=200).tone(BANDS) == mapping.AMBER
    assert place(interpretable=1000, non_susceptible=399).tone(BANDS) == mapping.AMBER
    assert place(interpretable=1000, non_susceptible=400).tone(BANDS) == mapping.RED


def test_a_place_below_the_reporting_floor_is_grey_and_never_green() -> None:
    """The dangerous direction. A laboratory with four isolates, none of them
    resistant, computes 0% — and a green dot is a claim of good news that the
    denominator cannot support."""
    thin = place(isolate_count=4, interpretable=40, non_susceptible=0)
    assert thin.resistant_percent == 0.0
    assert thin.tone(BANDS) == mapping.QUIET


def test_the_floor_counts_isolates_not_susceptibility_results() -> None:
    """One isolate with a forty-agent panel is one isolate. Counting results
    would let a single specimen clear a threshold meant to mean "enough
    patients"."""
    assert place(isolate_count=1, interpretable=40, non_susceptible=20).tone(BANDS) == mapping.QUIET


def test_a_place_that_reported_nothing_is_grey() -> None:
    assert mapping.Place().tone(BANDS) == mapping.QUIET
    assert mapping.Place().resistant_percent is None


def test_an_alert_beats_the_proportion_however_low_it_is() -> None:
    """One carbapenem-resistant isolate is a finding. Four hundred susceptible
    results alongside it do not dilute it, and the arithmetic must not be
    allowed to argue otherwise."""
    alerting = place(interpretable=1000, non_susceptible=0)
    alerting.alerts["CRE_SCREEN"] = mapping.Alert("CRE_SCREEN", "CRE", 1)
    assert alerting.resistant_percent == 0.0
    assert alerting.tone(BANDS) == mapping.RED


def test_an_alert_beats_the_reporting_floor_too() -> None:
    """A thin laboratory is grey because its *proportion* is noise. Its alert
    is not a proportion — it is one observed isolate, and the count it sits in
    does not make it less observed."""
    thin = place(isolate_count=2, interpretable=10, non_susceptible=0)
    thin.alerts["MRSA_SCREEN"] = mapping.Alert("MRSA_SCREEN", "MRSA", 1)
    assert thin.tone(BANDS) == mapping.RED


def test_the_bands_are_read_from_the_argument_not_from_a_constant() -> None:
    """The whole reason the setting exists. A programme that moves red to 25%
    must get a different map from the same data."""
    strict = mapping.Bands(amber_at=10.0, red_at=25.0, minimum_isolates=30)
    moderate = place(interpretable=1000, non_susceptible=300)
    assert moderate.tone(BANDS) == mapping.AMBER
    assert moderate.tone(strict) == mapping.RED


def test_the_minimum_isolate_count_is_read_from_the_setting_too() -> None:
    thin = place(isolate_count=10, interpretable=100, non_susceptible=50)
    assert thin.tone(BANDS) == mapping.QUIET
    assert thin.tone(mapping.Bands(20.0, 40.0, minimum_isolates=5)) == mapping.RED


# ---------------------------------------------------------------------------
# Rolling facilities up into districts and regions
# ---------------------------------------------------------------------------


def test_absorbing_sums_the_counts_rather_than_averaging_the_percentages() -> None:
    """A district of a large laboratory at 10% and a tiny one at 90% is near
    10%, not 50%. Averaging percentages is the classic way to let a handful of
    isolates outvote a thousand."""
    district = mapping.Place()
    district.absorb(place(isolate_count=1000, interpretable=10_000, non_susceptible=1_000))
    district.absorb(place(isolate_count=10, interpretable=100, non_susceptible=90))
    assert district.resistant_percent == pytest.approx(10.8, abs=0.05)


def test_the_reporting_floor_applies_again_to_the_rolled_up_total() -> None:
    """Five laboratories of eight isolates each clear thirty between them, and
    the district is then reportable even though no single laboratory is. That
    is the intended behaviour: the floor protects a *denominator*, and the
    district's denominator is the sum."""
    district = mapping.Place()
    for _ in range(5):
        district.absorb(place(isolate_count=8, interpretable=80, non_susceptible=40))
    assert district.isolate_count == 40
    assert district.tone(BANDS) == mapping.RED

    smaller = mapping.Place()
    for _ in range(3):
        smaller.absorb(place(isolate_count=8, interpretable=80, non_susceptible=40))
    assert smaller.tone(BANDS) == mapping.QUIET


def test_absorbing_keeps_the_facility_counts_apart_from_the_isolate_counts() -> None:
    district = mapping.Place()
    district.absorb(place(reporting_facilities=1, total_facilities=1))
    district.absorb(mapping.Place(reporting_facilities=0, total_facilities=1))
    assert (district.reporting_facilities, district.total_facilities) == (1, 2)


def test_absorbing_merges_alerts_by_code_and_adds_their_counts() -> None:
    district = mapping.Place()
    first = place()
    first.alerts["ESBL_SCREEN"] = mapping.Alert("ESBL_SCREEN", "ESBL", 3, ("Escherichia coli",))
    second = place()
    second.alerts["ESBL_SCREEN"] = mapping.Alert(
        "ESBL_SCREEN", "ESBL", 2, ("Klebsiella pneumoniae",)
    )
    second.alerts["MRSA_SCREEN"] = mapping.Alert(
        "MRSA_SCREEN", "MRSA", 1, ("Staphylococcus aureus",)
    )
    district.absorb(first)
    district.absorb(second)

    assert district.alerts["ESBL_SCREEN"].count == 5
    assert district.alerts["ESBL_SCREEN"].organisms == (
        "Escherichia coli",
        "Klebsiella pneumoniae",
    )
    assert set(district.alerts) == {"ESBL_SCREEN", "MRSA_SCREEN"}


def test_absorbing_keeps_the_most_recent_upload_not_the_last_one_seen() -> None:
    older = datetime(2026, 1, 1, tzinfo=UTC)
    newer = datetime(2026, 6, 1, tzinfo=UTC)
    district = mapping.Place()
    district.absorb(mapping.Place(last_upload_at=newer))
    district.absorb(mapping.Place(last_upload_at=older))
    assert district.last_upload_at == newer


def test_a_district_is_syncing_when_any_one_of_its_laboratories_is() -> None:
    district = mapping.Place()
    district.absorb(mapping.Place(is_syncing=False))
    district.absorb(mapping.Place(is_syncing=True))
    assert district.is_syncing is True


def test_alerts_are_ordered_by_weight_so_the_hover_card_leads_with_the_worst() -> None:
    busy = mapping.Place()
    busy.alerts = {
        "A": mapping.Alert("A", "Aardvark", 1),
        "B": mapping.Alert("B", "Beetle", 9),
        "C": mapping.Alert("C", "Cricket", 9),
    }
    assert [a.label for a in busy.alert_list] == ["Beetle", "Cricket", "Aardvark"]


# ---------------------------------------------------------------------------
# Counting a facility's isolates
# ---------------------------------------------------------------------------


def isolate(facility_id: uuid.UUID, results: list[SirResult], organism_id: uuid.UUID | None = None):
    return IsolateRecord(
        id=uuid.uuid4(),
        facility_id=facility_id,
        district_id=uuid.uuid4(),
        specimen_date=date.today(),
        organism_id=organism_id or uuid.uuid4(),
        organism_kingdom=OrganismKingdom.BACTERIA,
        specimen_type_id=uuid.uuid4(),
        care_setting=CareSetting.INPATIENT,
        age_band=AgeBand.FROM_15_TO_44,
        sex=Sex.FEMALE,
        patient_linkage_key=b"k",
        results={uuid.uuid4(): value for value in results},
    )


def test_non_susceptible_counts_both_r_and_ns_but_not_intermediate() -> None:
    """Mirrors ``SusceptibilitySummary.resistant_percent`` exactly. A map that
    counted I as resistant would disagree with every antibiogram behind it."""
    facility = uuid.uuid4()
    places = mapping.summarise_facilities(
        [
            isolate(
                facility,
                [
                    SirResult.SUSCEPTIBLE,
                    SirResult.INTERMEDIATE,
                    SirResult.RESISTANT,
                    SirResult.NON_SUSCEPTIBLE,
                ],
            )
        ]
    )
    assert places[facility].interpretable == 4
    assert places[facility].non_susceptible == 2
    assert places[facility].resistant_percent == 50.0


def test_results_awaiting_a_breakpoint_leave_the_denominator_alone() -> None:
    """A measurement with no interpretation is a gap, not a susceptible
    result. Counting it either way would move the colour."""
    facility = uuid.uuid4()
    places = mapping.summarise_facilities(
        [isolate(facility, [SirResult.RESISTANT, SirResult.PENDING_INTERPRETATION])]
    )
    assert places[facility].interpretable == 1
    assert places[facility].resistant_percent == 100.0


def test_an_isolate_with_no_panel_still_counts_towards_the_reporting_floor() -> None:
    """It is an isolate the laboratory reported. Excluding it would let a
    laboratory that uploads identifications without susceptibilities look
    thinner than it is."""
    facility = uuid.uuid4()
    places = mapping.summarise_facilities([isolate(facility, [])])
    assert places[facility].isolate_count == 1
    assert places[facility].interpretable == 0
    assert places[facility].tone(BANDS) == mapping.QUIET


# ---------------------------------------------------------------------------
# When a laboratory is shown as delivering
# ---------------------------------------------------------------------------


def test_a_staged_batch_means_syncing_whatever_the_clock_says() -> None:
    assert mapping.is_syncing(staged_batches=1, last_accepted_at=None) is True


def test_an_acceptance_inside_the_window_means_syncing_and_outside_it_does_not() -> None:
    now = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)
    inside = now - mapping.SYNC_WINDOW + timedelta(seconds=1)
    outside = now - mapping.SYNC_WINDOW - timedelta(seconds=1)
    assert mapping.is_syncing(staged_batches=0, last_accepted_at=inside, now=now) is True
    assert mapping.is_syncing(staged_batches=0, last_accepted_at=outside, now=now) is False


def test_a_laboratory_that_never_uploaded_is_not_syncing() -> None:
    assert mapping.is_syncing(staged_batches=0, last_accepted_at=None) is False


def test_a_naive_timestamp_is_read_as_utc_rather_than_raising() -> None:
    """Postgres hands back an aware value, but a fixture or a sqlite run may
    not, and a TypeError deep in a map request is a poor way to find out."""
    now = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)
    naive = datetime(2026, 6, 1, 11, 55)
    assert mapping.is_syncing(staged_batches=0, last_accepted_at=naive, now=now) is True


# ---------------------------------------------------------------------------
# What counts as an alert
# ---------------------------------------------------------------------------

MRSA_RULE = {
    "code": "MRSA_SCREEN",
    "label": "MRSA phenotype (screening-level)",
    "organism_codes": ["SAU"],
    "any_resistant": ["FOX"],
    "basis": "Cefoxitin-resistant Staphylococcus aureus.",
}

SAU = uuid.uuid4()
FOX = uuid.uuid4()
ORGANISMS = {
    SAU: OrganismInfo(id=SAU, code="SAU", is_enterobacterales=False, genus="Staphylococcus")
}
CODES = {FOX: "FOX"}


def staph(facility_id: uuid.UUID, result: SirResult) -> IsolateRecord:
    return replace(isolate(facility_id, [], organism_id=SAU), results={FOX: result})


def test_an_alert_needs_both_the_phenotype_and_a_watched_organism() -> None:
    """The conjunction is the design. Either half alone fires on most of the
    country: the watch list holds Escherichia coli, and the phenotypes fire on
    organisms a programme may have decided not to follow."""
    facility = uuid.uuid4()
    resistant = [staph(facility, SirResult.RESISTANT)]

    both = mapping.alert_overlay(
        resistant, [MRSA_RULE], ORGANISMS, CODES, ["MRSA_SCREEN"], {SAU: "Staphylococcus aureus"}
    )
    assert both[facility]["MRSA_SCREEN"].count == 1

    # The phenotype fires, but the programme does not watch this organism.
    none_watched = mapping.alert_overlay(
        resistant, [MRSA_RULE], ORGANISMS, CODES, ["MRSA_SCREEN"], {}
    )
    assert none_watched == {}

    # The organism is watched, but nothing resistant was reported in it.
    susceptible = [staph(facility, SirResult.SUSCEPTIBLE)]
    assert (
        mapping.alert_overlay(
            susceptible,
            [MRSA_RULE],
            ORGANISMS,
            CODES,
            ["MRSA_SCREEN"],
            {SAU: "Staphylococcus aureus"},
        )
        == {}
    )


def test_turning_a_phenotype_off_in_settings_removes_its_alerts() -> None:
    facility = uuid.uuid4()
    records = [staph(facility, SirResult.RESISTANT)]
    assert (
        mapping.alert_overlay(
            records, [MRSA_RULE], ORGANISMS, CODES, [], {SAU: "Staphylococcus aureus"}
        )
        == {}
    )


def test_an_alert_names_the_organisms_it_was_seen_in() -> None:
    facility = uuid.uuid4()
    records = [staph(facility, SirResult.RESISTANT), staph(facility, SirResult.RESISTANT)]
    found = mapping.alert_overlay(
        records, [MRSA_RULE], ORGANISMS, CODES, ["MRSA_SCREEN"], {SAU: "Staphylococcus aureus"}
    )
    alert = found[facility]["MRSA_SCREEN"]
    assert alert.count == 2
    assert alert.organisms == ("Staphylococcus aureus",)


def test_an_untested_agent_is_not_read_as_a_negative_finding() -> None:
    """A laboratory that stopped testing cefoxitin has not eliminated MRSA, and
    the map must not report that it has."""
    facility = uuid.uuid4()
    untested = [isolate(facility, [], organism_id=SAU)]
    assert (
        mapping.alert_overlay(
            untested, [MRSA_RULE], ORGANISMS, CODES, ["MRSA_SCREEN"], {SAU: "Staphylococcus aureus"}
        )
        == {}
    )


# ---------------------------------------------------------------------------
# What the card behind a pin says
# ---------------------------------------------------------------------------


def dated(facility_id: uuid.UUID, when: date, results: list[SirResult], organism=None):
    return replace(isolate(facility_id, results, organism), specimen_date=when)


def test_the_split_counts_sdd_as_susceptible_and_ns_as_resistant() -> None:
    """The card's bar has to add up to the same population the percentage
    beside it was computed from, or the two contradict each other on one
    card."""
    facility = uuid.uuid4()
    found = mapping.summarise_patterns(
        [
            isolate(
                facility,
                [
                    SirResult.SUSCEPTIBLE,
                    SirResult.SUSCEPTIBLE_DOSE_DEPENDENT,
                    SirResult.INTERMEDIATE,
                    SirResult.RESISTANT,
                    SirResult.NON_SUSCEPTIBLE,
                    SirResult.NOT_INTERPRETABLE,
                ],
            )
        ],
        {},
        minimum_isolates=0,
    )[facility]
    assert (found.susceptible, found.intermediate, found.resistant) == (2, 1, 2)


def test_a_thin_organism_is_withheld_rather_than_drawn_from_noise() -> None:
    """Same floor the pin's colour uses. A bar reading "100% resistant" off two
    results is the one somebody remembers."""
    facility, thin, thick = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    records = [isolate(facility, [SirResult.RESISTANT], thin)]
    records += [isolate(facility, [SirResult.RESISTANT], thick) for _ in range(5)]
    found = mapping.summarise_patterns(records, {thick: "Thick"}, minimum_isolates=5)[facility]
    assert [share.name for share in found.organisms] == ["Thick"]


def test_the_organisms_are_ordered_by_resistance_so_the_card_leads_with_the_worst() -> None:
    facility, mild, severe = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    records = [isolate(facility, [SirResult.SUSCEPTIBLE], mild) for _ in range(4)]
    records += [isolate(facility, [SirResult.RESISTANT], severe) for _ in range(4)]
    found = mapping.summarise_patterns(
        records, {mild: "Mild", severe: "Severe"}, minimum_isolates=1
    )[facility]
    assert [share.name for share in found.organisms] == ["Severe", "Mild"]


def test_the_trend_is_twelve_months_ending_at_the_latest_specimen() -> None:
    """Anchored on the data, not on today: a programme reading last quarter's
    extract would otherwise be shown twelve empty months."""
    facility = uuid.uuid4()
    found = mapping.summarise_patterns(
        [dated(facility, date(2026, 3, 14), [SirResult.RESISTANT])],
        {},
        minimum_isolates=1,
    )[facility]
    assert len(found.trend) == 12
    assert found.trend[-1].month == "2026-03"
    assert found.trend[0].month == "2025-04"
    assert found.trend[-1].resistant_percent == 100.0


def test_a_month_below_the_floor_is_a_gap_and_not_a_zero() -> None:
    """A gap says the month cannot be spoken for. A zero says it was a good
    month, which is a different and unearned claim."""
    facility = uuid.uuid4()
    found = mapping.summarise_patterns(
        [dated(facility, date(2026, 3, 14), [SirResult.SUSCEPTIBLE])],
        {},
        minimum_isolates=30,
    )[facility]
    assert all(point.resistant_percent is None for point in found.trend)
    assert found.trend[-1].interpretable == 1


def test_an_isolate_older_than_the_window_leaves_the_trend_alone() -> None:
    facility = uuid.uuid4()
    found = mapping.summarise_patterns(
        [
            dated(facility, date(2026, 3, 14), [SirResult.RESISTANT]),
            dated(facility, date(2020, 1, 1), [SirResult.RESISTANT]),
        ],
        {},
        minimum_isolates=1,
    )[facility]
    assert sum(point.interpretable for point in found.trend) == 1


# ---------------------------------------------------------------------------
# Who sees which laboratories
# ---------------------------------------------------------------------------


@pytest.fixture
def db() -> Session:
    if not DATABASE_URL:
        pytest.skip("AMRSS_DATABASE_URL is not set; map scope needs a live database")
    engine = create_engine(DATABASE_URL)
    try:
        connection = engine.connect()
    except OperationalError as exc:  # pragma: no cover - environment-dependent
        pytest.skip(f"database unreachable: {exc}")
    transaction = connection.begin()
    session = Session(bind=connection, join_transaction_mode="create_savepoint")
    try:
        yield session
    finally:
        session.close()
        transaction.rollback()
        connection.close()


def principal_for(db: Session, email: str):
    from amrss.models import AppUser
    from amrss.security.scope import principal_from_user

    user = db.scalar(select(AppUser).where(AppUser.email == email))
    if user is None:
        pytest.skip(f"demo account {email} is not loaded")
    return principal_from_user(user)


def map_for(db: Session, email: str):
    from amrss.api.routers.mapview import get_map

    return get_map(db, principal_for(db, email))


def test_the_national_account_sees_every_region_and_may_zoom_out_to_the_country(
    db: Session,
) -> None:
    response = map_for(db, "super.admin@amrss-demo.org")
    assert response.ceiling == "national"
    assert response.home_region_boundary_code is None
    assert len(response.regions) >= 1


def test_a_regional_account_is_pinned_to_its_own_block(db: Session) -> None:
    response = map_for(db, "amr.admin@amrss-demo.org")
    assert response.ceiling == "region"
    assert response.home_region_boundary_code is not None
    assert len(response.regions) == 1


def test_a_district_account_gets_one_district_and_only_its_own_laboratories(
    db: Session,
) -> None:
    from amrss.models import Facility

    response = map_for(db, "district.admin@amrss-demo.org")
    assert response.ceiling == "district"
    assert len(response.districts) == 1
    assert response.home_district_boundary_code == response.districts[0].boundary_code

    district_id = response.districts[0].id
    assert {f.district_id for f in response.facilities} == {district_id}
    # And it is genuinely narrower than the block it sits in.
    in_block = db.scalars(select(Facility.id)).all()
    assert len(response.facilities) < len(in_block)


def test_a_laboratory_account_sees_its_district_and_not_the_region(db: Session) -> None:
    """A scientist's default reach, which is a district and not a bench.

    The map is where that is most visible: they see the laboratories around
    them, which is most of what a regional surveillance system is worth to the
    person at the microscope. What they may *submit* for is unchanged by it, and
    is asserted in ``test_access_grants``.
    """
    from amrss.models import Facility

    response = map_for(db, "lab@amrss-demo.org")
    assert response.ceiling == "district"
    assert len(response.districts) == 1
    district_id = response.districts[0].id
    assert {f.district_id for f in response.facilities} == {district_id}
    # Its own laboratory is still marked as home within that district.
    assert response.home_facility_id in {f.id for f in response.facilities}
    # And the district is genuinely narrower than the block it sits in.
    assert len(response.facilities) < len(db.scalars(select(Facility.id)).all())


def test_a_laboratory_account_narrowed_to_its_bench_sees_one_laboratory(
    db: Session,
) -> None:
    """The narrowed case, which an administrator may set per account.

    The district list matters as much as the facility list. Returning the
    block's other districts with a facility count of zero would not be
    withholding — it would be a false statement about districts this account
    cannot see into.
    """
    from amrss.api.routers.mapview import get_map
    from amrss.models.enums import ViewScope

    pinned = replace(
        principal_for(db, "lab@amrss-demo.org"), declared_view_scope=ViewScope.FACILITY
    )
    response = get_map(db, pinned)
    assert response.ceiling == "facility"
    assert len(response.facilities) == 1
    assert len(response.districts) == 1
    assert response.home_facility_id == response.facilities[0].id
    assert response.districts[0].facilities == 1


def test_an_account_with_no_surveillance_access_is_refused_rather_than_shown_an_empty_map(
    db: Session,
) -> None:
    """An empty map and a forbidden map look identical to a client, and only
    one of them is true.

    No tier holds nothing any more — the two roles that did have been retired —
    so the case is made the way it is now reached in practice: an account whose
    view permissions have been revoked one by one, which is what a revocation
    grant or a custom role carrying none of them amounts to.
    """
    from fastapi import HTTPException

    from amrss.api.routers.mapview import get_map
    from amrss.security.permissions import Permission

    blinded = replace(
        principal_for(db, "amr.admin@amrss-demo.org"),
        revoked=frozenset(
            {
                Permission.VIEW_REGIONAL,
                Permission.VIEW_CROSS_FACILITY,
                Permission.VIEW_OWN_FACILITY,
            }
        ),
    )
    with pytest.raises(HTTPException) as refused:
        get_map(db, blinded)
    assert refused.value.status_code == 403


def test_every_pin_is_the_colour_the_returned_bands_say_it_should_be(
    db: Session,
) -> None:
    """The client draws a legend from ``bands``. A legend computed from a
    different set of thresholds than the pins would be worse than no legend.

    Checked twice per facility: once as returned, and once with the alerts
    stripped — otherwise, in a population where every laboratory is alerting,
    the alert branch answers every case and the band arithmetic is never
    exercised at all.
    """
    response = map_for(db, "super.admin@amrss-demo.org")
    bands = mapping.Bands(
        response.bands.amber_at, response.bands.red_at, response.bands.minimum_isolates
    )
    assert bands.amber_at < bands.red_at

    checked_bands = False
    for facility in response.facilities:
        counts = {
            "isolate_count": facility.isolate_count,
            "interpretable": facility.interpretable,
            "non_susceptible": round(
                (facility.resistant_percent or 0) * facility.interpretable / 100
            ),
        }
        alerts = {a.code: mapping.Alert(a.code, a.label, a.count) for a in facility.alerts}
        assert facility.tone == mapping.Place(**counts, alerts=alerts).tone(bands), facility.code

        quiet = mapping.Place(**counts).tone(bands)
        if not alerts:
            assert facility.tone == quiet, facility.code
        elif facility.isolate_count >= bands.minimum_isolates:
            # The alert is what made it red; without it the proportion decides,
            # and that is the branch this assertion holds to the bands.
            assert quiet in {mapping.GREEN, mapping.AMBER, mapping.RED}
            checked_bands = True
    assert checked_bands, "no laboratory exercised the proportion bands"


def test_a_laboratory_without_coordinates_is_still_returned(db: Session) -> None:
    """Dropping it would make a real laboratory invisible on a map of
    laboratories. The client places it at its district's centroid instead."""
    response = map_for(db, "super.admin@amrss-demo.org")
    assert response.facilities, "the demo block should have laboratories"
    for facility in response.facilities:
        assert (facility.latitude is None) == (facility.longitude is None)


def test_a_laboratory_is_on_the_map_from_the_moment_it_is_enrolled(db: Session) -> None:
    """Not from the moment somebody finishes verifying it. The map answers
    "who is in this programme"; restricted to active laboratories it answered
    "whose paperwork is done", and a laboratory enrolled this morning was
    indistinguishable from one that does not exist."""
    from amrss.models import Facility
    from amrss.models.enums import FacilityStatus

    facility = db.scalars(select(Facility).where(Facility.status == FacilityStatus.ACTIVE)).first()
    if facility is None:
        pytest.skip("no active facility is loaded")
    facility.status = FacilityStatus.PENDING
    db.flush()

    response = map_for(db, "super.admin@amrss-demo.org")
    drawn = {row.id: row for row in response.facilities}
    assert facility.id in drawn
    assert drawn[facility.id].status == FacilityStatus.PENDING


def test_a_retired_laboratory_is_off_the_map(db: Session) -> None:
    """The one status that does come off it: a laboratory that has left the
    programme is not a gap in coverage, it is not coverage."""
    from amrss.models import Facility
    from amrss.models.enums import FacilityStatus

    facility = db.scalars(select(Facility).where(Facility.status == FacilityStatus.ACTIVE)).first()
    if facility is None:
        pytest.skip("no active facility is loaded")
    facility.status = FacilityStatus.RETIRED
    db.flush()

    response = map_for(db, "super.admin@amrss-demo.org")
    assert facility.id not in {row.id for row in response.facilities}


def test_every_laboratory_on_the_map_carries_its_card(db: Session) -> None:
    """Sent with the map, not fetched per hover. A laboratory with no isolates
    gets an empty card rather than no card, so the client has one shape to
    draw and not two."""
    response = map_for(db, "super.admin@amrss-demo.org")
    if not response.facilities:
        pytest.skip("no facilities are loaded")
    for facility in response.facilities:
        assert facility.patterns is not None
        assert len(facility.patterns.trend) in (0, 12)
