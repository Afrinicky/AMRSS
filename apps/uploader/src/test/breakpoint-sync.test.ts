import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { decideBreakpointSync } from "../core/breakpoint-sync";

describe("deciding whether a sign-in replaces the breakpoint table", () => {
  it("takes the programme's table when there is one", () => {
    const action = decideBreakpointSync({ published: 707, held: 0, facilityKeepsItsOwn: false });
    assert.equal(action.kind, "adopt");
  });

  it("takes the programme's table over one loaded here", () => {
    // One set of thresholds across the programme is the point of publishing
    // one, so the national table wins a straight contest.
    const action = decideBreakpointSync({ published: 707, held: 540, facilityKeepsItsOwn: false });
    assert.equal(action.kind, "adopt");
  });

  it("keeps what is loaded here when the platform has published nothing", () => {
    // The regression. This case used to write an empty table over a loaded
    // one, so a laboratory lost its CLSI table at every sign-in and every
    // measurement read as pending until somebody loaded it again.
    const action = decideBreakpointSync({ published: 0, held: 707, facilityKeepsItsOwn: false });
    assert.equal(action.kind, "keep");
    assert.match(action.reason, /published no table/);
  });

  it("keeps the facility's own table where the facility holds an override", () => {
    const action = decideBreakpointSync({ published: 707, held: 540, facilityKeepsItsOwn: true });
    assert.equal(action.kind, "keep");
    assert.match(action.reason, /override/);
  });

  it("does nothing when neither side has a table", () => {
    const action = decideBreakpointSync({ published: 0, held: 0, facilityKeepsItsOwn: false });
    assert.equal(action.kind, "keep");
  });
});
