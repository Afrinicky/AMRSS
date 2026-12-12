# ADR-0007 — The map is bundled geometry, not a tile service

**Status:** Accepted
**Relates to:** ADR-0002, docs/UPLOADER.md

## Context

The overview needs a map: a national picture a user can zoom from region to
district to the laboratories themselves, with each laboratory drawn in a colour
that carries its resistance state.

The obvious way to build that is a map library against a tile service —
Mapbox, MapLibre, Leaflet against OpenStreetMap. It would be less code than
what we built, and it would give a real basemap with roads, towns and
satellite imagery.

Three things rule it out.

The uploader runs offline. A laboratory in Ahafo is not reliably connected, and
the whole reason the uploader is a desktop application rather than a web page
is that it has to work when the link is down. A map that went blank exactly
when the connection dropped would be worse than no map, because a blank panel
reads as broken software rather than as absent data.

Tiles are a standing cost and a standing dependency. Every zoom is a request to
somebody else's server, priced per view, against an account that has to keep
working for as long as the programme does. A national surveillance system
should not stop drawing because a card expired.

And every tile request tells a third party what a user is looking at. The
request itself discloses which district a health official is examining, at what
time, from which address. That is not patient data, but it is a pattern of
official attention, and we hold it to the same standard.

What a basemap would actually add is roads and terrain. The question the map
answers is which districts are reporting and what they are reporting, not how
to drive there.

## Decision

**Administrative boundaries are projected once, at authoring time, into SVG
path strings that both applications bundle.**

`scripts/build_geography.py` reads published GeoJSON and writes
`apps/web/public/geography/`:

| File | Holds | Loaded |
|---|---|---|
| `regions.json` | 16 regions, dissolved from the districts | always — it is the whole national view |
| `districts.json` | 260 districts | on the first drill-in |

Split because the regions are a fifth of the bytes and are all the first paint
needs. Together they would put a quarter of a megabyte in front of a screen
that needs thirty kilobytes of it.

Both applications read those two files; neither holds its own copy of them. The
web application serves them from `public/`. The uploader stages them beside its
compiled renderer at build time (`apps/uploader/scripts/stage-renderer.mjs`),
and its main process reads them from the disk and hands them to the renderer —
read rather than fetched, because the renderer's content policy allows no
connections at all and geometry already on the machine is no reason to make an
exception. Committing a second copy under `apps/uploader` was the alternative
and was rejected: it would diverge the first time the published extent changed,
and the symptom would be a pin in the wrong district on one of the two maps.

No tiles, no API key, no third-party request, nothing to keep paying for, and
it works with the network unplugged.

### Regions are dissolved from districts, not published separately

Only the **district** layer is drawn. A region's outline is computed by taking
its districts, discarding every edge shared by two of them, and chaining what
is left. The source is one topologically clean layer — every edge in it appears
exactly once or exactly twice — so this is exact, and needs no geometry
library.

The obvious alternative, using the published regional layer, was tried first
and is wrong. The two layers come from different surveys in different years,
and their outlines do not agree: summed against their own districts they are
out by up to **15%** (Greater Accra), with Volta and Central out by 4–5%. On a
map that is districts visibly sticking out of the region they belong to, along
the one border a user is most likely to be looking at. Dissolved, every region
matches the sum of its districts to within 0.06% — the residual is the two
being simplified independently afterwards.

It also resolves a licensing problem. gbOpen's ADM1 for Ghana is
OpenStreetMap-derived under **CC BY-SA 2.0**; ADM2 is from USAID Ghana HPNO and
the Ghana Statistical Service under **CC BY 4.0**. Had we shipped both, every
shape we draw would have carried share-alike obligations. The ADM1 file is
still read, but only for three facts — each region's name, its ISO 3166-2 code,
and which districts fall inside it — and none of its geometry is written out.

## How this stays consistent with ADR-0002

ADR-0002 says a region is configuration, and that no region is named in
application source. A bundled map of a named country looks like a violation of
that and is not one.

The geometry is **data**, keyed by published code — `GH-AF`, and
`GH-AF.tano-north` for a district — exactly as the breakpoint tables are data
keyed by organism code. Nothing in `apps/api/amrss/**` names a region, and
`test_region_neutrality.py` still enforces that.

The link between a surveillance block and a shape is a **nullable column an
administrator sets**, not a lookup the software performs:

- `regional_block.boundary_code`
- `district.boundary_code`

Null is a first-class state. A block with no boundary linked is a working
block that does not appear on the map, which is the honest outcome — a
surveillance block need not be coterminous with an administrative region, and
inventing a shape for one that is not would be a worse failure than leaving it
off. Matching on name instead would have been the violation: it would make the
software assert a geographic claim nobody made.

Deploying to another country means running the build script over that
country's boundary set and linking the blocks. No source change.

## Consequences

Boundaries are a build artefact, so they go stale. Ghana creates and splits
districts by legislative instrument more often than boundary data is
republished, which is why `boundary_code` is nullable at both levels and why a
district the set has not caught up with is simply undrawn rather than
mis-drawn.

The shapes are simplified — coarsely for regions, which are only seen whole,
finely for districts, which are zoomed into. They are for display. The file
says so in its own attribution, which travels with the geometry so it cannot be
separated from it.

A facility is drawn at its own coordinates when it has them and at its
district's centroid when it does not, with the interface saying which. It is
never dropped: a laboratory missing from the national picture because nobody
typed its coordinates would read as a coverage gap rather than a data-entry one.

The source is geoBoundaries gbOpen GHA ADM2, CC BY 4.0, from USAID Ghana HPNO
and the Ghana Statistical Service. The attribution is written into both output
files rather than into a notice elsewhere, so it cannot be separated from the
geometry it covers.
