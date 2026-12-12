import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SHIPPED_REPORTING_THRESHOLD } from "../core/analytics";
import { analysisOptions, LocalStore, type UploaderState } from "../core/store";

/* ===========================================================================
   The reporting threshold is the programme's, not the facility's
   ---------------------------------------------------------------------------
   A superadmin publishes one number and every figure on the platform obeys it.
   A laboratory that withheld percentages at its own threshold would read its
   own data differently from the way the platform reads the same data — the one
   thing a surveillance client must not do. These tests are what stop the local
   setting from coming back.
   ========================================================================= */

function directory(): string {
  return mkdtempSync(join(tmpdir(), "amrss-threshold-"));
}

function stored(state: Record<string, unknown>): UploaderState {
  const home = directory();
  writeFileSync(join(home, "uploader-state.json"), JSON.stringify(state));
  return new LocalStore(home).read();
}

test("an installation that has never reached the platform analyses to the shipped threshold", () => {
  const state = new LocalStore(directory()).read();

  assert.equal(state.reportingThreshold, null);
  assert.equal(analysisOptions(state).minimumIsolates, SHIPPED_REPORTING_THRESHOLD);
});

test("the cached platform threshold is the one every analysis runs to", () => {
  const state = stored({
    reportingThreshold: {
      minimumIsolates: 200,
      version: "2026-06-01",
      effectiveFrom: "2026-06-01",
      readAt: "2026-06-01T09:00:00.000Z",
    },
  });

  assert.equal(analysisOptions(state).minimumIsolates, 200);
});

test("a threshold left in an older settings file is not honoured", () => {
  // Files written up to 0.5.5 kept the facility's own number here. Reading one
  // must not resurrect it: the facility keeps its first-isolate decision and
  // nothing else from that object.
  const state = stored({ analysis: { firstIsolateOnly: false, minimumIsolates: 3 } });

  assert.equal(state.analysis.firstIsolateOnly, false);
  assert.equal(analysisOptions(state).minimumIsolates, SHIPPED_REPORTING_THRESHOLD);
  assert.equal((state.analysis as unknown as Record<string, unknown>).minimumIsolates, undefined);
});

test("the facility's first-isolate rule is still the facility's", () => {
  const state = stored({
    analysis: { firstIsolateOnly: false },
    reportingThreshold: {
      minimumIsolates: 50,
      version: "2026-12-12",
      effectiveFrom: "2026-12-12",
      readAt: "2026-12-12T09:00:00.000Z",
    },
  });

  assert.deepEqual(analysisOptions(state), { firstIsolateOnly: false, minimumIsolates: 50 });
});
