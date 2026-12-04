/**
 * What this installation was pointed at, decided once by whoever installed it.
 *
 * A laboratory scientist should never be asked for a server address. They did
 * not choose it, cannot verify it, and being asked implies the software expects
 * them to know — which is how a person ends up pasting the address of the
 * dashboard they open every day and being told "the server answered 404".
 *
 * So the address is deployment configuration, not a question. It is resolved
 * from four layers, and the first that answers wins:
 *
 * 1. **Set by an administrator after installation** — in the connection panel
 *    the interface keeps behind a deliberate click, or by editing
 *    `deployment.json` beside the application. Highest precedence, because an
 *    administrator who has pointed this machine somewhere specific has done so
 *    for a reason, and a later build default must not quietly override them.
 * 2. **Baked into the installer.** The build writes `deployment.json` from the
 *    programme's own settings, so the software a facility installs already
 *    knows where to send data. This is the normal case.
 * 3. **The programme's discovery document**, fetched from a compiled-in
 *    well-known URL. This is what stops an installer already sitting in a
 *    laboratory from becoming landfill when the programme moves its API,
 *    renames a host or puts a load balancer in front of it: the installer asks
 *    the address it was built with where it should *actually* be talking, and
 *    follows the answer.
 * 4. **An enrollment code**, typed once at first launch. The one layer that can
 *    also say *which facility* this machine is, which no build default can,
 *    because one installer serves every facility in the country.
 *
 * Only if all four come up empty does the sign-in screen say the computer has
 * not been connected yet and to ask IT — rather than presenting an empty box.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface DeploymentDefaults {
  /** Where the surveillance service lives. */
  apiUrl: string;
  /** The dashboard, for "Open the AMRSS website". */
  webUrl: string;
  /**
   * Where to ask which address to use — layer 3 above.
   *
   * Separate from `apiUrl` on purpose. `apiUrl` is where data is sent and can
   * be redirected by the programme at any time; this is the fixed, long-lived
   * home that answers "where should you be sending it now". Keeping them apart
   * is what makes the indirection worth having: if they were the same value, an
   * installer whose API had moved would have nowhere left to ask.
   */
  discoveryUrl: string;
  /** Pre-set for a facility whose installer was prepared for it. */
  facilityCode: string | null;
  facilityName: string | null;
  /** Who to contact when something is wrong — shown instead of a stack trace. */
  supportContact: string | null;
}

export const NO_DEPLOYMENT: DeploymentDefaults = {
  apiUrl: "",
  webUrl: "",
  discoveryUrl: "",
  facilityCode: null,
  facilityName: null,
  supportContact: null,
};

/** File name looked for beside the packaged application and in the project. */
export const DEPLOYMENT_FILE = "deployment.json";

/**
 * The committed fallback, read only when `deployment.json` is absent.
 *
 * It exists so that a checkout of this repository connects to a locally running
 * stack without anybody editing a file first — which is the difference between
 * `npm run dev` working and `npm run dev` presenting a setup screen to a
 * developer who has the API running on the next port.
 *
 * It is deliberately NOT consulted in a packaged build. A shipped installer
 * that silently fell back to `localhost` would reach a laboratory, fail inside
 * `fetch`, and present a button that looks broken — which is strictly worse
 * than the screen that says the machine has not been connected yet. See
 * `readDeploymentDefaults`, which takes that decision as an argument rather
 * than inferring it, so the test suite can exercise both halves.
 */
export const DEPLOYMENT_FALLBACK_FILE = "deployment.default.json";

function parse(path: string): DeploymentDefaults | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<DeploymentDefaults>;
    return {
      apiUrl: trimAddress(parsed.apiUrl),
      webUrl: trimAddress(parsed.webUrl),
      discoveryUrl: trimAddress(parsed.discoveryUrl),
      facilityCode: parsed.facilityCode?.trim() || null,
      facilityName: parsed.facilityName?.trim() || null,
      supportContact: parsed.supportContact?.trim() || null,
    };
  } catch {
    /* a damaged file is treated as absent, and the interface says so */
    return null;
  }
}

/** Addresses arrive with trailing slashes from every direction; one shape here
 * saves every caller from joining paths against a double slash. */
function trimAddress(value: string | undefined): string {
  return (value ?? "").trim().replace(/\/+$/, "");
}

/**
 * Read the deployment file from the first place that has one.
 *
 * Every candidate is a directory the installer or an administrator controls; the
 * file is small, optional, and read once at start-up. A malformed file is
 * ignored rather than fatal — an application that will not open because a
 * configuration file has a stray comma is useless to a laboratory.
 *
 * `allowFallback` is the development/packaged distinction described on
 * `DEPLOYMENT_FALLBACK_FILE`. It is a parameter rather than a call to
 * `app.isPackaged` so that this module stays free of Electron and both halves
 * are testable.
 */
export function readDeploymentDefaults(
  directories: string[],
  allowFallback = false,
): DeploymentDefaults {
  for (const directory of directories) {
    if (!directory) continue;
    const path = join(directory, DEPLOYMENT_FILE);
    if (!existsSync(path)) continue;
    const parsed = parse(path);
    if (parsed) return parsed;
  }

  if (allowFallback) {
    for (const directory of directories) {
      if (!directory) continue;
      const path = join(directory, DEPLOYMENT_FALLBACK_FILE);
      if (!existsSync(path)) continue;
      const parsed = parse(path);
      if (parsed) return parsed;
    }
  }

  return { ...NO_DEPLOYMENT };
}

/** Where the supplied breakpoint table sits, relative to the same directories.
 * Beside the application rather than inside the asar, so a facility can replace
 * it with its own edition without rebuilding anything. */
export const SUPPLIED_BREAKPOINTS = join("breakpoints", "clsi_m100_ed36.csv");

/**
 * The breakpoint table the installer was built with, if it has one.
 *
 * It is deliberately not loaded on first run. A table that appeared by itself is
 * a table nobody chose, and therefore a table nobody checked against the edition
 * their laboratory actually reports under — which is the one thing that must not
 * happen quietly. Settings offers it as a button, next to the other ways of
 * getting a table, and says which edition it is before it is loaded.
 */
export function suppliedBreakpointPath(directories: string[]): string | null {
  for (const directory of directories) {
    if (!directory) continue;
    const path = join(directory, SUPPLIED_BREAKPOINTS);
    if (existsSync(path)) return path;
  }
  return null;
}

/**
 * The blueprint: the printed table's shape with every threshold left out.
 *
 * A different thing from the supplied table above, and the difference is the
 * point. The supplied table carries CLSI's numbers, so whether a deployment may
 * hold it at all depends on that deployment's licence. The blueprint carries
 * none — only the organism groups, the agents, the disk potencies and the
 * layout — so it can ship anywhere, and it turns "AMRSS ships no breakpoints"
 * from a dead end into a form to fill in.
 *
 * One file per edition year. A laboratory adopting the next edition starts from
 * that year's blueprint rather than editing last year's table in place, because
 * every result already interpreted cites the version it was interpreted under
 * and rewriting that in place would silently change what past antibiograms
 * mean.
 */
export const BLUEPRINT_DIRECTORY = "breakpoints";

const BLUEPRINT_PATTERN = /^clsi_m100_blueprint_(\d{4})\.csv$/i;

export interface BlueprintFile {
  path: string;
  /** The edition year, from the file name. */
  edition: string;
}

/**
 * Every blueprint this installation was built with, newest edition first.
 *
 * Plural because adopting a new edition is a yearly event and both are worth
 * having on disk during the changeover: last year's is what current results
 * were interpreted under, this year's is what the laboratory is filling in.
 */
export function blueprintFiles(directories: string[]): BlueprintFile[] {
  const found = new Map<string, string>();
  for (const directory of directories) {
    if (!directory) continue;
    const folder = join(directory, BLUEPRINT_DIRECTORY);
    if (!existsSync(folder)) continue;
    let entries: string[];
    try {
      entries = readdirSync(folder);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const match = BLUEPRINT_PATTERN.exec(entry);
      // First directory wins for a given edition: the search order runs from
      // the packaged application outwards, so a facility's own copy beside the
      // executable takes precedence over the one in the source tree.
      if (match && !found.has(match[1]!)) found.set(match[1]!, join(folder, entry));
    }
  }
  return [...found.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([edition, path]) => ({ edition, path }));
}
