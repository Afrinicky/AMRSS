/**
 * The bundled map geometry, and the arithmetic that puts a laboratory on it.
 *
 * Two static files under `/geography`, fetched by the browser and cached by
 * it — not a tile service. ADR-0007 has the reasons: the uploader runs
 * offline, tiles are a per-view cost against an account that has to outlive
 * the programme, and every tile request would disclose which district an
 * official is looking at.
 *
 * Regions and districts are separate files because the first paint only needs
 * the regions. Districts are six times the bytes and nobody sees one until
 * they have chosen a region, so they are fetched on the first drill-down.
 */

export interface Projection {
  kind: string;
  note: string;
  scale: number;
  min_x: number;
  max_y: number;
  offset_x: number;
  offset_y: number;
}

export interface Shape {
  code: string;
  name: string;
  /** Present on districts only: the region this district belongs to. */
  region?: string;
  /** An SVG path in the shared 1000×1000 drawing surface. */
  d: string;
  centroid: [number, number];
  bounds: [number, number, number, number];
}

export interface Geography {
  viewBox: [number, number, number, number];
  projection: Projection;
  attribution: string;
  shapes: Shape[];
}

/**
 * Degrees to the drawing surface.
 *
 * Spherical Mercator with the fit that the build script recorded in the file.
 * Reading the parameters rather than restating them is the point: the two
 * apps and the build would otherwise each carry their own copy of a constant
 * that changes whenever the published extent does, and a pin a few pixels off
 * its own district looks like nothing at all until somebody checks.
 */
export function project(
  projection: Projection,
  latitude: number,
  longitude: number,
): [number, number] {
  const x = (longitude * Math.PI) / 180;
  const y = Math.log(Math.tan(Math.PI / 4 + (latitude * Math.PI) / 360));
  return [
    (x - projection.min_x) * projection.scale + projection.offset_x,
    (projection.max_y - y) * projection.scale + projection.offset_y,
  ];
}

type RawGeography = {
  viewBox: [number, number, number, number];
  projection: Projection;
  attribution: string;
  regions?: Shape[];
  districts?: Shape[];
};

// One in-flight promise per file, so a component that mounts twice — or two
// that both want districts — makes one request rather than two.
const pending = new Map<string, Promise<Geography>>();

export function loadGeography(level: "regions" | "districts"): Promise<Geography> {
  const existing = pending.get(level);
  if (existing) return existing;

  const request = fetch(`/geography/${level}.json`, { cache: "force-cache" })
    .then((response) => {
      if (!response.ok) throw new Error(`geography: ${level} ${response.status}`);
      return response.json() as Promise<RawGeography>;
    })
    .then((raw) => ({
      viewBox: raw.viewBox,
      projection: raw.projection,
      attribution: raw.attribution,
      shapes: raw.regions ?? raw.districts ?? [],
    }))
    .catch((error) => {
      // Dropped rather than cached, so a connection that recovers can retry.
      // A cached rejection would leave the map permanently blank for the rest
      // of the session over one failed request.
      pending.delete(level);
      throw error;
    });

  pending.set(level, request);
  return request;
}

export interface Camera {
  x: number;
  y: number;
  k: number;
}

/**
 * The camera that frames one shape's bounds inside the viewBox.
 *
 * Returned as translate-then-scale because that is the order the SVG
 * transform applies, and because both halves then interpolate as plain
 * numbers — which is what lets a single CSS transition carry the camera and
 * the pins' counter-scale in lockstep.
 */
export function frame(
  bounds: [number, number, number, number],
  viewBox: [number, number, number, number],
  padding = 0.08,
): Camera {
  const [originX, originY, width, height] = viewBox;
  const [left, top, right, bottom] = bounds;
  const shapeWidth = Math.max(right - left, 1);
  const shapeHeight = Math.max(bottom - top, 1);

  const room = 1 - padding * 2;
  // Capped so a single small district does not magnify to the point where the
  // simplification that made the file small becomes visible as a polygon.
  const k = Math.min((width / shapeWidth) * room, (height / shapeHeight) * room, 14);

  // Centred on the surface's own middle, which is not the origin: the drawing
  // surface is a window onto the square the geometry was fitted into, and it
  // starts wherever the country does.
  return {
    k,
    x: originX + width / 2 - ((left + right) / 2) * k,
    y: originY + height / 2 - ((top + bottom) / 2) * k,
  };
}

/** The camera that shows the whole drawing surface. */
export const WHOLE: Camera = { x: 0, y: 0, k: 1 };

/** The union of several shapes' bounds — what a region of districts occupies. */
export function union(shapes: Shape[]): [number, number, number, number] | null {
  if (shapes.length === 0) return null;
  return shapes.reduce<[number, number, number, number]>(
    (box, shape) => [
      Math.min(box[0], shape.bounds[0]),
      Math.min(box[1], shape.bounds[1]),
      Math.max(box[2], shape.bounds[2]),
      Math.max(box[3], shape.bounds[3]),
    ],
    [...shapes[0].bounds],
  );
}
