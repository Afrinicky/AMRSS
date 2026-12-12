/**
 * The map geometry this installation ships.
 *
 * ADR-0007 decided that administrative boundaries are projected once, at
 * authoring time, into SVG path strings that both applications bundle. The web
 * console reads them from its public folder; the uploader has them staged
 * beside its renderer by `scripts/stage-renderer.mjs`, which copies the same
 * two files rather than keeping a second copy under version control.
 *
 * That copy is the thing worth guarding. Everything else about the map screen
 * fails loudly — a missing endpoint is a notice, a refused request is a
 * message — but geometry that was not staged produces an application that
 * draws nothing and cannot say why, on a machine with no developer near it.
 * These are the assertions the renderer makes and cannot make for itself: the
 * build ran, both levels are there, and each carries the projection parameters
 * a pin is placed from.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/** `dist/test` at run time, so the staged renderer is its sibling. */
const staged = join(__dirname, "..", "renderer", "geography");

interface Shape {
  code: string;
  name: string;
  region?: string;
  d: string;
  centroid: [number, number];
  bounds: [number, number, number, number];
}

interface Staged {
  viewBox: [number, number, number, number];
  projection: Record<string, unknown>;
  attribution: string;
  regions?: Shape[];
  districts?: Shape[];
}

function read(level: "regions" | "districts"): Staged {
  return JSON.parse(readFileSync(join(staged, `${level}.json`), "utf8")) as Staged;
}

test("the build stages both levels of boundary beside the renderer", () => {
  for (const level of ["regions", "districts"] as const) {
    const file = read(level);
    const shapes = file.regions ?? file.districts ?? [];
    assert.ok(shapes.length > 0, `${level} carries no shapes`);
    assert.equal(file.viewBox.length, 4);
    assert.ok(file.attribution.length > 0, `${level} carries no attribution`);
  }
});

test("every shape carries what a map needs to draw and frame it", () => {
  for (const level of ["regions", "districts"] as const) {
    const file = read(level);
    for (const shape of file.regions ?? file.districts ?? []) {
      assert.ok(shape.code.length > 0, `${level}: a shape has no code`);
      assert.ok(shape.name.length > 0, `${level}: ${shape.code} has no name`);
      assert.ok(shape.d.startsWith("M"), `${level}: ${shape.code} has no path`);
      assert.equal(shape.centroid.length, 2, `${level}: ${shape.code} has no centroid`);
      assert.equal(shape.bounds.length, 4, `${level}: ${shape.code} has no bounds`);
      assert.ok(
        shape.bounds[2] > shape.bounds[0] && shape.bounds[3] > shape.bounds[1],
        `${level}: ${shape.code} has empty bounds`,
      );
    }
  }
});

test("a district names the region it belongs to, and a region does not", () => {
  // The map nests without a second lookup: entering a region filters its
  // districts on this field. Districts with no region would simply not appear.
  for (const shape of read("districts").districts ?? []) {
    assert.ok(shape.region, `${shape.code} belongs to no region`);
  }
  const regions = new Set((read("regions").regions ?? []).map((shape) => shape.code));
  for (const shape of read("districts").districts ?? []) {
    assert.ok(regions.has(shape.region!), `${shape.code} names region ${shape.region}, which is not one`);
  }
});

test("the projection parameters a pin is placed from are all present", () => {
  // The renderer reads these rather than restating them, so that the two
  // applications and the build cannot each carry their own copy of a constant
  // that changes whenever the published extent does.
  for (const level of ["regions", "districts"] as const) {
    const projection = read(level).projection;
    for (const key of ["scale", "min_x", "max_y", "offset_x", "offset_y"]) {
      assert.equal(typeof projection[key], "number", `${level}: projection.${key} is missing`);
    }
  }
});
