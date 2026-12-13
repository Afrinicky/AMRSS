/**
 * Server-side AMRSS API client.
 *
 * Every call happens on the server and the access token lives in an httpOnly
 * cookie, so the browser never holds it and no surveillance response passes
 * through client-side JavaScript that a browser extension or XSS could read.
 */

import { cookies } from "next/headers";

export const SESSION_COOKIE = "amrss_session";

/**
 * Where the surveillance API lives, read per request rather than at module load.
 *
 * Read at call time so a container image built once can be pointed at a
 * different API by configuration. This is only reliable because `next.config`
 * declares no `env:` block — that setting inlines values into the bundle during
 * `next build`, which previously baked the localhost fallback into the image and
 * made the deployment's own setting inert.
 */
export function apiUrl(): string {
  return process.env.AMRSS_API_URL ?? "http://localhost:8000";
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The API could not be reached at all — as distinct from answering badly.
 *
 * Worth its own type because the two call for opposite responses: a 409 is the
 * system working and refusing something, while this is the system not being
 * there, which on a free tier is usually temporary and fixes itself.
 */
export class ApiUnavailableError extends Error {
  constructor(readonly cause_: unknown) {
    super("The surveillance service could not be reached.");
  }
}

/**
 * How long to wait for the API before giving up on it.
 *
 * Sized against the free tier this runs on. A Render free instance that has
 * been idle for fifteen minutes spins down, and the next request waits roughly
 * a minute while it comes back — Render holds the connection open rather than
 * refusing it, so without a deadline of our own the wait is inherited from
 * whoever runs out of patience first.
 *
 * That has to be us. Vercel's function budget is the hard ceiling (`maxDuration`
 * in the root layout, 60s), and a timeout Vercel raises becomes a platform 504
 * that the dashboard never gets to dress. A timeout we raise a little earlier
 * becomes a page that explains itself and offers to try again.
 *
 * Set close to that ceiling on purpose. A cold Render instance can take most of
 * a minute to answer, and every second shaved off this deadline is a cold start
 * that errors instead of simply loading slowly the once. Because each page now
 * issues its calls concurrently, there is only one round-trip to wait on, so
 * 55s of waiting still leaves room for the render inside the 60s budget.
 */
const API_TIMEOUT_MS = 55_000;

/** Every outbound call, with the deadline and the not-there case handled once. */
async function callApi(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  } catch (error) {
    // fetch rejects for exactly two reasons here: the deadline above, and the
    // connection never being established. Neither carries a status code, and
    // both mean the same thing to the person waiting.
    throw new ApiUnavailableError(error);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;

  const response = await callApi(`${apiUrl()}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init?.headers ?? {}),
    },
    // Surveillance figures change on every accepted upload; a cached antibiogram
    // would quietly contradict the freshness banner shown beside it.
    cache: "no-store",
  });

  if (!response.ok) {
    let detail = response.statusText;
    try {
      const body = await response.json();
      detail = readDetail(body.detail) ?? detail;
    } catch {
      /* response carried no JSON body */
    }
    throw new ApiError(response.status, detail);
  }

  // A 204 carries no body, and calling .json() on one throws. The password
  // change is the first endpoint here to answer that way, and every caller of
  // it failed with a parse error that read as "the password could not be
  // changed" — after the password had in fact been changed.
  if (response.status === 204 || response.headers.get("content-length") === "0") {
    return undefined as T;
  }

  return (await response.json()) as T;
}

/**
 * Read an API error's `detail`, which is not always a string.
 *
 * The refusals worth explaining are exactly the structured ones: a blocked
 * activation carries the list of missing paperwork, and a rejected breakpoint
 * import carries every problem it found. Reading only the string form dropped
 * those and left the caller with the bare status text — "Conflict" in place of
 * "activation requires an MOU execution date".
 */
function readDetail(detail: unknown): string | null {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    const parts = detail.map(readDetail).filter(Boolean);
    return parts.length > 0 ? parts.join("; ") : null;
  }
  if (detail && typeof detail === "object") {
    const record = detail as Record<string, unknown>;
    const message = typeof record.message === "string" ? record.message : null;
    // FastAPI's own validation errors use `msg`.
    const fallback = typeof record.msg === "string" ? record.msg : null;
    const extra = ["missing", "problems"]
      .map((key) => (Array.isArray(record[key]) ? readDetail(record[key]) : null))
      .filter(Boolean)
      .join("; ");
    const head = message ?? fallback;
    if (head && extra) return `${head} (${extra})`;
    return head ?? (extra || null);
  }
  return null;
}

async function send<T>(path: string, method: string, body?: unknown): Promise<T> {
  return request<T>(path, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

export async function login(
  identifier: string,
  password: string,
): Promise<{ access_token: string; refresh_token: string }> {
  const response = await callApi(`${apiUrl()}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // `identifier` is a username or an email; the API accepts either.
    body: JSON.stringify({ identifier, password }),
    cache: "no-store",
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new ApiError(
      response.status,
      typeof body.detail === "string" ? body.detail : "Sign-in failed",
    );
  }
  return response.json();
}

/**
 * Exchange a desktop handoff code for a session.
 *
 * The uploader has already authenticated this person against the same API; the
 * code says so, and lasts ninety seconds. Kept beside `login` because it is the
 * other way a session begins, and both must stay on the server: neither token
 * may reach client-side JavaScript.
 */
export async function exchangeHandoff(
  code: string,
): Promise<{ access_token: string; refresh_token: string }> {
  const response = await callApi(`${apiUrl()}/api/v1/auth/handoff/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
    cache: "no-store",
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new ApiError(
      response.status,
      typeof body.detail === "string" ? body.detail : "This sign-in link is no longer valid.",
    );
  }
  return response.json();
}

/**
 * One row of the breakpoint table, in the template's own field names.
 *
 * Named as the template names them rather than something friendlier, so that
 * what an administrator edits on screen, what the CSV carries and what the
 * engine reads are visibly the same thing.
 */
export interface BreakpointCriterion {
  organism_group: string;
  agent_code: string;
  method: string;
  standard: string;
  table_reference?: string | null;
  tier?: string | null;
  site?: string | null;
  route?: string | null;
  disk_content?: string | null;
  mic_susceptible_max?: string | null;
  mic_sdd_min?: string | null;
  mic_sdd_max?: string | null;
  mic_intermediate_min?: string | null;
  mic_intermediate_max?: string | null;
  mic_resistant_min?: string | null;
  disk_susceptible_min?: number | null;
  disk_sdd_min?: number | null;
  disk_sdd_max?: number | null;
  disk_intermediate_min?: number | null;
  disk_intermediate_max?: number | null;
  disk_resistant_max?: number | null;
  dosage_note?: string | null;
  comment?: string | null;
}

export interface BreakpointDraft {
  version: string;
  label: string | null;
  based_on: string | null;
  criteria_count: number;
  criteria: BreakpointCriterion[];
  /** Everything wrong with the draft as it stands. A draft may be invalid while
   * it is worked on; publishing is what refuses. */
  problems: string[];
}

export interface BreakpointPublished {
  version: string;
  source_edition: string;
  imported: number;
  warnings: string[];
}

export const api = {
  profile: () => request<Profile>("/api/v1/auth/me"),
  antibiogram: (params?: QueryParams) =>
    request<Antibiogram>(`/api/v1/surveillance/antibiogram${queryString(params)}`),
  alerts: (params?: QueryParams) =>
    request<AlertsPayload>(`/api/v1/surveillance/alerts${queryString(params)}`),
  coverage: () => request<Coverage>("/api/v1/surveillance/coverage"),
  reference: () => request<Reference>("/api/v1/surveillance/reference"),
  scope: () => request<Scope>("/api/v1/surveillance/scope"),
  antibioticExplorer: (params?: QueryParams) =>
    request<AntibioticExplorer>(`/api/v1/surveillance/antibiotics${queryString(params)}`),
  organismExplorer: (params?: QueryParams) =>
    request<OrganismExplorer>(`/api/v1/surveillance/organisms${queryString(params)}`),
  organismDetail: (id: string, params?: QueryParams) =>
    request<OrganismDetail>(`/api/v1/surveillance/organisms/${id}${queryString(params)}`),
  antibioticDetail: (id: string, params?: QueryParams) =>
    request<AntibioticDetail>(`/api/v1/surveillance/antibiotics/${id}${queryString(params)}`),
  specimenExplorer: (params?: QueryParams) =>
    request<SpecimenExplorer>(`/api/v1/surveillance/specimens${queryString(params)}`),

  // Administration. Every one of these is permission-gated at the API; the
  // console only ever hides links, never enforces (SDD 7).
  blocks: () => request<Block[]>("/api/v1/admin/blocks"),
  districts: (params?: QueryParams) =>
    request<DistrictRef[]>(`/api/v1/admin/districts${queryString(params)}`),
  facilities: (params?: QueryParams) =>
    request<AdminFacility[]>(`/api/v1/admin/facilities${queryString(params)}`),
  mappings: (params?: QueryParams) =>
    request<CodeMapping[]>(`/api/v1/admin/mappings${queryString(params)}`),
  /** What laboratories have sent, and what is waiting on a decision.
   * Scoped at the API by what the caller may review: a district's batches, a
   * region's, or every one. */
  batches: (params?: QueryParams) =>
    request<UploadBatchSummary[]>(`/api/v1/ingestion/batches${queryString(params)}`),
  /** One batch and the quality findings that held it. */
  batch: (batchId: string) =>
    request<UploadBatchDetail>(`/api/v1/ingestion/batches/${batchId}`),
  transitionBatch: (batchId: string, toStatus: string, reason: string) =>
    send<UploadBatchSummary>(`/api/v1/ingestion/batches/${batchId}/transition`, "POST", {
      to_status: toStatus,
      reason,
    }),

  /** Corrections laboratories have proposed to their own register entry.
   * Scoped at the API: a laboratory sees its own, an administrator sees every
   * facility in its scope, and nobody sees past that. */
  facilityChangeRequests: (pendingOnly = false) =>
    request<FacilityChangeRequest[]>(
      `/api/v1/facility/change-requests${pendingOnly ? "?pending_only=true" : ""}`,
    ),
  methodologyVersions: () => request<MethodologyVersionRow[]>("/api/v1/admin/methodology"),

  // The breakpoint table. Reading and editing are separate endpoints because
  // they are separate things: the table in force is what every published figure
  // was computed against, and the draft is what someone is in the middle of
  // correcting. Nothing edits the former.
  breakpointDraft: () => request<BreakpointDraft>("/api/v1/breakpoints/draft"),
  saveBreakpoint: (criterion: BreakpointCriterion) =>
    send<BreakpointDraft>("/api/v1/breakpoints/draft/criteria", "PUT", criterion),
  removeBreakpoint: (scope: Record<string, string>) =>
    send<BreakpointDraft>(
      `/api/v1/breakpoints/draft/criteria${queryString(scope)}`,
      "DELETE",
    ),
  publishBreakpoints: (payload: {
    version: string;
    source_edition: string;
    effective_from: string;
    description?: string;
  }) => send<BreakpointPublished>("/api/v1/breakpoints/draft/publish", "POST", payload),
  settings: () => request<PlatformSettings>("/api/v1/settings"),
  thresholds: () => request<ReportingThresholds>("/api/v1/settings/thresholds"),
  saveThresholds: (payload: { reporting: number; small_cell: number; reason: string }) =>
    send<ReportingThresholds>("/api/v1/settings/thresholds", "PUT", payload),
  // The platform's data headers. Read by every authenticated caller, because a
  // laboratory cannot map its own columns without the list; written by national
  // authority only.
  platformFields: (includeRetired = false) =>
    request<PlatformFields>(
      `/api/v1/platform-fields${includeRetired ? "?include_retired=true" : ""}`,
    ),
  createPlatformField: (payload: {
    label: string;
    description: string;
    group: string;
    data_type: string;
    aliases: string[];
    is_required: boolean;
    transmission: string;
  }) => send<PlatformFields>("/api/v1/platform-fields", "POST", payload),
  updatePlatformField: (
    key: string,
    payload: {
      label?: string;
      description?: string;
      aliases?: string[];
      is_required?: boolean;
      transmission?: string;
      is_active?: boolean;
    },
  ) => send<PlatformFields>(`/api/v1/platform-fields/${encodeURIComponent(key)}`, "PATCH", payload),
  removePlatformField: (key: string) =>
    send<PlatformFields>(`/api/v1/platform-fields/${encodeURIComponent(key)}`, "DELETE"),
  saveSetting: (key: string, value: Record<string, unknown>) =>
    send<PlatformSettings>(`/api/v1/settings/${key}`, "PUT", { value }),
  watchList: () => request<WatchList>("/api/v1/settings/watch-list"),
  map: () => request<MapPayload>("/api/v1/map"),
  saveWatchList: (organismIds: string[]) =>
    send<WatchList>("/api/v1/settings/watch-list", "PUT", { organism_ids: organismIds }),
  dictionarySummary: () => request<DictionarySummary>("/api/v1/admin/dictionary/summary"),
  createDistrict: (regionalBlockId: string, name: string, boundaryCode?: string) =>
    send<DistrictRef>(
      `/api/v1/admin/districts${queryString({
        regional_block_id: regionalBlockId,
        name,
        boundary_code: boundaryCode || undefined,
      })}`,
      "POST",
    ),
  /** Link a block, or a district, to a published shape — or null to unlink.
   * Its own endpoint at the API, with its own audit entry, because saying
   * "this district *is* that polygon" is a different claim from renaming it
   * and a wrong one still looks like a map. */
  setBlockBoundary: (blockId: string, boundaryCode: string | null) =>
    send<Block>(`/api/v1/admin/blocks/${blockId}/boundary`, "PATCH", {
      boundary_code: boundaryCode,
    }),
  setDistrictBoundary: (districtId: string, boundaryCode: string | null) =>
    send<DistrictRef>(`/api/v1/admin/districts/${districtId}/boundary`, "PATCH", {
      boundary_code: boundaryCode,
    }),
  enrollFacility: (payload: FacilityEnrollment) =>
    send<AdminFacility>("/api/v1/admin/facilities", "POST", payload),
  updateFacility: (facilityId: string, payload: Partial<FacilityEnrollment>) =>
    send<AdminFacility>(`/api/v1/admin/facilities/${facilityId}`, "PATCH", payload),
  transitionFacility: (facilityId: string, target: FacilityStatus, reason: string) =>
    send<AdminFacility>(`/api/v1/admin/facilities/${facilityId}/transition`, "POST", {
      target,
      reason,
    }),
  decideFacilityChange: (requestId: string, decision: "approve" | "reject", reason: string) =>
    send<FacilityChangeRequest>(
      `/api/v1/facility/change-requests/${requestId}/${decision}`,
      "POST",
      { reason },
    ),
  /** Codes for facilities in the caller's scope. The plaintext is never
   * returned here — only at the moment of minting, and never again. */
  enrollmentCodes: (includeSpent = false) =>
    request<EnrollmentCode[]>(
      `/api/v1/enrollment/codes?include_spent=${includeSpent ? "true" : "false"}`,
    ),
  mintEnrollmentCode: (payload: { facility_id: string; label: string; max_redemptions?: number }) =>
    send<MintedEnrollmentCode>("/api/v1/enrollment/codes", "POST", payload),
  revokeEnrollmentCode: (codeId: string, reason: string) =>
    send<EnrollmentCode>(`/api/v1/enrollment/codes/${codeId}/revoke`, "POST", { reason }),
  deleteFacility: (facilityId: string, confirm: string) =>
    send<PurgeResult>(`/api/v1/admin/facilities/${facilityId}/delete`, "POST", { confirm }),
  resetData: (scope: "surveillance" | "everything", confirm: string) =>
    send<PurgeResult>("/api/v1/admin/data/reset", "POST", { scope, confirm }),
  nationalOverview: () => request<NationalOverview>("/api/v1/admin/national"),
  users: () => request<AdminUser[]>("/api/v1/admin/users"),
  userScopeOptions: () => request<UserScopeOptions>("/api/v1/admin/users/options"),
  createUser: (payload: UserCreate) => send<AdminUser>("/api/v1/admin/users", "POST", payload),
  updateUser: (userId: string, payload: UserUpdate) =>
    send<AdminUser>(`/api/v1/admin/users/${userId}`, "PATCH", payload),
  resetUserPassword: (userId: string, password: string) =>
    send<AdminUser>(`/api/v1/admin/users/${userId}/reset-password`, "POST", { password }),
  unlockUser: (userId: string) =>
    send<AdminUser>(`/api/v1/admin/users/${userId}/unlock`, "POST"),
  deleteUser: (userId: string, confirm: string) =>
    send<PurgeResult>(`/api/v1/admin/users/${userId}/delete`, "POST", { confirm }),
  setUserViewScope: (userId: string, view_scope: string | null, reason = "") =>
    send<AdminUser>(`/api/v1/admin/users/${userId}/view-scope`, "POST", { view_scope, reason }),
  setUserGrant: (
    userId: string,
    permission: string,
    effect: "grant" | "revoke" | null,
    reason = "",
  ) =>
    send<AdminUser>(`/api/v1/admin/users/${userId}/grants`, "POST", {
      permission,
      effect,
      reason,
    }),
  accessCatalogue: () => request<AccessCatalogue>("/api/v1/admin/access"),
  createRole: (payload: RoleWrite) =>
    send<RoleInfo>("/api/v1/admin/access/roles", "POST", payload),
  editRole: (roleId: string, payload: RoleEdit) =>
    send<RoleInfo>(`/api/v1/admin/access/roles/${roleId}`, "PATCH", payload),
  deleteRole: (roleId: string, confirm: string) =>
    send<{ message: string }>(`/api/v1/admin/access/roles/${roleId}/delete`, "POST", { confirm }),
  createBlock: (payload: BlockCreate) =>
    send<Block>("/api/v1/admin/blocks", "POST", payload),

  deleteDistrict: (districtId: string, confirm: string) =>
    send<PurgeResult>(`/api/v1/admin/districts/${districtId}/delete`, "POST", { confirm }),
  deleteBlock: (blockId: string, confirm: string) =>
    send<PurgeResult>(`/api/v1/admin/blocks/${blockId}/delete`, "POST", { confirm }),
  changeOwnPassword: (current_password: string, new_password: string) =>
    send<void>("/api/v1/auth/change-password", "POST", { current_password, new_password }),
  auditTrail: (params?: QueryParams) =>
    request<AuditPage>(`/api/v1/admin/audit${queryString(params)}`),
  qualityDashboard: (params?: QueryParams) =>
    request<QualityDashboard>(`/api/v1/quality/dashboard${queryString(params)}`),
  reports: () => request<ReportSummary[]>("/api/v1/reports"),
  generateReport: (payload: ReportRequest) =>
    send<ReportSummary>("/api/v1/reports", "POST", payload),
  comparison: (params?: QueryParams) =>
    request<Comparison>(`/api/v1/surveillance/comparison${queryString(params)}`),
  trend: (params: QueryParams) =>
    request<Trend>(`/api/v1/surveillance/trend${queryString(params)}`),
  empiricSites: () =>
    request<{ sites: InfectionSite[] }>("/api/v1/surveillance/empiric/sites"),
  empiric: (params: QueryParams) =>
    request<EmpiricResponse>(`/api/v1/surveillance/empiric${queryString(params)}`),
};

/** An infection site and the specimen types that feed it, from the dictionary. */
export interface InfectionSite {
  site: string;
  sterile_site: boolean;
  specimen_type_ids: string[];
}

/** One organism's share of isolates at a site — commonest first in the API. */
export interface OrganismPrevalence {
  organism: DictionaryRef;
  organism_kingdom: "bacteria" | "fungi";
  isolate_count: number;
  percent_of_site: number;
}

/**
 * One agent's estimated empiric coverage at a site (WISCA): each organism's
 * susceptibility weighted by how often it is isolated there. Ranked best first.
 */
export interface AgentCoverage {
  antibiotic: DictionaryRef;
  coverage_percent: number;
  isolates_covered: number;
  organisms_contributing: number;
}

/**
 * The empiric-therapy view for a site: which organisms are commonly isolated,
 * which single agent covers the most cases, and the per-organism antibiogram
 * behind both.
 */
export interface EmpiricResponse {
  site: string;
  sterile_site: boolean;
  total_isolates: number;
  prevalence: OrganismPrevalence[];
  coverage: AgentCoverage[];
  antibiogram: Antibiogram;
}

/**
 * Query parameters, where a value may be repeated.
 *
 * Repetition is how the API takes a set: `age_band=1-4&age_band=5-9` asks for
 * two groups at once. Express it as an array here rather than a comma-joined
 * string, so the shape the URL carries and the shape a page holds are the same
 * thing.
 */
export type QueryParams = Record<string, string | string[] | undefined>;

function queryString(params?: QueryParams): string {
  if (!params) return "";
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const member of value) if (member) search.append(key, member);
    } else if (value) {
      search.set(key, value);
    }
  }
  const rendered = search.toString();
  return rendered ? `?${rendered}` : "";
}

// ---- Response shapes -------------------------------------------------------

export interface Profile {
  /** True while the account uses a password an administrator set. */
  must_change_password?: boolean;
  email: string;
  /** Optional second login handle; null means email-only sign-in. */
  username?: string | null;
  full_name: string;
  role: string;
  facility_id: string | null;
  district_id: string | null;
  regional_block_id: string | null;
  permissions: string[];
}

export interface DictionaryRef {
  id: string;
  code: string;
  name: string;
}

export interface Freshness {
  data_last_updated: string | null;
  coverage_start: string | null;
  coverage_end: string | null;
  facilities_contributing: number;
  facilities_expected: number;
  latest_facility_submission: string | null;
  completeness_percent: number | null;
  is_stale: boolean;
}

/** `state` is authoritative. A cell that is not "reportable" carries no
 * percentage and no counts — the API withholds them rather than trusting the
 * client to hide them. */
export type CellState =
  | "reportable"
  | "below_threshold"
  | "suppressed"
  | "not_tested"
  /** Tested, but no breakpoint table has read the measurements yet. Not a
   *  question of how much data there is, and not fixed by lowering a
   *  threshold. */
  | "awaiting_interpretation";

export interface Cell {
  antibiotic_id: string;
  state: CellState;
  susceptible_percent: number | null;
  resistant_percent: number | null;
  tested: number | null;
  interpretable: number | null;
  confidence_lower: number | null;
  confidence_upper: number | null;
  uncertainty_cue: boolean;
}

export interface AntibiogramRow {
  organism: DictionaryRef;
  organism_kingdom: "bacteria" | "fungi";
  isolate_count: number;
  cells: Cell[];
}

export interface Antibiogram {
  aggregation_level: string;
  rows: AntibiogramRow[];
  antibiotics: DictionaryRef[];
  freshness: Freshness;
  raw_isolate_count: number;
  antibiogram_eligible_count: number;
  minimum_isolates: number;
  small_cell_threshold: number;
  suppression_applied: boolean;
  pending_interpretation_count: number;
  methodology: Record<string, unknown>;
  clinical_framing: string;
}

export interface Signal {
  organism: DictionaryRef;
  antibiotic: DictionaryRef;
  baseline_start: string;
  baseline_end: string;
  baseline_susceptible_percent: number;
  baseline_n: number;
  current_start: string;
  current_end: string;
  current_susceptible_percent: number;
  current_n: number;
  change_percentage_points: number;
  status_label: string;
}

export interface BelowThresholdAlert {
  organism: DictionaryRef;
  antibiotic: DictionaryRef;
  non_susceptible_count: number;
  isolates: number;
  first_seen: string;
  last_seen: string;
  facility_count: number;
  caveat: string;
}

export interface AlertsPayload {
  emerging_signals: Signal[];
  below_threshold_alerts: BelowThresholdAlert[];
  freshness: Freshness;
  note: string;
}

export interface FacilityReporting {
  facility_id: string;
  facility_name: string;
  district_name: string;
  schedule: string;
  expected_interval_days: number;
  last_accepted_upload_at: string | null;
  days_since_last_upload: number | null;
  is_overdue: boolean;
  quality_verified: boolean;
}

export interface Coverage {
  enrolled_facilities: number;
  active_facilities: number;
  reporting_this_week: number;
  reporting_this_month: number;
  overdue_facilities: number;
  isolates_this_month: number;
  districts_covered: number;
  districts_total: number;
  /** Active facilities whose QC/EQA is not currently valid. A compliance figure
   *  for follow-up — their data still counts towards every figure. */
  facilities_quality_noncompliant: number;
  facilities: FacilityReporting[];
}

export interface ScopeRegion {
  id: string;
  name: string;
  /** Key into the bundled geometry, so a region clicked on the map lines up
   * with the region a filter can narrow to. */
  boundary_code: string | null;
}

export interface ScopeDistrict {
  id: string;
  name: string;
  /** Null where the caller may not see facilities. A count is a smaller
   * disclosure than a roster, but it is still one. */
  facility_count: number | null;
}

export interface ScopeFacility {
  id: string;
  code: string;
  name: string;
  district_id: string;
}

/** The geography a caller may filter by. Mirrors what the API will accept, so a
 * selector never offers a choice that would be refused. */
export interface Scope {
  /** One entry means there is nothing to choose: the caller is bounded to it. */
  regions: ScopeRegion[];
  districts: ScopeDistrict[];
  facilities: ScopeFacility[];
  can_select_facility: boolean;
  pinned_facility_id: string | null;
}

export interface Reference {
  organisms: Array<{
    id: string;
    code: string;
    name: string;
    kingdom: string;
    gram_stain: string | null;
    special_importance: boolean;
  }>;
  antibiotics: Array<{
    id: string;
    code: string;
    name: string;
    class: string;
    target_kingdom: string;
    who_aware_category: string | null;
    display_order: number;
  }>;
  specimen_types: Array<{
    id: string;
    code: string;
    name: string;
    infection_site: string;
    sterile_site: boolean;
  }>;
}

export interface TrendPoint {
  label: string;
  bucket_start: string;
  bucket_end: string;
  susceptible_percent: number | null;
  isolate_count: number;
  sufficient: boolean;
  confidence_lower: number | null;
  confidence_upper: number | null;
}

export interface Trend {
  organism: DictionaryRef;
  antibiotic: DictionaryRef;
  bucket: string;
  minimum_isolates: number;
  points: TrendPoint[];
  freshness: Freshness;
  clinical_framing: string;
}

export interface AntibioticProfile {
  antibiotic: DictionaryRef;
  susceptible_percent: number;
  intermediate_percent: number;
  resistant_percent: number;
  tested: number;
  interpretable: number;
  organism_count: number;
}

export interface AntibioticExplorer {
  profiles: AntibioticProfile[];
  minimum_isolates: number;
  freshness: Freshness;
  pooling_caveat: string;
  clinical_framing: string;
}

export interface SiteCount {
  infection_site: string;
  isolate_count: number;
  percent_of_organism: number;
}

export interface OrganismSites {
  organism: DictionaryRef;
  organism_kingdom: "bacteria" | "fungi";
  isolate_count: number;
  percent_of_total: number;
  principal_site: string | null;
  sites: SiteCount[];
  withheld_isolates: number;
}

export interface SpecimenCount {
  specimen_type: DictionaryRef;
  infection_site: string;
  sterile_site: boolean;
  isolate_count: number;
  percent_of_total: number;
}

export interface SpecimenExplorer {
  specimens: SpecimenCount[];
  total_isolates: number;
  withheld_isolates: number;
  freshness: Freshness;
  clinical_framing: string;
}

export interface OrganismExplorer {
  organisms: OrganismSites[];
  total_isolates: number;
  infection_sites: string[];
  freshness: Freshness;
  clinical_framing: string;
}

// ---- Administration --------------------------------------------------------

export type FacilityStatus =
  | "pending"
  | "under_verification"
  | "active"
  | "suspended"
  | "inactive"
  | "retired";

export interface Block {
  id: string;
  code: string;
  name: string;
  governing_body: string;
  status: string;
  activated_on: string | null;
  whonet_config_standard: string | null;
  district_count: number;
  facility_count: number;
  /** The published shape this block is drawn as, or null where nobody has
   * linked it. Null is why a map comes back grey. */
  boundary_code: string | null;
}

/** A new regional block, and the districts it starts with.
 *
 * `districts` is part of the same call on purpose: a block with no districts
 * cannot enrol anybody, so creating them together keeps onboarding one
 * administrative act rather than a checklist somebody half-finishes. */
export interface BlockCreate {
  code: string;
  name: string;
  governing_body: string;
  whonet_config_standard?: string | null;
  boundary_code?: string | null;
  districts: string[];
}

/** An outstanding or spent enrollment code, as its issuer sees it.
 *
 * Note what is absent: the code. Only its hash was kept, so it cannot be shown
 * again — the same reason a password cannot be, applied to a thing that names a
 * facility. `code_hint` is the one group that makes a list tellable apart. */
export interface EnrollmentCode {
  id: string;
  facility_id: string;
  facility_code: string;
  facility_name: string;
  code_hint: string;
  label: string | null;
  issued_by_label: string;
  issued_at: string;
  expires_at: string;
  max_redemptions: number;
  redemption_count: number;
  last_redeemed_at: string | null;
  revoked_at: string | null;
  revoked_reason: string | null;
  /** outstanding | spent | expired | revoked. Computed from the clock, because
   * "spent" and "expired" are different answers to "why will this not work". */
  state: string;
}

/** The one response that carries the code itself, returned once at minting. */
export interface MintedEnrollmentCode {
  code: string;
  shown_once: boolean;
  summary: EnrollmentCode;
}

/** A correction a laboratory has proposed to its own entry in the register.
 *
 * `proposed` and `previous` hold only the fields the request actually changes,
 * keyed by column name, so a request correcting one coordinate is not also a
 * silent re-assertion of the name. `stale` means the register moved underneath
 * it: whoever approves is looking at a different change from the one sent. */
export type BatchStatus =
  | "staged"
  | "qc_hold"
  | "accepted"
  | "quarantined"
  | "retracted"
  | "rejected";

export interface UploadBatchSummary {
  id: string;
  facility_code: string;
  facility_name: string;
  uploaded_at: string;
  status: BatchStatus;
  record_count: number;
  accepted_isolate_count: number;
  uploader_version: string;
  coverage_start: string | null;
  coverage_end: string | null;
  finding_count: number;
  decision_reason: string | null;
  decided_at: string | null;
  /** Which decisions this account may record on this batch, as the API
   * computes them — so the page never offers a button the server refuses. */
  available_transitions: BatchStatus[];
}

export interface BatchFinding {
  id: string;
  code: string;
  severity: "info" | "warning" | "error";
  message: string;
  affected_record_count: number;
  resolved_at: string | null;
  resolution_note: string | null;
}

export interface UploadBatchDetail extends UploadBatchSummary {
  findings: BatchFinding[];
}

export interface FacilityChangeRequest {
  id: string;
  facility_id: string;
  facility_code: string;
  facility_name: string;
  status: "pending" | "approved" | "rejected" | "withdrawn";
  reason: string;
  requested_at: string;
  requested_by: string | null;
  proposed: Record<string, string | number | null>;
  previous: Record<string, string | number | null>;
  decided_at: string | null;
  decided_by: string | null;
  decision_reason: string | null;
  stale: boolean;
}

export interface AdminFacility {
  id: string;
  code: string;
  name: string;
  district_id: string;
  district_name: string;
  regional_block_id: string;
  status: FacilityStatus;
  whonet_config_version: string | null;
  upload_schedule: string;
  upload_interval_days: number | null;
  mou_signed_on: string | null;
  mou_reference: string | null;
  enrollment_notes: string | null;
  last_accepted_upload_at: string | null;
  qc_status: string;
  eqa_status: string;
  available_transitions: FacilityStatus[];
  blocking_activation: string[];
  /** Decimal degrees, WGS 84. Null together — a facility either has a position
   * or it does not; one without is drawn at its district's centroid. */
  latitude: number | null;
  longitude: number | null;
}

/** One region as national authority sees it: whether it is functioning, not
 * what its organisms are doing. */
export interface RegionOversight {
  id: string;
  code: string;
  name: string;
  governing_body: string;
  status: string;
  activated_on: string | null;
  district_count: number;
  districts_reporting: number;
  facility_count: number;
  active_facilities: number;
  reporting_this_week: number;
  overdue_facilities: number;
  quality_noncompliant: number;
  isolates_this_month: number;
  last_submission_at: string | null;
  account_count: number;
}

export interface NationalOverview {
  regions: RegionOversight[];
  unscoped_accounts: number;
}

export interface AdminUser {
  id: string;
  email: string;
  username: string | null;
  full_name: string;
  role: string;
  facility_id: string | null;
  facility_name: string | null;
  district_id: string | null;
  district_name: string | null;
  regional_block_id: string | null;
  is_active: boolean;
  last_login_at: string | null;
  /** Inside an automatic lockout window. Distinct from inactive, which is a
   * decision somebody made. */
  is_locked: boolean;
  must_change_password: boolean;
  /** What the account actually holds: its role's permissions (or its custom
   * role's), plus what has been granted to it, minus what has been revoked.
   * What the API will enforce, not what the role table says in the abstract. */
  permissions: string[];
  /** The role's own set, before the per-account adjustments, so the page can
   * show which of the two a permission comes from. */
  role_permissions: string[];
  granted: string[];
  revoked: string[];
  /** How far the account reads, already resolved, and whether that was set on
   * the account or inherited from its role. */
  view_scope: string;
  view_scope_is_explicit: boolean;
  role_definition_id: string | null;
  role_definition_name: string | null;
  /** Whether this caller may act on this account at all. */
  editable: boolean;
  /** What this caller may grant or revoke on this account, and the widest view
   * it may give it. Per row, because it depends on both parties. */
  grantable_permissions: string[];
  grantable_scopes: string[];
}

/** One assignable role, described well enough to be chosen from.
 *
 * The description is the server's rather than the console's, because both
 * consoles show it and a role whose meaning changed in one and not the other
 * would be worse than a role with no description at all. */
export interface RoleOption {
  value: string;
  label: string;
  description: string;
  /** Which scope selector the form needs: "optional" means none is required. */
  scope: "facility" | "district" | "block" | "optional";
}

export interface CustomRoleOption {
  id: string;
  name: string;
  description: string;
  /** The tier it is defined on, so the page offers it only beside that tier. */
  base_role: string;
}

export interface UserScopeOptions {
  roles: RoleOption[];
  facilities: Array<{ id: string; name: string }>;
  districts: Array<{ id: string; name: string }>;
  blocks: Array<{ id: string; name: string }>;
  /** Empty for everyone but the national authority, which is the only tier
   * that defines or assigns custom roles. */
  custom_roles: CustomRoleOption[];
  /** The view scopes this caller may set, narrowest first. */
  view_scopes: string[];
  /** The caller's own role, so the page can say why the list stops where it
   * does rather than simply appearing short. */
  granting_as: string;
}

/** One permission, described well enough to be handed out deliberately.
 *
 * `grantable` is per caller: false either because they do not hold it, or
 * because it belongs to national authority alone. The page draws its controls
 * from this, so anything marked grantable here is accepted by the grant
 * endpoint and anything not is refused by it — the two are asserted equal in
 * the API's own tests. */
export interface PermissionInfo {
  value: string;
  label: string;
  description: string;
  group: string;
  grantable: boolean;
  national_only: boolean;
}

export interface ViewScopeInfo {
  value: string;
  label: string;
  description: string;
  grantable: boolean;
}

export interface RoleInfo {
  id: string | null;
  key: string;
  name: string;
  description: string;
  is_builtin: boolean;
  is_active: boolean;
  base_role: string;
  permissions: string[];
  default_view_scope: string;
  account_count: number;
  editable: boolean;
  /** For a built-in tier: the permissions the release shipped it with. Equal to
   * `permissions` wherever nobody has changed it, and empty for a custom role,
   * which has no shipped set to differ from. */
  builtin_permissions: string[];
  /** Whether a tier's permissions have been deliberately changed from what the
   * release shipped. */
  is_overridden: boolean;
}

export interface AccessCatalogue {
  permissions: PermissionInfo[];
  groups: string[];
  scopes: ViewScopeInfo[];
  roles: RoleInfo[];
  acting_as: string;
  may_define_roles: boolean;
}

export interface RoleWrite {
  name: string;
  description?: string;
  base_role: string;
  permissions: string[];
  default_view_scope?: string | null;
}

export interface RoleEdit {
  name?: string;
  description?: string;
  permissions?: string[];
  default_view_scope?: string | null;
  is_active?: boolean;
  /** Built-in tiers only: drop the override and go back to the shipped set. */
  restore_builtin?: boolean;
}

export interface UserCreate {
  email: string;
  username?: string | null;
  full_name: string;
  role: string;
  password: string;
  facility_id?: string | null;
  district_id?: string | null;
  regional_block_id?: string | null;
  role_definition_id?: string | null;
  view_scope?: string | null;
}

export interface UserUpdate {
  email?: string;
  /** "" clears the username to email-only login; omit to leave it untouched. */
  username?: string | null;
  full_name?: string;
  role?: string;
  facility_id?: string | null;
  district_id?: string | null;
  regional_block_id?: string | null;
  is_active?: boolean;
  /** Explicitly nullable: null returns the account to its tier's own
   * permission set. National authority only. */
  role_definition_id?: string | null;
}

/** What a delete or reset removed, echoed back so the console can report it. */
export interface PurgeResult {
  deleted: Record<string, number>;
  total: number;
  message: string;
}

export interface DistrictRef {
  id: string;
  name: string;
  regional_block_id: string;
  facility_count: number;
  /** The published shape this district is drawn as, or null. A district with
   * no link is not selectable on the map, and its laboratories have no
   * centroid to fall back to when nobody has recorded their coordinates. */
  boundary_code: string | null;
}


/** A platform setting as the console sees it: the value in force, plus whether
 * anybody has ever changed it. ``is_default`` matters — presenting a shipped
 * guess as a decision somebody made is how a provisional threshold becomes
 * policy by accident. */
export interface PlatformSetting {
  key: string;
  label: string;
  description: string;
  value: Record<string, number | string | string[]>;
  is_default: boolean;
  updated_by: string | null;
  updated_at: string | null;
}

/** One threshold in force, with enough provenance to say where it came from. */
export interface ThresholdReading {
  value: number;
  /** The methodology version or setting that supplied it. */
  source: string;
  /** Still the value the platform shipped with. */
  is_default: boolean;
  effective_from: string | null;
  approved_by: string | null;
}

export interface ReportingThresholds {
  reporting: ThresholdReading;
  small_cell: ThresholdReading;
  map_minimum: ThresholdReading;
  map_amber_at: ThresholdReading;
  map_red_at: ThresholdReading;
  can_edit: boolean;
  published_versions: string[];
  changed_settings: string[];
  notes: string[];
  reporting_range: [number, number];
  small_cell_range: [number, number];
  recommended_small_cell: number;
}

export interface PlatformSettings {
  settings: PlatformSetting[];
  can_edit: boolean;
}

/** One header the platform knows about, and how a facility is to fill it. */
export interface PlatformFieldRow {
  key: string;
  label: string;
  description: string;
  group: string;
  group_label: string;
  data_type: string;
  data_type_label: string;
  /** Whether a facility must map a column onto it before it may upload. */
  is_required: boolean;
  /** Shipped with the platform. Key, section, type and transmission are fixed. */
  is_builtin: boolean;
  /** The reader produces no record without it. Cannot be relaxed or retired. */
  is_essential: boolean;
  transmission: "local" | "surveillance";
  aliases: string[];
  display_order: number;
  is_active: boolean;
  updated_by: string | null;
  updated_at: string | null;
}

export interface PlatformFieldChoice {
  value: string;
  label: string;
}

export interface PlatformFields {
  fields: PlatformFieldRow[];
  can_edit: boolean;
  groups: PlatformFieldChoice[];
  data_types: PlatformFieldChoice[];
  required_count: number;
  changed: string[];
  notes: string[];
}

/** An organism and whether the programme watches it.
 *
 * ``is_watched`` is the editable decision; ``tier`` and ``source`` are facts
 * about the published lists, shown beside it so a decision to stop watching
 * something is made with the evidence in view. */
export interface WatchedOrganism {
  id: string;
  code: string;
  name: string;
  kingdom: string;
  is_watched: boolean;
  tier: string | null;
  source: string | null;
}

export interface WatchList {
  organisms: WatchedOrganism[];
  can_edit: boolean;
}

/* --- The surveillance map ------------------------------------------------
 *
 * Mirrors `amrss/api/routers/mapview.py`. Counts and tones are computed
 * server-side against the caller's scope and the configured bands; the client
 * draws what it is given and decides nothing about what a colour means.
 */

export interface MapBands {
  amber_at: number;
  red_at: number;
  minimum_isolates: number;
}

export interface MapAlert {
  code: string;
  label: string;
  count: number;
  organisms: string[];
}

interface MapPlace {
  isolate_count: number;
  interpretable: number;
  resistant_percent: number | null;
  tone: string;
  alerts: MapAlert[];
  is_syncing: boolean;
}

export interface MapArea extends MapPlace {
  id: string;
  name: string;
  /** Key into the bundled geometry; null until an administrator links it. */
  boundary_code: string | null;
  region_boundary_code: string | null;
  facilities: number;
  reporting_facilities: number;
}

export interface MapOrganismShare {
  name: string;
  interpretable: number;
  resistant_percent: number;
}

export interface MapTrendPoint {
  month: string;
  interpretable: number;
  /** Null where the month is too thin to report — a gap, never a zero. */
  resistant_percent: number | null;
}

/** The detail behind one dot, sent with the map so a hover card is instant. */
export interface MapPatterns {
  susceptible: number;
  intermediate: number;
  resistant: number;
  organisms: MapOrganismShare[];
  trend: MapTrendPoint[];
}

export interface MapFacility extends MapPlace {
  id: string;
  code: string;
  name: string;
  /** Where in enrollment this laboratory is: on the map from the moment it is
   * enrolled, not from its first upload. */
  status: string;
  district_id: string;
  district_boundary_code: string | null;
  region_boundary_code: string | null;
  latitude: number | null;
  longitude: number | null;
  last_upload_at: string | null;
  patterns: MapPatterns;
}

export interface MapPayload {
  /** The widest level this caller may view: national, region, district or facility. */
  ceiling: string;
  home_region_boundary_code: string | null;
  home_district_boundary_code: string | null;
  home_facility_id: string | null;
  bands: MapBands;
  regions: MapArea[];
  districts: MapArea[];
  facilities: MapFacility[];
}

/** What a laboratory supplies when it enrols. Everything past the first three
 * fields can arrive later — but a facility cannot be activated without an MOU
 * date and a WHONET configuration version, and the console says so. */
export interface FacilityEnrollment {
  code: string;
  name: string;
  district_id: string;
  whonet_config_version?: string | null;
  upload_schedule?: string;
  upload_interval_days?: number | null;
  mou_signed_on?: string | null;
  mou_reference?: string | null;
  enrollment_notes?: string | null;
  latitude?: number | null;
  longitude?: number | null;
}

export interface CodeMapping {
  id: string;
  facility_id: string;
  facility_name: string;
  entity_type: string;
  local_code: string;
  local_label: string | null;
  canonical_code: string | null;
  status: string;
  observed_record_count: number;
  review_note: string | null;
}

export interface MethodologyVersionRow {
  id: string;
  component: string;
  version: string;
  description: string;
  effective_from: string;
  is_provisional: boolean;
  regional_block_id: string | null;
  parameter_keys: string[];
  entry_count: number | null;
}

export interface DictionarySummary {
  organisms: number;
  organisms_of_special_importance: number;
  organisms_without_clsi_groups: number;
  antibiotics: number;
  specimen_types: number;
  pending_mappings: number;
}

export interface AuditEntry {
  id: string;
  occurred_at: string;
  actor_label: string;
  actor_role: string | null;
  action: string;
  entity: string;
  entity_id: string | null;
  before_state: Record<string, unknown> | null;
  after_state: Record<string, unknown> | null;
  source_ip: string | null;
  note: string | null;
}

export interface AuditPage {
  entries: AuditEntry[];
  total: number;
  actions: string[];
}

// ---- Quality (SDD 6.5) -----------------------------------------------------

export interface TierState {
  status: string;
  valid_until: string | null;
  days_remaining: number | null;
  source_date: string | null;
}

export interface QualityProfile {
  facility_id: string;
  facility_code: string;
  facility_name: string;
  district_name: string;
  enrollment_status: string;
  whonet_config_version: string | null;
  qc: TierState;
  eqa: TierState;
  compliant: boolean;
  compliance_gaps: string[];
  last_accepted_upload_at: string | null;
  expires_within_days: number | null;
}

export interface QualityDashboard {
  facilities: QualityProfile[];
  contributing: number;
  noncompliant: number;
  expiring_soon: number;
  expiry_warning_days: number;
  qc_validity_days: number;
  eqa_validity_days: number;
  gating_note: string;
}

// ---- Drill-downs (SDD 11.2) ------------------------------------------------

/** Mirrors the antibiogram cell states on purpose: one vocabulary, learned once. */
export type GroupState = "reportable" | "below_threshold" | "suppressed" | "awaiting_interpretation";

export interface BreakdownGroup {
  key: string;
  label: string;
  state: GroupState;
  susceptible_percent: number | null;
  resistant_percent: number | null;
  interpretable: number | null;
  confidence_lower: number | null;
  confidence_upper: number | null;
  isolate_count: number;
}

export interface Breakdown {
  dimension: string;
  description: string;
  groups: BreakdownGroup[];
}

export interface OrganismDetail {
  organism: DictionaryRef;
  organism_kingdom: "bacteria" | "fungi";
  isolate_count: number;
  antibiogram_eligible_count: number;
  agents: BreakdownGroup[];
  breakdown_antibiotic: DictionaryRef | null;
  breakdowns: Breakdown[];
  minimum_isolates: number;
  small_cell_threshold: number;
  suppression_applied: boolean;
  freshness: Freshness;
  methodology: Record<string, unknown>;
  clinical_framing: string;
}

export interface AntibioticDetail {
  antibiotic: DictionaryRef;
  organisms: BreakdownGroup[];
  breakdowns: Breakdown[];
  minimum_isolates: number;
  small_cell_threshold: number;
  suppression_applied: boolean;
  freshness: Freshness;
  pooling_caveat: string;
  methodology: Record<string, unknown>;
  clinical_framing: string;
}

// ---- Reports (SDD 9.7) -----------------------------------------------------

export interface ReportSummary {
  id: string;
  title: string;
  period: "monthly" | "quarterly" | "annual" | "ad_hoc";
  period_start: string;
  period_end: string;
  generated_at: string;
  organism_count: number;
  isolate_count: number;
  facilities_contributing: number;
  facilities_excluded: number;
  notes: string | null;
  formats: string[];
}

export interface ReportRequest {
  period: "monthly" | "quarterly" | "annual" | "ad_hoc";
  /** Any date inside the period, for a scheduled cadence; the calendar bounds
   * are derived at the API. An ad-hoc report states both ends instead. */
  anchor?: string;
  period_start?: string;
  period_end?: string;
  district_id?: string | null;
  facility_id?: string | null;
  notes?: string | null;
}

// ---- Comparison heat map (SDD 11.2) ----------------------------------------

export interface MatrixRow {
  key: string;
  label: string;
  isolate_count: number;
  cells: BreakdownGroup[];
}

export interface Comparison {
  dimension: "district" | "facility";
  organism: DictionaryRef | null;
  antibiotics: DictionaryRef[];
  rows: MatrixRow[];
  minimum_isolates: number;
  small_cell_threshold: number;
  suppression_applied: boolean;
  freshness: Freshness;
  methodology: Record<string, unknown>;
  comparison_caveat: string;
  clinical_framing: string;
}
