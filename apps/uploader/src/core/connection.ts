/**
 * Working out, at every start-up, where this installation should be talking.
 *
 * `deployment.ts` describes the four layers; `store.ts` holds the answer between
 * runs; this is the part that actually runs the ladder, because two of the four
 * layers need the network and so cannot live in a file reader.
 *
 * The ordering rule worth stating once, plainly: **an administrator outranks the
 * programme.** Somebody who has pointed this machine at a specific address has
 * done it for a reason — a staging server, a laboratory behind a different
 * gateway, a deployment mid-migration — and a discovery document must not
 * quietly undo that on the next restart. Every other source may be refreshed,
 * including an address that arrived from a discovery document before, because
 * refreshing that is the mechanism working as intended rather than overriding
 * anybody.
 */

import { fetchDeployment } from "./discovery";
import type { ConnectionSource, UploaderState } from "./store";

export interface ResolvedConnection {
  /** The state as it should now be stored, or `null` when nothing changed. */
  next: UploaderState | null;
  /** What happened, for the log and the connection panel. */
  outcome:
    | "already-set"
    | "adopted-from-discovery"
    | "redirected-by-programme"
    | "administrator-address-kept"
    | "discovery-unreachable"
    | "needs-enrollment";
  detail: string;
}

/**
 * Bring `state` up to date with what the programme currently says.
 *
 * Never throws and never blocks start-up on the network: every failure path
 * leaves the stored address alone and reports why. A laboratory that cannot
 * reach the discovery host must still be able to open the application and work
 * offline against the address it already had — that is the whole reason this
 * software exists on a desktop rather than in a browser.
 */
export async function resolveConnection(state: UploaderState): Promise<ResolvedConnection> {
  const stored = state.apiUrl.trim();
  const discovery = state.discoveryUrl.trim();

  // An address set by hand is the one thing the programme does not get to
  // change. Confirming it against discovery anyway would only produce a
  // message telling the administrator they are wrong about their own network.
  if (stored && state.connectionSource === "administrator") {
    return {
      next: null,
      outcome: "administrator-address-kept",
      detail: `Using the address set on this computer: ${stored}`,
    };
  }

  if (!discovery) {
    if (stored) {
      return {
        next: null,
        outcome: "already-set",
        detail: `Using the address this copy was installed with: ${stored}`,
      };
    }
    return {
      next: null,
      outcome: "needs-enrollment",
      detail: "This computer has not been connected to the programme yet.",
    };
  }

  const document = await fetchDeployment(discovery);
  if (!document.ok) {
    if (stored) {
      return {
        next: null,
        outcome: "discovery-unreachable",
        detail: `${document.reason} Continuing with ${stored}.`,
      };
    }
    return {
      next: null,
      outcome: "needs-enrollment",
      detail: `${document.reason} This computer has no address to fall back on.`,
    };
  }

  const announced = document.data.apiUrl.trim();
  if (!announced) {
    // A reachable discovery host that names no API. Treated as no answer rather
    // than as an instruction to disconnect: a misconfigured document must not
    // be able to take a working laboratory offline.
    if (stored) {
      return {
        next: null,
        outcome: "already-set",
        detail: `The programme named no address, so ${stored} is unchanged.`,
      };
    }
    return {
      next: null,
      outcome: "needs-enrollment",
      detail: "The programme named no address for this computer.",
    };
  }

  const source: ConnectionSource = "discovery";
  const next: UploaderState = {
    ...state,
    apiUrl: announced,
    webUrl: document.data.webUrl.trim() || state.webUrl,
    connectionSource: source,
  };

  if (!stored) {
    return {
      next,
      outcome: "adopted-from-discovery",
      detail: `Connected to the programme at ${announced}.`,
    };
  }
  if (stored !== announced) {
    return {
      next,
      outcome: "redirected-by-programme",
      detail: `The programme has moved: now using ${announced} instead of ${stored}.`,
    };
  }
  return { next: null, outcome: "already-set", detail: `Confirmed the address ${announced}.` };
}

/**
 * Fold a redeemed enrollment code into state.
 *
 * Sets both halves at once, which is the reason a code exists: it is the only
 * layer that can say which facility this machine is as well as where the server
 * is. The facility name and code are *overwritten* rather than defaulted,
 * because somebody has just redeemed a code naming this laboratory, and that is
 * a more recent and more deliberate statement than whatever was there before.
 */
export function applyEnrollment(
  state: UploaderState,
  enrollment: {
    facility: { code: string; name: string };
    deployment: { apiUrl: string; webUrl: string };
  },
): UploaderState {
  return {
    ...state,
    facilityCode: enrollment.facility.code || state.facilityCode,
    facilityName: enrollment.facility.name || state.facilityName,
    apiUrl: enrollment.deployment.apiUrl.trim() || state.apiUrl,
    webUrl: enrollment.deployment.webUrl.trim() || state.webUrl,
    connectionSource: "enrollment-code",
  };
}

/** How the connection panel describes where the address came from. */
export const CONNECTION_SOURCE_LABEL: Record<ConnectionSource, string> = {
  unset: "Not connected",
  administrator: "Set on this computer",
  installer: "Set by the installer",
  discovery: "Supplied by the programme",
  "enrollment-code": "Set by an enrollment code",
};
