/**
 * Stage everything the renderer is served out of `dist/renderer`.
 *
 * Two kinds of file end up there. The first is whatever sits beside the
 * renderer's TypeScript — the HTML documents and the stylesheet — which the
 * compiler leaves behind because it only emits JavaScript.
 *
 * The second is the map geometry. ADR-0007 decided that administrative
 * boundaries are projected once, at authoring time, into SVG path strings
 * that both applications bundle: no tiles, no key, nothing fetched from a
 * clinical workstation. `scripts/build_geography.py` writes those two files
 * into the web application's public folder and they are committed there.
 * Copying them at build time rather than keeping a second 640 kB copy under
 * version control is what guarantees the two maps are drawn from the same
 * geometry — a duplicate would diverge the first time the published extent
 * changed and nobody would notice until a pin sat in the wrong district.
 */

import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const uploader = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(uploader, "dist", "renderer");

cpSync(join(uploader, "src", "renderer"), out, {
  recursive: true,
  filter: (path) => !path.endsWith(".ts"),
});

const geography = join(uploader, "..", "web", "public", "geography");
mkdirSync(join(out, "geography"), { recursive: true });
for (const file of ["regions.json", "districts.json"]) {
  const from = join(geography, file);
  // Loud rather than quiet: a missing file here produces an application whose
  // map screen is permanently blank, and the build is the only place that can
  // still say why.
  if (!existsSync(from)) {
    throw new Error(
      `stage-renderer: ${from} is missing. Generate it with scripts/build_geography.py.`,
    );
  }
  cpSync(from, join(out, "geography", file));
}
