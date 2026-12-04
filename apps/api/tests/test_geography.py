"""Where things are on the map, and the ways that can be wrong.

Two kinds of mistake live here and only one of them is loud.

The loud kind is a malformed coordinate — a latitude with no longitude, a
longitude of 400. Those are caught by constraints, and the tests for them are
short.

The quiet kind is the reason this file is longer than it looks like it should
be. A district linked to the wrong polygon, or a facility whose coordinates sit
outside the district it is filed under, produces a map that renders perfectly
and says something false. Nothing errors. Nobody notices, because a map is
exactly the kind of artefact people trust on sight. So the agreement between
what the database says and what the boundary file draws is asserted directly,
against the real polygons, rather than left to review.
"""

import json
import math
from pathlib import Path

import pytest
from pydantic import ValidationError

from amrss.api.routers.admin import Coordinates
from amrss.seed.demo import BLOCK_BOUNDARY, COORDINATES, DISTRICT_BOUNDARIES, DISTRICTS, FACILITIES

GEOGRAPHY = Path(__file__).resolve().parents[3] / "apps/web/public/geography"


# ---------------------------------------------------------------------------
# A coordinate pair is one value
# ---------------------------------------------------------------------------


def test_a_position_may_be_given_whole() -> None:
    position = Coordinates(latitude=7.215, longitude=-2.2079)
    assert position.latitude == 7.215


def test_a_position_may_be_omitted_entirely() -> None:
    assert Coordinates().latitude is None


@pytest.mark.parametrize(
    "half", [{"latitude": 7.215}, {"longitude": -2.2079}, {"latitude": 0.0}, {"longitude": 0.0}]
)
def test_half_a_position_is_refused(half: dict[str, float]) -> None:
    """Half a pair is not a partial answer, it is a wrong one: it places a
    laboratory on the equator or the prime meridian, which looks like data."""
    with pytest.raises(ValidationError):
        Coordinates(**half)


@pytest.mark.parametrize(
    "impossible",
    [
        {"latitude": 91.0, "longitude": 0.0},
        {"latitude": -91.0, "longitude": 0.0},
        {"latitude": 0.0, "longitude": 181.0},
        {"latitude": 0.0, "longitude": -181.0},
    ],
)
def test_a_position_off_the_globe_is_refused(impossible: dict[str, float]) -> None:
    with pytest.raises(ValidationError):
        Coordinates(**impossible)


# ---------------------------------------------------------------------------
# The boundary file
# ---------------------------------------------------------------------------


def load(name: str) -> dict:
    path = GEOGRAPHY / name
    if not path.exists():  # pragma: no cover - only in a partial checkout
        pytest.skip(f"{path} is not built; run scripts/build_geography.py")
    return json.loads(path.read_text())


@pytest.fixture(scope="module")
def regions() -> dict[str, dict]:
    return {r["code"]: r for r in load("regions.json")["regions"]}


@pytest.fixture(scope="module")
def districts() -> dict[str, dict]:
    return {d["code"]: d for d in load("districts.json")["districts"]}


def test_both_halves_of_the_map_share_one_drawing_surface(
    regions: dict[str, dict], districts: dict[str, dict]
) -> None:
    """Regions and districts are fetched separately and drawn into one SVG. A
    differing viewBox between the two files would offset every district from
    its region by a constant nobody would think to look for."""
    assert load("regions.json")["viewBox"] == load("districts.json")["viewBox"]
    assert regions and districts


def test_every_district_belongs_to_a_region_that_exists(
    regions: dict[str, dict], districts: dict[str, dict]
) -> None:
    orphans = {d["code"] for d in districts.values() if d["region"] not in regions}
    assert orphans == set()


def test_every_region_holds_at_least_one_district(
    regions: dict[str, dict], districts: dict[str, dict]
) -> None:
    """A region with no districts cannot be drilled into, and the user finds
    that out by clicking it."""
    held = {d["region"] for d in districts.values()}
    assert set(regions) - held == set()


def test_each_region_is_the_sum_of_its_own_districts(
    regions: dict[str, dict], districts: dict[str, dict]
) -> None:
    """The invariant the whole build turns on.

    Region outlines are dissolved from the districts rather than taken from the
    published regional layer, because that layer is a different survey of a
    different year and misses the sum of its own districts by up to fifteen per
    cent — which draws as districts sticking out of the region they belong to.

    The tolerance here is one per cent, which is slack for the two levels being
    simplified independently afterwards and nothing like slack enough to let
    the published layer back in.
    """
    for code, region in regions.items():
        drawn = sum(abs(ring_area(ring)) for ring in rings_of(region["d"]))
        parts = sum(
            abs(ring_area(ring))
            for district in districts.values()
            if district["region"] == code
            for ring in rings_of(district["d"])
        )
        assert parts > 0, code
        assert abs(drawn - parts) / parts < 0.01, (
            f"{code}: outline {drawn:.0f} vs districts {parts:.0f}"
        )


def test_attribution_travels_with_the_geometry() -> None:
    """The source is CC BY 4.0. Attribution lives in the file so it cannot be
    separated from the shapes it applies to."""
    for name in ("regions.json", "districts.json"):
        attribution = load(name)["attribution"]
        assert "geoBoundaries" in attribution
        # One source and one licence across both files. The regional layer
        # published alongside is CC BY-SA, and dissolving regions from the
        # districts is what keeps that obligation off every shape we draw.
        assert "CC BY 4.0" in attribution
        assert "CC BY-SA" not in attribution


def test_no_shape_is_drawn_outside_the_viewbox(
    regions: dict[str, dict], districts: dict[str, dict]
) -> None:
    _, _, width, height = load("regions.json")["viewBox"]
    for shape in (*regions.values(), *districts.values()):
        left, top, right, bottom = shape["bounds"]
        assert -1 <= left <= right <= width + 1, shape["code"]
        assert -1 <= top <= bottom <= height + 1, shape["code"]


# ---------------------------------------------------------------------------
# The seed and the boundary file agree
# ---------------------------------------------------------------------------


def test_the_demo_block_is_drawn_as_a_region_that_exists(regions: dict[str, dict]) -> None:
    assert BLOCK_BOUNDARY in regions


def test_every_demo_district_is_drawn_as_a_district_that_exists(
    districts: dict[str, dict],
) -> None:
    assert len(DISTRICT_BOUNDARIES) == len(DISTRICTS)
    missing = [code for code in DISTRICT_BOUNDARIES if code not in districts]
    assert missing == []


def test_every_demo_district_sits_inside_the_demo_block(districts: dict[str, dict]) -> None:
    """The link that is wrong without looking wrong: a district correctly named,
    correctly drawn, and filed under the wrong region."""
    elsewhere = [
        code for code in DISTRICT_BOUNDARIES if districts[code]["region"] != BLOCK_BOUNDARY
    ]
    assert elsewhere == []


def test_the_demo_names_its_districts_as_the_boundary_set_does(
    districts: dict[str, dict],
) -> None:
    """Allowing for the administrative class word, which the programme's own
    naming drops and the published set keeps."""
    for name, code in zip(DISTRICTS, DISTRICT_BOUNDARIES, strict=True):
        published = districts[code]["name"]
        assert published.lower().startswith(name.lower()), f"{name} vs {published}"


def test_no_two_demo_laboratories_share_a_pin() -> None:
    """Ten kilometres apart at the closest. Two laboratories drawn on top of
    each other would make one of them unclickable, and the demo exists to
    exercise exactly that kind of crowding."""
    points = list(COORDINATES.values())
    closest = min(math.dist(a, b) for i, a in enumerate(points) for b in points[i + 1 :])
    assert closest * 111 > 9, f"closest pair is {closest * 111:.1f} km apart"


def test_at_least_one_contributing_laboratory_has_no_position() -> None:
    """The district-centroid fallback is the common case in a deployment's
    first year. A demo in which everything had coordinates would never show it
    working, and the gap would be found in production."""
    active = {code for code, _, _, status, _, _, _ in FACILITIES if status.value == "active"}
    assert active - set(COORDINATES), "every active demo facility has coordinates"


def test_every_demo_position_falls_inside_its_own_district(districts: dict[str, dict]) -> None:
    """Checked against the projected polygon, because this is the assertion the
    map actually makes: a pin drawn outside its district's outline is a visible
    lie about which laboratory serves which population."""
    district_of = {code: DISTRICT_BOUNDARIES[index] for code, _, index, _, _, _, _ in FACILITIES}
    view_box = load("regions.json")["viewBox"]
    outside = []
    for code, (latitude, longitude) in COORDINATES.items():
        point = project(latitude, longitude, view_box)
        rings = rings_of(districts[district_of[code]]["d"])
        if not any(contains(ring, point) for ring in rings):
            outside.append(code)
    assert outside == []


# -- just enough geometry to check the above --------------------------------

#: The extent the build fits the map to: the bounding box of the published
#: regional set, in degrees. Written out rather than imported from the build
#: script, so that changing the projection there without rebuilding the data
#: fails this file instead of agreeing with itself.
WEST, EAST = -3.2608, 1.1995
NORTH, SOUTH = 11.1748, 4.7388


def mercator(longitude: float, latitude: float) -> tuple[float, float]:
    return math.radians(longitude), -math.log(math.tan(math.pi / 4 + math.radians(latitude) / 2))


def project(latitude: float, longitude: float, view_box: list[float]) -> tuple[float, float]:
    """Degrees to the drawing surface, mirroring scripts/build_geography.py.

    The fit is recovered from the published regions' own bounding box rather
    than recomputed, which is what makes this an independent check: if the two
    disagree, every pin lands somewhere the outlines are not.
    """
    regions = load("regions.json")["regions"]
    left = min(r["bounds"][0] for r in regions)
    right = max(r["bounds"][2] for r in regions)
    top = min(r["bounds"][1] for r in regions)
    bottom = max(r["bounds"][3] for r in regions)
    assert view_box[2] >= right

    x0, y0 = mercator(WEST, NORTH)
    x1, y1 = mercator(EAST, SOUTH)
    scale = min((right - left) / (x1 - x0), (bottom - top) / (y1 - y0))
    x, y = mercator(longitude, latitude)
    return left + (x - x0) * scale, top + (y - y0) * scale


def rings_of(path: str) -> list[list[tuple[float, float]]]:
    """Parse the ``M x y L x y … Z`` strings the build emits."""
    rings: list[list[tuple[float, float]]] = []
    for chunk in path.split("M"):
        chunk = chunk.strip().rstrip("Z").strip()
        if not chunk:
            continue
        numbers = [float(n) for n in chunk.replace("L", " ").split()]
        rings.append(list(zip(numbers[0::2], numbers[1::2], strict=True)))
    return rings


def ring_area(ring: list[tuple[float, float]]) -> float:
    """Shoelace. Signed, so the caller takes the absolute value."""
    return (
        sum(
            ring[index][0] * ring[(index + 1) % len(ring)][1]
            - ring[(index + 1) % len(ring)][0] * ring[index][1]
            for index in range(len(ring))
        )
        / 2
    )


def contains(ring: list[tuple[float, float]], point: tuple[float, float]) -> bool:
    x, y = point
    inside = False
    for index in range(len(ring)):
        x1, y1 = ring[index - 1]
        x2, y2 = ring[index]
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            inside = not inside
    return inside


# -- the projection the clients will actually use ---------------------------


def shipped_projection(latitude: float, longitude: float) -> tuple[float, float]:
    """Degrees to the drawing surface, using the parameters in the file.

    This is the arithmetic every client runs to place a laboratory's pin. The
    test above re-derives the same fit from the outlines' bounding box; this
    one reads it from the header. Checking them against each other is the
    point: the header travels with the geometry, so a rebuild that changed the
    extent without rewriting the header — or the reverse — would put every pin
    off the outlines, and nothing on the map would look broken enough for
    anybody to notice.
    """
    projection = load("regions.json")["projection"]
    x, y = math.radians(longitude), math.log(
        math.tan(math.pi / 4 + math.radians(latitude) / 2)
    )
    return (
        (x - projection["min_x"]) * projection["scale"] + projection["offset_x"],
        (projection["max_y"] - y) * projection["scale"] + projection["offset_y"],
    )


def test_both_files_carry_the_same_projection() -> None:
    """A client that loaded districts.json alone must place pins identically."""
    assert load("regions.json")["projection"] == load("districts.json")["projection"]


def test_the_shipped_projection_is_parameters_rather_than_prose() -> None:
    projection = load("regions.json")["projection"]
    assert projection["kind"] == "spherical-mercator"
    for parameter in ("scale", "min_x", "max_y", "offset_x", "offset_y"):
        assert isinstance(projection[parameter], (int, float)), parameter
    assert projection["scale"] > 0


def test_the_shipped_projection_agrees_with_the_independent_one() -> None:
    """Within a pixel on a thousand-pixel box, everywhere in the country."""
    view_box = load("regions.json")["viewBox"]
    corners = [
        (NORTH, WEST),
        (NORTH, EAST),
        (SOUTH, WEST),
        (SOUTH, EAST),
        (7.215, -2.2079),  # a demonstration laboratory, mid-country
        (5.6037, -0.1870),  # Accra
        (10.7854, -0.8514),  # Bolgatanga
    ]
    for latitude, longitude in corners:
        theirs = project(latitude, longitude, view_box)
        ours = shipped_projection(latitude, longitude)
        assert ours[0] == pytest.approx(theirs[0], abs=1.0), (latitude, longitude)
        assert ours[1] == pytest.approx(theirs[1], abs=1.0), (latitude, longitude)


def test_the_shipped_projection_fills_the_box_it_was_fitted_to() -> None:
    """The country touches two opposite edges and is centred on the other
    axis — that is what "fitted, preserving aspect ratio" means, and it is how
    a client knows it may draw straight into the viewBox without a margin."""
    view_box = load("regions.json")["viewBox"]
    left, top = shipped_projection(NORTH, WEST)
    right, bottom = shipped_projection(SOUTH, EAST)

    assert top == pytest.approx(view_box[1], abs=1.0)
    assert bottom == pytest.approx(view_box[3], abs=1.0)
    # Ghana is taller than it is wide, so the spare room is horizontal and
    # split evenly.
    assert left == pytest.approx(view_box[2] - right, abs=1.0)
    assert left > 0


def test_every_demo_position_lands_inside_its_district_under_the_shipped_projection() -> None:
    """The same containment check as above, run through the parameters the
    clients read. Re-run rather than trusted: agreeing with the independent
    projection to within a pixel is not the same as landing inside a polygon,
    and a district can be narrower than a pixel of error at its waist."""
    districts = {d["code"]: d for d in load("districts.json")["districts"]}
    district_of = {code: DISTRICT_BOUNDARIES[index] for code, _, index, _, _, _, _ in FACILITIES}
    for code, (latitude, longitude) in COORDINATES.items():
        district = districts[district_of[code]]
        point = shipped_projection(latitude, longitude)
        assert any(contains(ring, point) for ring in rings_of(district["d"])), code
