"""Turn published administrative boundaries into the map both apps draw.

Run once when boundaries change, not at build time and never at request time.
The output is committed, so this does not run in CI; the sources are 30 MB and
the result is 600 KB.

Fetch the sources first; they are 30 MB and are not committed. Each release
lives under a content hash, so ask the API for the current one rather than
guessing a path:

    for level in ADM1 ADM2; do
      url=$(curl -s "https://www.geoboundaries.org/api/current/gbOpen/GHA/$level/" \
            | python3 -c "import sys,json;print(json.load(sys.stdin)['gjDownloadURL'])")
      curl -L -o "gha_$level.geojson" "$url"
    done

then:

    python scripts/build_geography.py --adm1 gha_ADM1.geojson --adm2 gha_ADM2.geojson

It writes two files into apps/web/public/geography: regions.json, which every
view needs, and districts.json, which only a drill-down needs. They are served
as plain static files because boundaries are public and unchanging — the thing
that is scope-controlled is which *facilities* a user may see on top of them,
and that comes from the API.

Why a build step and not a map library
--------------------------------------
The alternative is a tile server — Mapbox, MapLibre, Leaflet against
OpenStreetMap — and every one of them needs the network at the moment somebody
looks at the map. The uploader runs in a laboratory that is routinely offline;
that is the entire reason it exists as a desktop application. A map that went
blank exactly when the connection dropped would be worse than no map, because
it would look broken rather than absent.

So the boundaries are projected here, once, into plain SVG path strings. The
result is two files both apps bundle: no tiles, no API key, no third-party request
when a user opens the page, and nothing to keep paying for. What is given up is
a real basemap — no streets, no satellite imagery. That is the right trade for
a surveillance console, where the question is which districts are reporting,
not which road to take.

What this does not do
---------------------
It does not name a region anywhere in application source (ADR-0002). The output
is *data*, keyed by the published ISO code, and a deployment loads it the same
way it loads a breakpoint table. A region becomes real in AMRSS when somebody
creates the row, not when this file mentions it.

Licensing
---------
Everything written out comes from one layer: geoBoundaries gbOpen **GHA ADM2**,
which is CC BY 4.0, sourced from USAID Ghana HPNO and the Ghana Statistical
Service. Regional outlines are dissolved from those districts rather than taken
from the published ADM1 layer, so there is one source, one licence and one
vintage in the output.

The ADM1 layer is read but never written out. It supplies three facts — each
region's name, its ISO 3166-2 code, and which districts fall inside it — and
none of its geometry reaches the output. That matters because gbOpen's ADM1 for
Ghana is OpenStreetMap-derived and carries CC BY-SA 2.0, a share-alike licence
whose obligations would otherwise attach to every shape we draw.

Attribution travels inside the output files so it cannot be separated from the
geometry it applies to.
"""

from __future__ import annotations

import argparse
import json
import math
import re
from pathlib import Path
from typing import Any

#: The drawing surface. A square-ish viewBox in round numbers, because every
#: consumer scales it anyway and round numbers make a hand-written transform in
#: a component readable.
VIEW_WIDTH = 1000.0
VIEW_HEIGHT = 1000.0

#: How much detail survives, in projected units.
#:
#: Two tolerances because the two levels are looked at from different distances.
#: Regions are only ever seen whole, so a coarse outline is indistinguishable
#: from a fine one. Districts are zoomed into, so they keep enough shape to
#: still read as themselves at eight times magnification — but not enough to
#: resolve a river bend, which no surveillance question turns on.
#:
#: The two are simplified independently, after the region has been dissolved
#: from its districts, so a region's edge and its districts' edges diverge by
#: up to the coarser tolerance. That is a fraction of a pixel at the zoom each
#: is drawn at, and keeping them identical would mean drawing regions at
#: district weight: five times the bytes for the view that has to load first.
REGION_TOLERANCE = 0.45
DISTRICT_TOLERANCE = 0.22

#: Coordinates are rounded to this many decimals in the path strings. At a
#: viewBox of 1000 units, two decimals is a hundredth of a unit — far below one
#: screen pixel at any realistic size, and it roughly halves the file.
PRECISION = 2

#: Rings smaller than this in projected area are dropped. They are offshore
#: islets and sliver artefacts of the source digitisation; at the size this map
#: is drawn they are sub-pixel specks that cost bytes and add nothing.
MIN_RING_AREA = 0.08


# ---------------------------------------------------------------------------
# Projection
# ---------------------------------------------------------------------------


def mercator(lon: float, lat: float) -> tuple[float, float]:
    """Spherical Mercator.

    Chosen over an equal-area projection on purpose. This map is read, not
    measured: nobody compares two districts' square kilometres off it, and
    everybody has seen Ghana in Mercator on every other map they have ever
    opened. A shape that does not match the one in their head reads as an
    error in the software. Across six degrees of latitude the area distortion
    is under one per cent anyway.
    """
    x = math.radians(lon)
    y = math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))
    return x, y


class Fit:
    """Scales projected coordinates into the viewBox, preserving aspect ratio.

    Fitted to the *regions*, not to each level separately — so a district drawn
    alone lands exactly where it sits inside the country, and zooming is a
    transform rather than a re-projection.
    """

    def __init__(self, bounds: tuple[float, float, float, float]) -> None:
        min_x, min_y, max_x, max_y = bounds
        span_x = max_x - min_x
        span_y = max_y - min_y
        self.scale = min(VIEW_WIDTH / span_x, VIEW_HEIGHT / span_y)
        self.min_x = min_x
        self.max_y = max_y
        # Centre the country in the box rather than pinning it to a corner.
        self.offset_x = (VIEW_WIDTH - span_x * self.scale) / 2
        self.offset_y = (VIEW_HEIGHT - span_y * self.scale) / 2

    def __call__(self, lon: float, lat: float) -> tuple[float, float]:
        x, y = mercator(lon, lat)
        # SVG's y axis runs downwards and latitude runs upwards, hence max_y - y.
        return (
            (x - self.min_x) * self.scale + self.offset_x,
            (self.max_y - y) * self.scale + self.offset_y,
        )


# ---------------------------------------------------------------------------
# Geometry
# ---------------------------------------------------------------------------


def rings_of(geometry: dict[str, Any]) -> list[list[list[float]]]:
    """Every outer ring, with holes discarded.

    Holes are dropped deliberately. An administrative enclave matters to a
    cartographer and not to somebody asking which districts reported this week,
    and carrying them would mean every consumer handling SVG fill rules to get
    a hit test right.
    """
    kind = geometry["type"]
    if kind == "Polygon":
        return [geometry["coordinates"][0]]
    if kind == "MultiPolygon":
        return [polygon[0] for polygon in geometry["coordinates"]]
    raise ValueError(f"Unsupported geometry: {kind}")


def simplify(points: list[tuple[float, float]], tolerance: float) -> list[tuple[float, float]]:
    """Ramer-Douglas-Peucker, iteratively.

    Iterative rather than recursive because a source ring can carry tens of
    thousands of vertices and Python's recursion limit is a thousand. Keeps the
    points that carry the shape and drops the ones that only carry file size.
    """
    if len(points) < 3:
        return points

    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]

    while stack:
        start, end = stack.pop()
        if end <= start + 1:
            continue
        worst = 0.0
        index = start
        for i in range(start + 1, end):
            distance = perpendicular_distance(points[i], points[start], points[end])
            if distance > worst:
                worst, index = distance, i
        if worst > tolerance:
            keep[index] = True
            stack.append((start, index))
            stack.append((index, end))

    return [point for point, kept in zip(points, keep, strict=True) if kept]


def perpendicular_distance(
    point: tuple[float, float], start: tuple[float, float], end: tuple[float, float]
) -> float:
    (px, py), (ax, ay), (bx, by) = point, start, end
    dx, dy = bx - ax, by - ay
    if dx == 0 and dy == 0:
        return math.hypot(px - ax, py - ay)
    # Twice the triangle's area over the base length.
    return abs(dy * px - dx * py + bx * ay - by * ax) / math.hypot(dx, dy)


def ring_area(points: list[tuple[float, float]]) -> float:
    """The shoelace formula, unsigned."""
    total = 0.0
    for i in range(len(points)):
        x1, y1 = points[i]
        x2, y2 = points[(i + 1) % len(points)]
        total += x1 * y2 - x2 * y1
    return abs(total) / 2


def centroid_of(rings: list[list[tuple[float, float]]]) -> tuple[float, float]:
    """The area-weighted centroid of the largest ring.

    The largest ring rather than all of them: a district with an offshore islet
    should put its label on the mainland, and averaging the two would place it
    in the sea.
    """
    largest = max(rings, key=ring_area)
    area = 0.0
    cx = cy = 0.0
    for i in range(len(largest)):
        x1, y1 = largest[i]
        x2, y2 = largest[(i + 1) % len(largest)]
        cross = x1 * y2 - x2 * y1
        area += cross
        cx += (x1 + x2) * cross
        cy += (y1 + y2) * cross
    if area == 0:
        return largest[0]
    area /= 2
    return cx / (6 * area), cy / (6 * area)


def contains(ring: list[tuple[float, float]], point: tuple[float, float]) -> bool:
    """Ray casting, used to work out which region a district sits in.

    The source publishes the two levels as separate files with no key between
    them, so the relationship has to be recovered from the geometry.
    """
    x, y = point
    inside = False
    for i in range(len(ring)):
        x1, y1 = ring[i]
        x2, y2 = ring[(i + 1) % len(ring)]
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            inside = not inside
    return inside


def path_of(rings: list[list[tuple[float, float]]]) -> str:
    """One SVG path string per feature, subpaths and all."""
    parts: list[str] = []
    for ring in rings:
        if len(ring) < 3:
            continue
        head = f"M{round(ring[0][0], PRECISION)} {round(ring[0][1], PRECISION)}"
        body = "".join(
            f"L{round(x, PRECISION)} {round(y, PRECISION)}" for x, y in ring[1:]
        )
        parts.append(f"{head}{body}Z")
    return "".join(parts)


def bounds_of(rings: list[list[tuple[float, float]]]) -> list[float]:
    """[minX, minY, maxX, maxY] in viewBox units, for zooming to a feature."""
    xs = [x for ring in rings for x, _ in ring]
    ys = [y for ring in rings for _, y in ring]
    return [
        round(min(xs), PRECISION),
        round(min(ys), PRECISION),
        round(max(xs), PRECISION),
        round(max(ys), PRECISION),
    ]


# ---------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------


def load(path: Path) -> list[dict[str, Any]]:
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)["features"]


def centroid_in_degrees(rings: list[list[list[float]]]) -> tuple[float, float]:
    """Centroid of the largest ring, in lon/lat, for the containment test.

    Done before projection so that the test compares two unprojected shapes.
    Projecting first would work too, but only because the projection is
    monotonic — relying on that is the kind of thing that is true until
    somebody changes the projection.
    """
    largest = max(rings, key=lambda ring: ring_area([(x, y) for x, y in ring]))
    return centroid_of([[(x, y) for x, y in largest]])


def dissolve(groups: list[list[list[float]]]) -> list[list[tuple[float, float]]]:
    """The outline around a set of polygons that tile an area, exactly.

    Not a general union — a general union needs a geometry library, and this
    script deliberately has no dependencies. It relies on a property the source
    actually has: the districts are one topologically clean layer, so every
    edge in it is either shared by exactly two neighbours or lies on the
    outside. Dropping the shared ones and chaining what is left gives the
    outline, with no sliver and no gap, because the result is built from the
    district edges themselves rather than from a second survey of the same
    coastline.

    That exactness is the whole point. The published regional layer comes from
    a different source and a different year, and its outlines miss the sum of
    their own districts by as much as fifteen per cent — which on a map is
    districts visibly sticking out of the region they belong to.
    """
    counts: dict[tuple[tuple[float, float], tuple[float, float]], int] = {}
    for ring in groups:
        for index in range(len(ring) - 1):
            a = (round(ring[index][0], 7), round(ring[index][1], 7))
            b = (round(ring[index + 1][0], 7), round(ring[index + 1][1], 7))
            if a == b:
                continue
            counts[(a, b) if a < b else (b, a)] = counts.get((a, b) if a < b else (b, a), 0) + 1

    adjacency: dict[tuple[float, float], list[tuple[float, float]]] = {}
    for (a, b), count in counts.items():
        if count != 1:  # shared with a neighbour, so interior
            continue
        adjacency.setdefault(a, []).append(b)
        adjacency.setdefault(b, []).append(a)

    rings: list[list[tuple[float, float]]] = []
    unused = {point: list(neighbours) for point, neighbours in adjacency.items()}
    for origin in adjacency:
        while unused.get(origin):
            ring = [origin]
            current = origin
            while True:
                options = unused.get(current)
                if not options:
                    break
                nxt = options.pop()
                back = unused.get(nxt)
                if back and current in back:
                    back.remove(current)
                ring.append(nxt)
                current = nxt
                if nxt == origin:
                    break
            # A chain that did not close is a dangling artefact of a vertex
            # three regions meet at; it is not an outline and is dropped.
            if len(ring) > 3 and ring[0] == ring[-1]:
                rings.append(ring)
    return rings


def tidy(name: str, suffix: str) -> str:
    """Drop the level word the source repeats on every name, and fix its casing.

    "Western North Region" becomes "Western North": the column is already headed
    Region, and repeating it in all sixteen rows is noise. The source is also
    inconsistent about case in hyphenated names — "Abura-asebu-kwamankese" —
    which is fixed here rather than in every component that displays one.
    """
    cleaned = name.strip()
    if cleaned.lower().endswith(f" {suffix}"):
        cleaned = cleaned[: -len(suffix) - 1].strip()
    return re.sub(r"(?<=-)([a-z])", lambda m: m.group(1).upper(), cleaned)


#: The administrative class words Ghana appends to a district's name. They are
#: kept in the display name — Municipal and Metropolitan are real distinctions —
#: but dropped from the key, because the class of a district can be reclassified
#: without the district becoming a different place.
CLASS_SUFFIX = re.compile(r"\s+(municipality|municipal|metropolitan|metropolis|district)$", re.I)


def key_of(region_code: str, name: str) -> str:
    """A stable, legible code for a district.

    The source's own identifier is a 22-character opaque string that changes
    between geoBoundaries releases, so storing it in the database would make a
    boundary refresh orphan every district an administrator had linked. A
    region code and a slug of the name survive that, read sensibly in a
    database row — ``GH-AF.tano-north`` — and are what somebody would guess.
    """
    stem = CLASS_SUFFIX.sub("", CLASS_SUFFIX.sub("", name.strip()))
    return f"{region_code}.{re.sub(r'[^a-z0-9]+', '-', stem.lower()).strip('-')}"


def build(adm1: Path, adm2: Path, out: Path, source_note: str) -> None:
    regions_raw = load(adm1)
    districts_raw = load(adm2)

    # Fit to the regions, in projected space, before anything is simplified.
    projected_bounds: list[float] = []
    for feature in regions_raw:
        for ring in rings_of(feature["geometry"]):
            for lon, lat in ring:
                x, y = mercator(lon, lat)
                if not projected_bounds:
                    projected_bounds = [x, y, x, y]
                else:
                    projected_bounds[0] = min(projected_bounds[0], x)
                    projected_bounds[1] = min(projected_bounds[1], y)
                    projected_bounds[2] = max(projected_bounds[2], x)
                    projected_bounds[3] = max(projected_bounds[3], y)
    fit = Fit((projected_bounds[0], projected_bounds[1], projected_bounds[2], projected_bounds[3]))

    def shape(feature: dict[str, Any], tolerance: float) -> list[list[tuple[float, float]]]:
        rings: list[list[tuple[float, float]]] = []
        for ring in rings_of(feature["geometry"]):
            points = [fit(lon, lat) for lon, lat in ring]
            reduced = simplify(points, tolerance)
            if len(reduced) >= 3 and ring_area(reduced) >= MIN_RING_AREA:
                rings.append(reduced)
        # Every feature keeps at least its largest ring, even a tiny one: a
        # district that vanished from the map would be a district nobody could
        # click, and silently.
        if not rings:
            points = [fit(lon, lat) for lon, lat in max(rings_of(feature["geometry"]), key=len)]
            rings = [simplify(points, tolerance / 4)]
        return rings

    # Which region each district belongs to.
    #
    # The published district layer does not say — it carries no region code —
    # so membership is recovered by testing each district's centroid against
    # the published regional outlines. Those outlines are used for this and
    # nothing else: what gets drawn, and what gets distributed, is built from
    # the district layer alone. They come from different surveys in different
    # years, and only one of them is the one a user zooms into.
    region_names: dict[str, str] = {}
    region_outlines: dict[str, list[list[list[float]]]] = {}
    for feature in regions_raw:
        properties = feature["properties"]
        code = properties.get("shapeISO") or properties["shapeID"]
        region_names[code] = tidy(properties["shapeName"], "Region")
        region_outlines[code] = rings_of(feature["geometry"])

    unplaced = 0
    members: dict[str, list[list[list[float]]]] = {code: [] for code in region_names}
    placed: list[tuple[dict[str, Any], str, list[list[float]]]] = []
    for feature in sorted(districts_raw, key=lambda f: f["properties"]["shapeName"]):
        raw_rings = rings_of(feature["geometry"])
        centre = centroid_in_degrees(raw_rings)
        region_code = next(
            (
                code
                for code, outline in region_outlines.items()
                if any(contains(ring, centre) for ring in outline)
            ),
            None,
        )
        if region_code is None:
            # A coastal district whose centroid falls just outside every
            # outline. Nearest wins, because a district assigned to no region
            # disappears from the map without anything reporting that it did.
            unplaced += 1
            region_code = min(
                region_outlines,
                key=lambda code: math.dist(centre, centroid_in_degrees(region_outlines[code])),
            )
        members[region_code].extend(raw_rings)
        placed.append((feature, region_code, raw_rings))

    def shaped(
        raw_rings: list[list[list[float]]], tolerance: float
    ) -> list[list[tuple[float, float]]]:
        """Project, simplify, and drop the specks."""
        rings: list[list[tuple[float, float]]] = []
        for ring in raw_rings:
            points = [fit(lon, lat) for lon, lat in ring]
            reduced = simplify(points, tolerance)
            if len(reduced) >= 3 and ring_area(reduced) >= MIN_RING_AREA:
                rings.append(reduced)
        # Every feature keeps at least its largest ring, even a tiny one: a
        # district that vanished from the map would be a district nobody could
        # click, and silently.
        if not rings:
            points = [fit(lon, lat) for lon, lat in max(raw_rings, key=len)]
            rings = [simplify(points, tolerance / 4)]
        return rings

    regions = []
    for code in sorted(region_names, key=lambda c: region_names[c]):
        outline = [[list(point) for point in ring] for ring in dissolve(members[code])]
        if not outline:  # pragma: no cover - a region with no districts
            continue
        rings = shaped(outline, REGION_TOLERANCE)
        regions.append(
            {
                "code": code,
                "name": region_names[code],
                "d": path_of(rings),
                "centroid": [round(v, PRECISION) for v in centroid_of(rings)],
                "bounds": bounds_of(rings),
            }
        )

    districts = []
    for feature, region_code, raw_rings in placed:
        rings = shaped(raw_rings, DISTRICT_TOLERANCE)
        name = tidy(feature["properties"]["shapeName"], "District")
        districts.append(
            {
                "code": key_of(region_code, name),
                "name": name,
                "region": region_code,
                "d": path_of(rings),
                "centroid": [round(v, PRECISION) for v in centroid_of(rings)],
                "bounds": bounds_of(rings),
            }
        )

    # Two files, not one, and the reason is the first paint.
    #
    # The regions are a tenth of the bytes and they are all the national view
    # ever draws. Districts are nine tenths, and nobody sees one until they have
    # chosen a region. Shipping them together would put a quarter of a megabyte
    # in front of a page whose first screen needs twenty kilobytes of it — on a
    # laboratory's connection, several seconds of an empty panel to draw
    # something the user had not asked for yet.
    header = {
        "viewBox": [0, 0, VIEW_WIDTH, VIEW_HEIGHT],
        # Parameters, not prose. A client has to place a laboratory's latitude
        # and longitude in this same pixel space, and it can only do that if the
        # fit travels with the geometry. Describing the projection in English
        # left the web and uploader apps each re-deriving these constants from a
        # rounded bounding box, which put every pin a fraction of a pixel off
        # and would have put them badly off the day the extent changed.
        "projection": {
            "kind": "spherical-mercator",
            "note": "x = radians(lon); y = ln(tan(pi/4 + radians(lat)/2))",
            "scale": fit.scale,
            "min_x": fit.min_x,
            "max_y": fit.max_y,
            "offset_x": fit.offset_x,
            "offset_y": fit.offset_y,
        },
        "attribution": source_note,
    }

    out.mkdir(parents=True, exist_ok=True)
    written: list[tuple[Path, int]] = []
    for name, payload in (
        ("regions.json", {**header, "regions": regions}),
        ("districts.json", {**header, "districts": districts}),
    ):
        path = out / name
        path.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
        written.append((path, path.stat().st_size))

    per_region: dict[str, int] = {}
    for district in districts:
        per_region[district["region"]] = per_region.get(district["region"], 0) + 1
    print(f"{len(regions)} regions, {len(districts)} districts -> {out}")
    for path, size in written:
        print(f"  {path.name:<16} {size / 1024:7.0f} KB")
    print(f"  districts placed by nearest centroid rather than containment: {unplaced}")
    print(f"  regions with no districts: {[r['code'] for r in regions if r['code'] not in per_region]}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--adm1", type=Path, required=True, help="Regional boundaries, GeoJSON")
    parser.add_argument("--adm2", type=Path, required=True, help="District boundaries, GeoJSON")
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("apps/web/public/geography"),
        help="Directory to write regions.json and districts.json into",
    )
    parser.add_argument(
        "--attribution",
        default=(
            "District boundaries from geoBoundaries (gbOpen) GHA ADM2, CC BY 4.0, "
            "sourced from USAID Ghana HPNO and the Ghana Statistical Service. "
            "Regional outlines are dissolved from those districts. "
            "Simplified for display; not authoritative for any legal or survey purpose."
        ),
    )
    args = parser.parse_args()
    build(args.adm1, args.adm2, args.out, args.attribution)


if __name__ == "__main__":
    main()
