/**
 * Signing in — online, and when the line is down.
 *
 * One account signs into both halves of AMRSS. The uploader authenticates
 * against the same API the web console does, with the same username and
 * password, and there is no second set of credentials to issue, rotate or
 * forget.
 *
 * The complication is that a laboratory does not stop working when its internet
 * does. In the settings this software is built for, connectivity is intermittent
 * by default — and a uploader that cannot open without a working link is a
 * uploader nobody enters data into. So sign-in has two paths:
 *
 * - **Online.** Credentials go to the API. On success the profile is cached
 *   along with a verifier for the password — never the password — so the same
 *   person can get back in offline.
 * - **Offline.** The password is checked against that verifier locally. It grants
 *   everything that happens on this machine: the grid, validation, corrections,
 *   analysis. It cannot upload, because uploading needs the network by
 *   definition, and the interface says so rather than failing at the last step.
 *
 * Offline sign-in expires. An account deactivated centrally must stop working
 * here too, and the only way an offline machine can honour that is to insist on
 * seeing the server periodically — `offlineGraceDays`, thirty by default.
 *
 * The verifier is scrypt over the password with a per-installation random salt.
 * It is not a second password store to be managed: it can only answer "is this
 * the password that last worked against the server", and it is written with
 * owner-only permissions beside the facility salt.
 */

import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const KDF_COST = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LENGTH = 32;

export interface Profile {
  email: string;
  username: string | null;
  fullName: string;
  role: string;
  facilityId: string | null;
  regionalBlockId: string | null;
  permissions: string[];
  mustChangePassword: boolean;
  /** Where this account's breakpoints come from, and who may change them.
   *
   * Resolved by the server at sign-in rather than inferred here. Whether the
   * table is editable on this machine depends on a grant recorded against the
   * facility, which no amount of reading the permission list can tell you. */
  breakpoints: BreakpointStanding;
  /** The laboratory this account uploads for, as the platform holds it.
   *
   * Authoritative. The uploader used to keep a facility code typed into a
   * settings box, and a typed code can be anything: paste an enrollment code
   * there and every upload is refused for declaring a facility the account is
   * not scoped to. Null for an authority account tied to no one laboratory,
   * and for a platform too old to send it. */
  facility: FacilityIdentity | null;
}

export interface FacilityIdentity {
  id: string;
  code: string;
  name: string;
  district: string | null;
  region: string | null;
  status: string;
  whonetConfigVersion: string | null;
}

export interface BreakpointStanding {
  /** "national" — the table the superadmin publishes for the whole programme —
   * or "facility", when this facility holds a granted override. */
  source: "national" | "facility";
  mayEditLocally: boolean;
  mayPublishNational: boolean;
  mayGrantOverride: boolean;
  /** Shown verbatim where editing is refused, so the interface explains itself
   * instead of presenting a disabled control with no reason attached. */
  refusal: string;
}

/** What an installation assumes before it has heard from the server: the
 * national table, read-only. The safe direction — a laboratory shown a
 * read-only table it may in fact edit asks about it, where one shown editable
 * boxes it may not use loses the work it typed into them. */
export const DEFAULT_BREAKPOINT_STANDING: BreakpointStanding = {
  source: "national",
  mayEditLocally: false,
  mayPublishNational: false,
  mayGrantOverride: false,
  refusal: "",
};

export interface CredentialRecord {
  identifier: string;
  kdfSalt: string;
  verifier: string;
  profile: Profile;
  /** The last time this password was accepted by the server. Offline sign-in is
   * measured from here. */
  lastOnlineAt: string;
  apiUrl: string;
}

export interface Session {
  profile: Profile;
  identifier: string;
  mode: "online" | "offline";
  signedInAt: string;
  /** How long this offline session may still be used, in days. Null online. */
  offlineDaysRemaining: number | null;
}

export type SignInOutcome =
  | { ok: true; session: Session; message: string }
  | { ok: false; code: SignInFailure; message: string; detail?: string };

export type SignInFailure =
  | "no_api_url"
  | "bad_credentials"
  | "locked"
  | "offline_no_cache"
  | "offline_expired"
  | "offline_wrong_password"
  | "no_api_here"
  | "server_error";

export const ROLE_LABELS: Record<string, string> = {
  clinician: "Clinician",
  laboratory_staff: "Laboratory scientist",
  facility_administrator: "Facility administrator",
  district_amr_administrator: "District AMR administrator",
  regional_amr_administrator: "Regional AMR administrator",
  superadmin: "Superadmin",
  // Retired tiers. An account created under one may still exist until the
  // migration that reassigns it has run, and should be named rather than shown
  // as a raw identifier.
  data_steward: "Data steward (retired)",
  auditor: "Auditor (retired)",
  system_administrator: "System administrator (retired)",
};

/** One line on what each role is for, shown beside the name wherever a role is
 * chosen. A bare enum value is a poor thing to put in front of somebody
 * deciding who gets national authority. */
export const ROLE_DESCRIPTIONS: Record<string, string> = {
  superadmin:
    "National authority over the whole programme. Creates regional blocks, "
    + "publishes the breakpoint table every facility interprets against, and "
    + "administers every account.",
  district_amr_administrator:
    "Runs one district: reviews what its laboratories submit and "
    + "administers their accounts. Cannot change how the region operates.",
  regional_amr_administrator:
    "Overall authority within one regional block: enrols its facilities, "
    + "reviews its uploads and administers its accounts.",
  facility_administrator: "Manages the accounts at one laboratory.",
  laboratory_staff:
    "Uploads results and attests quality control for one laboratory — its own, "
    + "and never another's. Reads its district by default.",
  clinician:
    "Reads and filters surveillance; contributes nothing and modifies nothing. "
    + "Reads its district by default.",
  data_steward: "Retired — its work is held by the two administrator tiers.",
  auditor: "Retired — the audit trail is read by the national authority.",
};

export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role.replaceAll("_", " ");
}

/**
 * Tidy an address into the API's base.
 *
 * Two paths are removed because people paste them and neither can be right.
 * `/api/v1/...` is the endpoint rather than the base, and the console's own
 * sign-in path is what a browser's address bar is showing when someone copies
 * from it. Any *other* path is left alone: a deployment may legitimately host
 * the API under a prefix, and silently truncating that would break it.
 */
export function normaliseApiUrl(value: string | null | undefined): string {
  const trimmed = (value ?? "").trim().replace(/\/+$/, "");
  return trimmed
    .replace(/\/api\/v1(\/.*)?$/i, "")
    .replace(/\/(console|signin|sign-in|login|dashboard)(\/.*)?$/i, "")
    .replace(/\/+$/, "");
}

/** Hosts that serve the AMRSS *dashboard*. Pasting one into the uploader is the
 * commonest setup mistake there is: it is the address a laboratory sees every
 * day, and the API — a separate service, because a 64 MB batch cannot go
 * through a serverless function — is the one nobody has in front of them. */
const DASHBOARD_HOST = /(^|\.)(vercel\.app|netlify\.app|pages\.dev)$/i;

export function looksLikeDashboardAddress(value: string): boolean {
  const raw = (value ?? "").trim();
  if (/\/(console|signin|sign-in|dashboard)(\/|$)/i.test(raw)) return true;
  try {
    return DASHBOARD_HOST.test(new URL(raw).hostname);
  } catch {
    return false;
  }
}

/**
 * Whether an address can be reached from a laboratory workstation.
 *
 * The default in a fresh installation used to be `http://localhost:8000`, which
 * is a developer's API and not anybody's server. Signing in against it fails
 * inside fetch, the handler rejects, and the button appears to do nothing at
 * all — the exact failure this check exists to name.
 */
/** What to tell the person at the bench when the service cannot be reached.
 * They did not configure the address, cannot check it, and have work to do: the
 * useful sentence is that the software still works and who to ask. */
export function unreachableMessage(supportContact: string | null): string {
  const ask = supportContact
    ? `Ask ${supportContact} if it continues.`
    : "Ask your IT support if it continues.";
  return `AMRSS could not be reached just now. ${ask}`;
}

export function apiUrlProblem(apiUrl: string): string | null {
  const url = normaliseApiUrl(apiUrl);
  if (url === "") {
    return "No service address is configured for this installation.";
  }
  if (!/^https?:\/\//i.test(url)) {
    return `"${url}" is not a web address. It should start with https:// — for example https://amrss-api.example.org.`;
  }
  if (/^https?:\/\/(localhost|127\.|0\.0\.0\.0)/i.test(url)) {
    return (
      `"${url}" is this computer, not the surveillance server. Enter the address your ` +
      `regional administrator gave you — for example https://amrss-api.example.org.`
    );
  }
  if (looksLikeDashboardAddress(apiUrl)) {
    return (
      `"${apiUrl.trim()}" is the AMRSS dashboard you open in a browser, not the API the ` +
      `uploader submits to. They are two different services. The API address usually ends ` +
      `in .onrender.com — your Regional AMR administrator has it, and it is the AMRSS_API_URL ` +
      `setting on the dashboard's own deployment.`
    );
  }
  return null;
}

/** The message for an address that answers but has no AMRSS API behind it —
 * the dashboard, a company home page, a proxy. Distinguished from a wrong
 * password, which is the user's problem to fix, and from an unreachable server,
 * which is nobody's. */
export function noApiHereMessage(apiUrl: string, status: number): string {
  const base = `${normaliseApiUrl(apiUrl)} answered ${status}, but there is no AMRSS API there.`;
  if (looksLikeDashboardAddress(apiUrl)) {
    return (
      `${base} That address is the dashboard you open in a browser; the uploader needs the ` +
      `API address, which is a different service and usually ends in .onrender.com.`
    );
  }
  return (
    `${base} Check the address with your Regional AMR administrator — it is the same one the ` +
    `dashboard is configured with as AMRSS_API_URL.`
  );
}

export interface FetchOptions {
  timeoutMs?: number;
}

/** The result of one platform call. A value rather than an exception, because
 * every caller here is drawing a screen and has to say something either way. */
export type PlatformResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: string };

/**
 * What went wrong, in words worth showing.
 *
 * FastAPI puts the useful sentence in `detail`, sometimes as a string and
 * sometimes as an object carrying a message and a list of problems — the
 * breakpoint importer answers that way. Both are unwrapped here so a refusal
 * the API took care to phrase well is not replaced by "HTTP 422".
 */
export function describeApiError(status: number, body: unknown): string {
  const detail = (body as { detail?: unknown } | null)?.detail;
  if (typeof detail === "string" && detail.trim()) return detail;
  if (detail && typeof detail === "object") {
    const message = (detail as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  if (Array.isArray(detail) && detail.length > 0) {
    // Pydantic validation errors: one entry per field.
    const first = detail[0] as { loc?: unknown[]; msg?: string };
    const field = Array.isArray(first.loc) ? first.loc[first.loc.length - 1] : null;
    if (first.msg) return field ? `${String(field)}: ${first.msg}` : first.msg;
  }
  if (status === 403) return "Your role does not allow that.";
  if (status === 404) return "Not found, or outside what your account can reach.";
  if (status === 409) return "That conflicts with the current state.";
  return `The platform answered ${status}.`;
}

/** Every network call the uploader makes goes through here, so a laboratory on
 * a slow link waits a stated amount of time and then gets a stated answer. */
export async function apiFetch(
  apiUrl: string,
  path: string,
  init: RequestInit = {},
  options: FetchOptions = {},
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
  try {
    return await fetch(`${normaliseApiUrl(apiUrl)}${path}`, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

export class CredentialStore {
  private readonly path: string;

  constructor(private readonly directory: string) {
    this.path = join(directory, "credentials.json");
  }

  read(): CredentialRecord | null {
    if (!existsSync(this.path)) return null;
    try {
      return JSON.parse(readFileSync(this.path, "utf8")) as CredentialRecord;
    } catch {
      // A corrupt cache must not lock a laboratory out of its own software; it
      // simply means the next sign-in has to happen online.
      return null;
    }
  }

  write(record: CredentialRecord): void {
    mkdirSync(this.directory, { recursive: true });
    writeFileSync(this.path, JSON.stringify(record, null, 2), { mode: 0o600 });
    try {
      chmodSync(this.path, 0o600);
    } catch {
      /* filesystems without POSIX permissions (some Windows volumes) */
    }
  }

  clear(): void {
    if (existsSync(this.path)) writeFileSync(this.path, "null", { mode: 0o600 });
  }
}

export function makeVerifier(password: string): { kdfSalt: string; verifier: string } {
  const salt = randomBytes(16);
  return {
    kdfSalt: salt.toString("hex"),
    verifier: scryptSync(password, salt, KEY_LENGTH, KDF_COST).toString("hex"),
  };
}

export function verifyPassword(password: string, record: CredentialRecord): boolean {
  const expected = Buffer.from(record.verifier, "hex");
  const actual = scryptSync(password, Buffer.from(record.kdfSalt, "hex"), KEY_LENGTH, KDF_COST);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function daysSince(iso: string, now: Date = new Date()): number {
  return (now.getTime() - new Date(iso).getTime()) / 86_400_000;
}

function toProfile(body: Record<string, unknown>): Profile {
  return {
    email: String(body.email ?? ""),
    username: (body.username as string | null) ?? null,
    fullName: String(body.full_name ?? body.email ?? "AMRSS user"),
    role: String(body.role ?? "laboratory_staff"),
    facilityId: (body.facility_id as string | null) ?? null,
    regionalBlockId: (body.regional_block_id as string | null) ?? null,
    permissions: Array.isArray(body.permissions) ? (body.permissions as string[]) : [],
    mustChangePassword: Boolean(body.must_change_password),
    breakpoints: toBreakpointStanding(body.breakpoints),
    facility: toFacilityIdentity(body.facility),
  };
}

/** Null rather than a guess when the platform does not send it: an uploader
 * pointed at an older deployment keeps whatever it already had rather than
 * blanking the facility it has been uploading as. */
function toFacilityIdentity(raw: unknown): FacilityIdentity | null {
  if (!raw || typeof raw !== "object") return null;
  const body = raw as Record<string, unknown>;
  const code = String(body.code ?? "").trim();
  if (!code) return null;
  return {
    id: String(body.id ?? ""),
    code,
    name: String(body.name ?? ""),
    district: (body.district as string | null) ?? null,
    region: (body.region as string | null) ?? null,
    status: String(body.status ?? "active"),
    whonetConfigVersion: (body.whonet_config_version as string | null) ?? null,
  };
}

/** Read the server's answer, falling back to read-only.
 *
 * An uploader talking to a platform that predates this field gets the national,
 * read-only assumption rather than a crash — and rather than an editable table
 * whose edits the server would refuse. */
function toBreakpointStanding(raw: unknown): BreakpointStanding {
  if (!raw || typeof raw !== "object") return DEFAULT_BREAKPOINT_STANDING;
  const body = raw as Record<string, unknown>;
  return {
    source: body.source === "facility" ? "facility" : "national",
    mayEditLocally: Boolean(body.may_edit_locally),
    mayPublishNational: Boolean(body.may_publish_national),
    mayGrantOverride: Boolean(body.may_grant_override),
    refusal: String(body.refusal ?? ""),
  };
}

/**
 * Where the renewal token is kept between runs, so an uploader the computer
 * starts at login can carry on uploading with nobody at the keyboard.
 *
 * Supplied by the main process, which encrypts with the operating system's
 * own store (DPAPI on Windows, for the signed-in Windows user). An
 * implementation that cannot encrypt keeps nothing: a renewal token in plain
 * text beside the state file is not an acceptable price for convenience.
 */
export interface TokenVault {
  save(token: string): void;
  load(): string | null;
  clear(): void;
}

/** What an attempt to resume the saved sign-in came to. */
export type RestoreOutcome =
  /** Signed in, online, as the person who last signed in here. */
  | "restored"
  /** Nothing saved, or nothing to resume it with. */
  | "none"
  /** The platform could not be reached; the saved sign-in is kept for later. */
  | "unreachable"
  /** The platform refused it (expired, or the account deactivated); it is gone. */
  | "expired";

/**
 * The signed-in state of the application.
 *
 * The access token and the password live here and nowhere else: in memory, in
 * the main process, for the length of the run, and never handed to the
 * renderer. The password is held so that an offline session can upgrade
 * itself the moment the link comes back, without asking someone to type it
 * again.
 *
 * The renewal token is the one exception, and only through a `TokenVault`:
 * an uploader that runs from the notification area and uploads as results
 * are entered has to survive the computer restarting overnight. It is
 * encrypted by the operating system for this Windows user, renewed (and so
 * replaced) every forty minutes while online, cleared on sign-out, and
 * refused by the platform once it lapses or the account is deactivated.
 */
export class SessionManager {
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private password: string | null = null;
  private session: Session | null = null;
  /** When the access token was issued, so it can be renewed before it lapses. */
  private tokenAt = 0;

  constructor(
    private readonly credentials: CredentialStore,
    private readonly vault: TokenVault | null = null,
  ) {}

  /** Whether a sign-in from an earlier run is waiting to be resumed. */
  get hasSavedSignIn(): boolean {
    return this.session?.mode !== "online" && Boolean(this.vault?.load());
  }

  private keep(token: string | null): void {
    if (token) this.vault?.save(token);
  }

  get current(): Session | null {
    return this.session;
  }

  get isOnline(): boolean {
    return this.session?.mode === "online";
  }

  get token(): string | null {
    return this.accessToken;
  }

  signOut(): void {
    this.accessToken = null;
    this.refreshToken = null;
    this.password = null;
    this.session = null;
    // Signing out means this computer stops acting for that person, including
    // after a restart.
    this.vault?.clear();
  }

  /**
   * Resume the sign-in saved by an earlier run, with nobody typing anything.
   *
   * Only ever as the account that last signed in online here, whose profile
   * and identifier are already cached. A refusal from the platform is final
   * and the saved token is dropped; a network failure is not, and it is kept
   * to be tried again when the connection returns.
   */
  async restore(apiUrl: string): Promise<RestoreOutcome> {
    if (this.session?.mode === "online") return "restored";
    const saved = this.vault?.load() ?? null;
    const cached = this.credentials.read();
    if (!saved || !cached) return "none";
    if (apiUrlProblem(apiUrl)) return "unreachable";

    let response: Response;
    try {
      response = await apiFetch(apiUrl, "/api/v1/auth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refresh_token: saved }),
      });
    } catch {
      return "unreachable";
    }
    if (response.status === 401 || response.status === 403) {
      this.vault?.clear();
      return "expired";
    }
    if (!response.ok) return "unreachable";

    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const access = String(body.access_token ?? "");
    if (!access) return "unreachable";
    this.accessToken = access;
    this.tokenAt = Date.now();
    this.refreshToken = (body.refresh_token as string | null) ?? saved;
    // The old one was spent by this exchange; only the new one is worth keeping.
    this.keep(this.refreshToken);

    const profile = await this.fetchProfile(apiUrl);
    if (!profile) {
      // Tokens in hand but no profile: keep them, and do not claim a session.
      this.accessToken = null;
      return "unreachable";
    }

    this.credentials.write({ ...cached, profile, lastOnlineAt: new Date().toISOString() });
    this.session = {
      profile,
      identifier: cached.identifier,
      mode: "online",
      signedInAt: new Date().toISOString(),
      offlineDaysRemaining: null,
    };
    return "restored";
  }

  async signIn(
    apiUrl: string,
    identifier: string,
    password: string,
    options: { offlineGraceDays: number; supportContact?: string | null } = {
      offlineGraceDays: 30,
    },
  ): Promise<SignInOutcome> {
    const problem = apiUrlProblem(apiUrl);
    const cached = this.credentials.read();

    if (problem) {
      // Without a usable address there is no online path at all. An installation
      // that has signed in before can still work offline; a fresh one cannot,
      // and the message says which of the two this is — in the words of someone
      // who has a specimen in front of them, not a configuration file.
      return cached
        ? this.signInOffline(identifier, password, cached, options.offlineGraceDays, options)
        : {
            ok: false,
            code: "no_api_url",
            message:
              "This computer has not been connected to AMRSS yet. Ask your IT support to " +
              "finish setting it up — it takes one step, under Connection settings.",
            detail: problem,
          };
    }

    let response: Response;
    try {
      response = await apiFetch(apiUrl, "/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The API reads this key as an identifier and matches it against either
        // an email address or a username, so one box accepts both.
        body: JSON.stringify({ identifier, password }),
      });
    } catch (error) {
      const detail =
        (error as Error).name === "AbortError"
          ? `${normaliseApiUrl(apiUrl)} did not answer within the timeout.`
          : `${normaliseApiUrl(apiUrl)} could not be reached from this computer.`;
      return cached
        ? this.signInOffline(identifier, password, cached, options.offlineGraceDays, options)
        : {
            ok: false,
            code: "offline_no_cache",
            message:
              "AMRSS could not be reached, and nobody has signed in on this computer before, " +
              "so there is nothing to check your password against yet. Connect to the internet " +
              "and sign in once — after that it works offline.",
            detail,
          };
    }

    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;

    if (response.status === 423) {
      return {
        ok: false,
        code: "locked",
        message:
          "This account is locked for a few minutes after several failed attempts. " +
          "Wait a moment and try again.",
        detail: (body.detail as string) ?? "HTTP 423 from the sign-in endpoint.",
      };
    }
    if (response.status === 401) {
      return {
        ok: false,
        code: "bad_credentials",
        message: "That username or password was not recognised. Check them and try again.",
        detail: (body.detail as string) ?? "HTTP 401 from the sign-in endpoint.",
      };
    }
    // A 404 or 405 here is not a server fault: the address is pointing at
    // something that is not this API. Saying "the server answered 404" sends a
    // laboratory to check its password; naming the likely cause sends them to
    // the one field that is actually wrong.
    if (response.status === 404 || response.status === 405) {
      // The address points at something that is not this service. That is a
      // setup problem, and it belongs to IT: the person signing in is told the
      // system is not reachable and who to ask, not what a 404 is.
      return {
        ok: false,
        code: "no_api_here",
        message: unreachableMessage(options.supportContact ?? null),
        detail: noApiHereMessage(apiUrl, response.status),
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        code: "server_error",
        message: unreachableMessage(options.supportContact ?? null),
        detail:
          (body.detail as string) ??
          `The service answered ${response.status} at ${normaliseApiUrl(apiUrl)}.`,
      };
    }

    this.accessToken = String(body.access_token ?? "");
    this.tokenAt = Date.now();
    this.refreshToken = (body.refresh_token as string | null) ?? null;
    this.password = password;
    this.keep(this.refreshToken);

    const profile = await this.fetchProfile(apiUrl);
    if (!profile) {
      return {
        ok: false,
        code: "server_error",
        message: "Signed in, but the server did not return your profile. Try again.",
      };
    }

    const verifier = makeVerifier(password);
    this.credentials.write({
      identifier: identifier.trim().toLowerCase(),
      kdfSalt: verifier.kdfSalt,
      verifier: verifier.verifier,
      profile,
      lastOnlineAt: new Date().toISOString(),
      apiUrl: normaliseApiUrl(apiUrl),
    });

    this.session = {
      profile,
      identifier: identifier.trim(),
      mode: "online",
      signedInAt: new Date().toISOString(),
      offlineDaysRemaining: null,
    };

    return { ok: true, session: this.session, message: `Signed in as ${profile.fullName}.` };
  }

  private signInOffline(
    identifier: string,
    password: string,
    cached: CredentialRecord,
    graceDays: number,
    options: { supportContact?: string | null } = {},
  ): SignInOutcome {
    const offline = "AMRSS cannot be reached at the moment.";
    if (cached.identifier !== identifier.trim().toLowerCase()) {
      return {
        ok: false,
        code: "offline_no_cache",
        message:
          `${offline} While it is offline, only ${cached.identifier} can sign in here — ` +
          `that is the account that last signed in with a connection.`,
        detail: options.supportContact ? `Support contact: ${options.supportContact}` : undefined,
      };
    }

    if (!verifyPassword(password, cached)) {
      return {
        ok: false,
        code: "offline_wrong_password",
        message:
          `${offline} The password does not match the one last used on this computer, ` +
          `so it cannot be checked without a connection.`,
      };
    }

    const elapsed = daysSince(cached.lastOnlineAt);
    if (elapsed > graceDays) {
      return {
        ok: false,
        code: "offline_expired",
        message:
          `${offline} This computer last connected ${Math.floor(elapsed)} days ago, and working ` +
          `offline is allowed for ${graceDays}. Connect to the internet and sign in once to ` +
          `carry on.`,
      };
    }

    this.password = password;
    this.session = {
      profile: cached.profile,
      identifier: cached.identifier,
      mode: "offline",
      signedInAt: new Date().toISOString(),
      offlineDaysRemaining: Math.max(0, Math.floor(graceDays - elapsed)),
    };

    return {
      ok: true,
      session: this.session,
      message:
        `Signed in offline as ${cached.profile.fullName}. Everything on this computer works — ` +
        `your data, the checks and the analysis — and uploading resumes on its own when the ` +
        `connection returns.`,
    };
  }

  /**
   * Promote an offline session once the link returns.
   *
   * Called by the connectivity monitor, not by a person. The password is already
   * in memory from the offline sign-in, so this is silent when it succeeds and
   * leaves the offline session untouched when it does not.
   */
  async upgradeIfPossible(apiUrl: string): Promise<boolean> {
    if (!this.session || this.session.mode === "online" || !this.password) return false;
    const outcome = await this.signIn(apiUrl, this.session.identifier, this.password);
    return outcome.ok && outcome.session.mode === "online";
  }

  private async fetchProfile(apiUrl: string): Promise<Profile | null> {
    if (!this.accessToken) return null;
    try {
      const response = await apiFetch(apiUrl, "/api/v1/auth/me", {
        headers: { authorization: `Bearer ${this.accessToken}` },
      });
      if (!response.ok) return null;
      return toProfile((await response.json()) as Record<string, unknown>);
    } catch {
      return null;
    }
  }

  /**
   * One authenticated call to the platform, with the token handled here.
   *
   * Everything the administrator consoles do goes through this. Three things it
   * takes off every call site:
   *
   * - **The token.** It is held in this object and never leaves the main
   *   process; a caller that had to pass it would be a caller that had to hold
   *   it.
   * - **Expiry.** A 401 mid-session means the access token aged out, not that
   *   the person is no longer who they were. It is refreshed once and the call
   *   is retried, so a console left open over lunch does not throw the user
   *   back to the sign-in screen.
   * - **The failure vocabulary.** Every outcome is a value — `ok`, `status`,
   *   `error` — rather than a mixture of thrown network errors, thrown JSON
   *   parse errors and HTTP statuses that a caller has to remember to check.
   *   A screen that renders half a list because one of those slipped through is
   *   worse than one that says it could not load.
   */
  async request<T>(
    apiUrl: string,
    path: string,
    init: RequestInit = {},
    options: FetchOptions & { retried?: boolean } = {},
  ): Promise<PlatformResult<T>> {
    if (!this.accessToken) {
      return {
        ok: false,
        status: 0,
        error:
          this.session?.mode === "offline"
            ? "This needs a connection to the surveillance platform, and you are working offline."
            : "Sign in to the surveillance platform first.",
      };
    }

    let response: Response;
    try {
      response = await apiFetch(
        apiUrl,
        path,
        {
          ...init,
          headers: {
            authorization: `Bearer ${this.accessToken}`,
            ...(init.body ? { "content-type": "application/json" } : {}),
            ...(init.headers ?? {}),
          },
        },
        options,
      );
    } catch (error) {
      return {
        ok: false,
        status: 0,
        error:
          (error as Error).name === "AbortError"
            ? "The platform did not answer in time."
            : "The platform could not be reached from this computer.",
      };
    }

    if (response.status === 401 && !options.retried && (await this.refresh(apiUrl))) {
      return this.request<T>(apiUrl, path, init, { ...options, retried: true });
    }

    if (response.status === 204) return { ok: true, status: 204, data: undefined as T };

    const body = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) {
      return { ok: false, status: response.status, error: describeApiError(response.status, body) };
    }
    return { ok: true, status: response.status, data: body as T };
  }

  /**
   * Keep the session usable for as long as the uploader runs.
   *
   * An access token lasts an hour and a refresh token a week. An uploader
   * that sits in the notification area sending results as they are entered
   * would otherwise find, an hour after sign-in, that its next automatic
   * upload is refused as unauthenticated — and a week later that nothing can
   * renew it. Renewing ahead of expiry keeps both fresh, because each renewal
   * issues a new refresh token too, and the new one replaces the saved one.
   */
  async keepAlive(apiUrl: string, maxAgeMs = 40 * 60_000): Promise<boolean> {
    if (!this.accessToken || this.session?.mode !== "online") return false;
    if (Date.now() - this.tokenAt < maxAgeMs) return true;
    return this.refresh(apiUrl);
  }

  /** Re-mint the access token from the refresh token. Called when a request
   * comes back 401 mid-session, and ahead of expiry by `keepAlive`. */
  async refresh(apiUrl: string): Promise<boolean> {
    if (!this.refreshToken) return false;
    try {
      const response = await apiFetch(apiUrl, "/api/v1/auth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refresh_token: this.refreshToken }),
      });
      if (response.status === 401 || response.status === 403) {
        // Lapsed, or the account was deactivated. Nothing left to resume.
        this.vault?.clear();
        return false;
      }
      if (!response.ok) return false;
      const body = (await response.json()) as Record<string, unknown>;
      this.accessToken = String(body.access_token ?? "");
      this.tokenAt = Date.now();
      this.refreshToken = (body.refresh_token as string | null) ?? this.refreshToken;
      this.keep(this.refreshToken);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A one-hop code that opens the web console as this same person.
   *
   * The laboratory works in two places on one machine, and asking for the same
   * password twice teaches people to type it into whatever asks. The code is
   * valid for ninety seconds and is exchanged by the console itself.
   */
  async webConsoleUrl(apiUrl: string, webUrl: string): Promise<string | null> {
    if (!this.accessToken || !webUrl.trim()) return null;
    try {
      const response = await apiFetch(apiUrl, "/api/v1/auth/handoff", {
        method: "POST",
        headers: { authorization: `Bearer ${this.accessToken}` },
      });
      if (!response.ok) return null;
      const body = (await response.json()) as { code?: string };
      if (!body.code) return null;
      const base = webUrl.trim().replace(/\/+$/, "");
      return `${base}/console/signin/handoff?code=${encodeURIComponent(body.code)}`;
    } catch {
      return null;
    }
  }
}

/** A liveness probe for the status indicator. Cheap, unauthenticated, and
 * deliberately not the login endpoint: a failed probe must mean "the network or
 * the server is down", never "your password is wrong". */
export async function probeConnectivity(
  apiUrl: string,
  timeoutMs = 8_000,
): Promise<{ online: boolean; latencyMs: number | null; detail: string }> {
  if (apiUrlProblem(apiUrl)) {
    return { online: false, latencyMs: null, detail: "No server address configured." };
  }
  const started = Date.now();
  try {
    const response = await apiFetch(apiUrl, "/health", { method: "GET" }, { timeoutMs });
    const latencyMs = Date.now() - started;
    if (!response.ok) {
      return {
        online: false,
        latencyMs,
        detail: `The server answered ${response.status}.`,
      };
    }
    return { online: true, latencyMs, detail: "Connected to the surveillance platform." };
  } catch (error) {
    return {
      online: false,
      latencyMs: null,
      detail:
        (error as Error).name === "AbortError"
          ? "The server did not answer in time."
          : "No connection to the surveillance platform.",
    };
  }
}
