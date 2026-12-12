"""The age grouping, and the filter that reaches every analytical view.

Two things are guarded here, and both are the sort that rot quietly.

The first is the grouping itself. The bands are the Ghana Health Service ones,
so a figure from this platform can be read beside a figure from any other
national report without rebanding either. Renaming or reordering a band changes
what a stored isolate means, so the set is asserted literally rather than
derived from the code it is meant to constrain.

The second is reach. A filter that exists on eight of nine endpoints is worse
than no filter: a user narrows the antibiogram to children, opens the organism
explorer, and is shown every age without being told. So the surface is derived
from the routers rather than listed, and every endpoint that accepts a care
setting must accept an age group too.
"""

import inspect
import typing
from types import SimpleNamespace

from amrss.api.routers import public, surveillance
from amrss.api.scope_resolution import _band_values, public_regional_scope
from amrss.models.enums import AGE_BAND_LABELS, AgeBand

#: The national grouping, in reporting order. Written out because this is the
#: contract with every other Ghanaian report, not an implementation detail.
GHS_BANDS = [
    "<28d",
    "1-11m",
    "<1y",
    "1-4",
    "5-9",
    "10-14",
    "15-19",
    "20-24",
    "25-29",
    "30-34",
    "35-39",
    "40-44",
    "45-49",
    "50-54",
    "55-59",
    "60-64",
    "65-69",
    "70-74",
    "75-79",
    "80+",
    "unknown",
]


class TestTheGrouping:
    def test_the_bands_are_the_ghs_grouping_in_order(self):
        assert [band.value for band in AgeBand] == GHS_BANDS

    def test_the_paediatric_end_is_split_three_ways(self):
        """A neonate, an infant and a toddler are three clinical populations."""
        assert AgeBand.UNDER_28_DAYS.value == "<28d"
        assert AgeBand.FROM_1_TO_11_MONTHS.value == "1-11m"
        assert AgeBand.FROM_1_TO_4.value == "1-4"

    def test_under_one_unspecified_is_a_band_of_its_own(self):
        """Where a file records whole years, an age of nought is under one and
        nothing finer. Folding it into the neonatal band would invent a
        precision the laboratory never had."""
        assert AgeBand.UNDER_1_UNSPECIFIED in set(AgeBand)
        assert AgeBand.UNDER_1_UNSPECIFIED is not AgeBand.UNDER_28_DAYS

    def test_every_band_has_a_label_of_its_own(self):
        labels = [AGE_BAND_LABELS[band] for band in AgeBand]
        assert len(set(labels)) == len(labels)
        assert all(label.strip() for label in labels)
        assert AgeBand.FROM_80.label == "80 years and over"
        assert AgeBand.UNKNOWN.label == "Age not recorded"


def _filterable_endpoints(module) -> dict[str, inspect.Signature]:
    """Every endpoint in a router that accepts a care setting.

    Care setting is the yardstick because it is the other population filter:
    anything a caller may narrow by setting, they may narrow by age.
    """
    found = {}
    for name, function in vars(module).items():
        if not callable(function) or name.startswith("_"):
            continue
        # Defined here, not imported: ``resolve`` also takes a care setting.
        if getattr(function, "__module__", None) != module.__name__:
            continue
        try:
            signature = inspect.signature(function)
        except (TypeError, ValueError):  # pragma: no cover - not a function
            continue
        if "care_setting" in signature.parameters:
            found[name] = signature
    return found


class TestTheFilterReachesEveryView:
    def test_every_authenticated_view_accepts_an_age_group(self):
        endpoints = _filterable_endpoints(surveillance)
        assert len(endpoints) >= 9
        missing = [name for name, sig in endpoints.items() if "age_band" not in sig.parameters]
        assert missing == []

    def test_every_public_view_accepts_an_age_group(self):
        endpoints = _filterable_endpoints(public)
        assert len(endpoints) >= 6
        missing = [name for name, sig in endpoints.items() if "age_band" not in sig.parameters]
        assert missing == []

    def test_the_parameter_is_a_repeatable_enum_value(self):
        """Declared as the enum, so an unknown band is a 422 at the edge rather
        than a filter that silently matches nothing; and as a list, because a
        question about children spans three narrow bands."""
        declared = typing.get_args(surveillance.AgeBandQuery)[0]
        assert list[AgeBand] in typing.get_args(declared)
        assert type(None) in typing.get_args(declared)


class TestTheFilterReachesTheQuery:
    def test_the_bands_are_handed_over_as_plain_strings(self):
        assert _band_values([AgeBand.UNDER_28_DAYS, AgeBand.FROM_80]) == ["<28d", "80+"]

    def test_asking_for_no_group_filters_nothing(self):
        assert _band_values(None) is None
        assert _band_values([]) is None

    def test_a_public_request_carries_the_groups_into_its_scope(self):
        """The public dashboard filters by age like any other view; what it may
        not do is narrow below a region, and this does not touch that."""
        db = SimpleNamespace(scalar=lambda *_args, **_kwargs: None)
        scope = public_regional_scope(db, age_bands=[AgeBand.FROM_65_TO_69])

        assert scope.filters.age_bands == ["65-69"]
        assert scope.filters.facility_ids is None
        assert scope.apply_suppression is True
