/**
 * Asking the programme where it lives, and trading a code for a facility.
 *
 * Both calls here happen *before* anybody has signed in, which is what makes
 * them different from everything in `platform.ts`: there is no session to carry,
 * no token to refresh, and no account to be refused for. They are the two
 * questions a freshly installed copy has to answer to be able to show a sign-in
 * screen at all — where is the server, and which laboratory am I.
 *
 * Neither returns a credential. Redeeming an enrollment code yields a facility's
 * identity and the programme's addresses; the person in front of the machine
 * still signs in with their own account afterwards. That is the property that
 * makes it safe for the server to answer these unauthenticated, and it is worth
 * stating here as well as there, because a future change that made redemption
 * return a token would break it from this side.
 */

/** How long to wait before giving up on either call.
 *
 * Short on purpose. These run while a person is looking at a window that cannot
 * proceed without them, and a laboratory's connection is often a phone tether.
 * Eight seconds is long enough for a slow link and short enough that the
 * interface can say "could not reach the programme" before the person decides
 * the software has hung. */
const TIMEOUT_MS = 8_000;

export interface DeploymentDocument {
  apiUrl: string;
  webUrl: string;
  supportContact: string | null;
  minimumUploaderVersion: string;
  enrollmentCodesEnabled: boolean;
}

export interface RedeemedFacility {
  code: string;
  name: string;
  district: string;
  region: string;
}

export interface Enrollment {
  facility: RedeemedFacility;
  deployment: DeploymentDocument;
}

export type DiscoveryResult<T> =
  | { ok: true; data: T }
  | { ok: false; reason: string; reachable: boolean };

/** Addresses arrive with trailing slashes from every direction. */
function base(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

async function request<T>(
  url: string,
  init: RequestInit,
  shape: (body: Record<string, unknown>) => T,
): Promise<DiscoveryResult<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: { accept: "application/json", ...(init.headers ?? {}) },
    });
    let body: Record<string, unknown> = {};
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch {
      /* a non-JSON body is reported by status alone, below */
    }
    if (!response.ok) {
      // `reachable: true` matters to the caller: a 400 from the server is a
      // wrong code, which the person can fix by asking for another, whereas an
      // unreachable host is a network problem they cannot. Telling a laboratory
      // "that code is wrong" when the real trouble is their firewall sends them
      // chasing the wrong thing.
      const detail = typeof body.detail === "string" ? body.detail : null;
      return {
        ok: false,
        reachable: true,
        reason: detail ?? `The programme answered ${response.status}.`,
      };
    }
    return { ok: true, data: shape(body) };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      reachable: false,
      reason: aborted
        ? "The programme did not answer in time."
        : "Could not reach the programme over the network.",
    };
  } finally {
    clearTimeout(timer);
  }
}

function asDeployment(body: Record<string, unknown>): DeploymentDocument {
  return {
    apiUrl: base(String(body.api_url ?? "")),
    webUrl: base(String(body.web_url ?? "")),
    supportContact: (body.support_contact as string | null) || null,
    minimumUploaderVersion: String(body.minimum_uploader_version ?? ""),
    enrollmentCodesEnabled: body.enrollment_codes_enabled !== false,
  };
}

/** Where RFC 8615 says a document describing a host belongs. */
export const DISCOVERY_PATH = "/.well-known/amrss-deployment.json";

/**
 * Ask an address where this programme should actually be reached.
 *
 * Called with whatever address this installation has — the baked one, or the
 * compiled-in discovery URL — and its answer takes precedence over the question,
 * which is the entire point: it lets the programme move its API without
 * reissuing an installer to every laboratory in the country.
 */
export async function fetchDeployment(url: string): Promise<DiscoveryResult<DeploymentDocument>> {
  const target = base(url);
  if (!target) return { ok: false, reachable: false, reason: "No address to ask." };
  return request(`${target}${DISCOVERY_PATH}`, { method: "GET" }, asDeployment);
}

/**
 * Trade an enrollment code for a facility identity and the current addresses.
 *
 * `url` is where to redeem it: the discovery address this installation was built
 * with. A code says which facility, never which server — so there has to be
 * somewhere to present it, and that somewhere is the one thing every installer
 * carries.
 */
export async function redeemEnrollmentCode(
  url: string,
  code: string,
): Promise<DiscoveryResult<Enrollment>> {
  const target = base(url);
  if (!target) {
    return {
      ok: false,
      reachable: false,
      reason: "This installation has no address to redeem a code against.",
    };
  }
  return request(
    `${target}/api/v1/enrollment/redeem`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    },
    (body) => {
      const facility = (body.facility ?? {}) as Record<string, unknown>;
      return {
        facility: {
          code: String(facility.code ?? ""),
          name: String(facility.name ?? ""),
          district: String(facility.district ?? ""),
          region: String(facility.region ?? ""),
        },
        deployment: asDeployment((body.deployment ?? {}) as Record<string, unknown>),
      };
    },
  );
}
