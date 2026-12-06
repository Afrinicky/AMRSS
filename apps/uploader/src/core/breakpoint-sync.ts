/**
 * Whether a sign-in replaces this computer's breakpoint table.
 *
 * A pure decision, separate from the fetch, because getting it wrong is both
 * easy and invisible. The first version had one rule — take whatever the
 * platform says — and the platform said nothing, because no deployment had
 * ever published a table. So every sign-in wrote an empty table over the one
 * the laboratory had loaded, every measurement went back to reading PI, and
 * the bench loaded its CLSI table again the next morning, and the morning
 * after that. Nothing logged an error: taking the server's answer was exactly
 * what the code meant to do.
 */

export type SyncAction =
  /** Write the platform's table over whatever is here. */
  | { kind: "adopt"; reason: string }
  /** Leave this computer's table alone. */
  | { kind: "keep"; reason: string };

export interface SyncInputs {
  /** Criteria the platform published. Zero means nothing is published. */
  published: number;
  /** Criteria this computer currently holds. */
  held: number;
  /** The facility has the superadmin's grant to keep its own table. */
  facilityKeepsItsOwn: boolean;
}

export function decideBreakpointSync(inputs: SyncInputs): SyncAction {
  // A grant somebody signed off on. The mechanism exists for the laboratory
  // whose licensed edition differs from the programme's, and syncing over it
  // would revoke the grant silently.
  if (inputs.facilityKeepsItsOwn) {
    return {
      kind: "keep",
      reason: "this laboratory holds an override, so its own table stands",
    };
  }

  // Nothing published is not a decision that there are no thresholds.
  if (inputs.published === 0) {
    return {
      kind: "keep",
      reason:
        inputs.held > 0
          ? "the platform has published no table, so what is loaded here stands"
          : "the platform has published no table and none is loaded here",
    };
  }

  // One set of thresholds across the programme is the point of publishing
  // one: a laboratory interpreting under its own numbers publishes figures
  // that do not mean what the region's mean.
  return { kind: "adopt", reason: "the programme's published table is in force" };
}
