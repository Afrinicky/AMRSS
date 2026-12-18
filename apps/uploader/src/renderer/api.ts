/**
 * The renderer's view of the main process.
 *
 * The shapes are declared here rather than imported from `../core`, because the
 * IPC boundary is a serialisation boundary: what crosses it is JSON, and typing
 * it separately is what makes an accidental change to a core type show up as a
 * compile error on this side instead of as an undefined at the bench.
 *
 * Note what is *not* in any of these types: no salt, no access token, no
 * password, no linkage key. The renderer is never given them.
 */

export type Severity = "blocking" | "advisory";
export type Category = "S" | "SDD" | "I" | "R" | "NS" | "PI" | "NI";

export interface SessionInfo {
  fullName: string;
  role: string;
  roleLabel: string;
  email: string;
  username: string | null;
  facilityId: string | null;
  regionalBlockId: string | null;
  permissions: string[];
  mustChangePassword: boolean;
  /** What this account may do to breakpoints, resolved by the server at
   * sign-in. The permission list cannot answer it on its own: local editing
   * also depends on a grant recorded against the facility. */
  breakpoints: BreakpointStanding;
  mode: "online" | "offline";
  offlineDaysRemaining: number | null;
  signedInAt: string;
}

export interface BreakpointStanding {
  source: "national" | "facility";
  mayEditLocally: boolean;
  mayPublishNational: boolean;
  mayGrantOverride: boolean;
  refusal: string;
}

export interface Connectivity {
  online: boolean;
  checkedAt: string | null;
  latencyMs: number | null;
  detail: string;
}

export interface ValidationIssue {
  rowKey: string;
  rowIndex: number;
  severity: Severity;
  code: string;
  field: string | null;
  message: string;
  /** The WHONET column a result-level finding is about. Null for row-level. */
  readingColumn: string | null;
  currentValue: string | null;
  suggestion: { value: string; rationale: string } | null;
}

/** Enough of a flagged row to find the specimen it came from. */
export interface FlaggedRecord {
  rowKey: string;
  rowIndex: number;
  patientIdentifier: string | null;
  specimenNumber: string | null;
  specimenDate: string | null;
  organismCode: string | null;
  specimenTypeCode: string | null;
  blocking: number;
  advisory: number;
}

export interface ValidationReport {
  issues: ValidationIssue[];
  blocking: number;
  advisory: number;
  blockedRowKeys: string[];
  flagged: FlaggedRecord[];
  recordsExamined: number;
  recordsReady: number;
  byCode: Array<{ code: string; severity: Severity; count: number; rows: number }>;
  clearedToUpload: boolean;
  checkedAt: string;
}

export interface CoverageReport {
  measurements: number;
  interpreted: number;
  laboratoryReported: number;
  pending: number;
  notInterpretable: number;
  coveragePercent: number;
  conflicts: number;
  uncovered: Array<{ combination: string; measurements: number }>;
}

/** One WHONET file, and what it contributed to the last read. */
export interface WhonetSource {
  path: string;
  label: string;
  table: string | null;
  recordCount: number;
  excludedCount: number;
  fileModifiedMs: number | null;
  fileSizeBytes: number | null;
  earliest: string | null;
  latest: string | null;
  problem: string | null;
}

export interface WorkspaceSnapshot {
  loaded: boolean;
  problem: string | null;
  path: string | null;
  sources: WhonetSource[];
  readAt: string | null;
  fileModifiedMs: number | null;
  recordCount: number;
  isolates: IsolateCounts | null;
  excludedCount: number;
  excludedByReason: Record<string, number>;
  correctionCount: number;
  fingerprint: string;
  breakpoints: {
    loaded: boolean;
    version: string | null;
    label: string | null;
    source: string;
    syncedAt: string | null;
    criteria: number;
  };
  coverage: CoverageReport | null;
  validation: ValidationReport | null;
}

/** The schedule as it is stored. This is exactly what `settings()` returns. */
export interface Schedule {
  mode: "manual" | "automatic";
  frequency: "on_entry" | "hourly" | "daily" | "weekly" | "monthly" | "interval";
  timeOfDay: string;
  dayOfWeek: number;
  dayOfMonth: number;
  intervalHours: number;
  requireValidation: boolean;
  requireValidatedSignOff: boolean;
  retryMinutes: number;
  /** For "on_entry": how long the file must be still before sending. */
  quietMinutes: number;
}

/**
 * The schedule as the status payload reports it: the stored fields plus the
 * two the main process computes.
 *
 * Kept separate from `Schedule` because it is not what `settings()` returns,
 * and a type that claimed otherwise is how the settings page came to render
 * the word "undefined" at a laboratory.
 */
export interface ScheduleStatus extends Schedule {
  description: string;
  nextRunAt: string | null;
}

/** Which layer of the address ladder supplied the address in force, and
 * whether this machine still needs an enrollment code. See
 * `core/deployment.ts` for the four layers. */
export interface ConnectionStatus {
  source: "unset" | "administrator" | "installer" | "discovery" | "enrollment-code";
  sourceLabel: string;
  discoveryUrl: string;
  /** What the last run of the ladder decided, in a sentence. */
  note: string;
  /** True only when there is nowhere to send data AND somewhere to redeem a
   * code against: asking for a code that cannot be presented anywhere is a
   * dead end dressed up as a form. */
  needsEnrollment: boolean;
}

export interface Status {
  uploaderVersion: string;
  session: SessionInfo | null;
  connectivity: Connectivity;
  facility: { code: string | null; name: string | null };
  apiUrl: string;
  webUrl: string;
  connection: ConnectionStatus;
  setupComplete: boolean;
  /** Whether this facility's columns still answer every compulsory header. */
  mapping: {
    complete: boolean;
    problems: MappingProblem[];
    source: "platform" | "shipped";
    readAt: string | null;
  };
  schedule: ScheduleStatus;
  realtime: { enabled: boolean; pollSeconds: number };
  /** Running in the notification area, and starting with the computer.
   * `supported` is false where the platform has no login item Electron can
   * write — Linux — and `openAtLogin` is what the system reports, not what was
   * asked for. */
  background: {
    runInTray: boolean;
    startAtLogin: boolean;
    supported: boolean;
    openAtLogin: boolean;
  };
  /** When the corner prompt offers to send, and how often it asks again. */
  prompt: { enabled: boolean; settleMinutes: number; remindMinutes: number };
  connectivitySettings: {
    pollSeconds: number;
    audibleAlert: boolean;
    alertIntervalSeconds: number;
  };
  /** The counting rules this facility sets for itself. */
  analysis: { firstIsolateOnly: boolean };
  /**
   * The reporting threshold every percentage is computed against, and where it
   * came from. `shipped` means this installation has never reached the
   * platform, so the installer's number is standing in.
   */
  reportingThreshold: {
    minimumIsolates: number;
    source: "platform" | "shipped";
    version: string | null;
    effectiveFrom: string | null;
    readAt: string | null;
  };
  approval: {
    approvedAt: string;
    approvedBy: string | null;
    recordCount: number;
    blockingAtApproval: number;
  } | null;
  approvalCurrent: boolean;
  /** What the platform does not have yet. Null before a file is read. */
  pending: PendingCount | null;
  /** Null until the platform has been asked, or for another facility. */
  platformStanding: PlatformStanding | null;
  automation: {
    lastAttempt: AutomaticAttempt | null;
    lastChangeAt: string;
    retryAt: string | null;
    running: boolean;
  };
  platformSync: PlatformSyncState;
  /** Rows on the Code mapping screen that need a person. */
  mappingAttention: number;
  gate: { allowed: boolean; reason: string | null; code: string };
  daysUntilDue: number | null;
  lastSyncAt: string | null;
  workspace: WorkspaceSnapshot;
  logIntegrity: { valid: boolean; firstBrokenIndex: number };
  uploadCount: number;
}

/**
 * Records the platform does not have in the form this computer holds them.
 *
 * `total` is the only honest "waiting to upload": Validation's clean-record
 * count includes everything already on the platform.
 */
export interface PendingCount {
  total: number;
  fresh: number;
  amended: number;
  regrouped: number;
  alreadySent: number;
  beforeHistoryStart: number;
}

/** What the platform holds and counts for this laboratory, as it last said. */
export interface PlatformStanding {
  facilityCode: string;
  facilityName: string;
  facilityStatus: string;
  whonetConfigVersion?: string | null;
  inFigures: number;
  heldNew: number;
  heldCorrections: number;
  batchesAwaitingReview: number;
  coverageStart: string | null;
  coverageEnd: string | null;
  lastAcceptedUploadAt: string | null;
  readAt: string;
}

/** How WHONET's rows become the isolates the platform counts. */
export interface IsolateCounts {
  rows: number;
  repeatedRows: number;
  conflicting: number;
  isolates: number;
  ready: number;
  keptHere: number;
}

/** The last time the uploader tried to send on its own, and how it went. */
export interface AutomaticAttempt {
  at: string;
  ok: boolean;
  code: string;
  message: string;
  records: number;
}

/** Where the dictionary, age groups and headers in force came from. */
export interface PlatformSyncState {
  contractVersion: string | null;
  contractReadAt: string | null;
  ageGroups: "builtin" | "platform" | "legacy";
  dictionary: "platform" | "shipped";
  dictionaryVersion: string | null;
  dictionaryReadAt: string | null;
  headersReadAt: string | null;
  /** National authority, signed in and online: may change the platform's dictionary and headers. */
  canEdit: boolean;
}

/* --- Code mapping ---------------------------------------------------------- */

export type MappingStatus =
  | "matched"
  | "auto"
  | "mapped"
  | "needs_decision"
  | "unresolved"
  | "not_in_file"
  | "kept_local"
  | "excluded"
  | "not_mapped";

export type MappingCategoryKey =
  | "headers"
  | "organism"
  | "specimen"
  | "antibiotic"
  | "sex"
  | "careSetting"
  | "ageGroups";

export interface MappingSuggestion {
  code: string;
  name: string;
  confidence: "high" | "medium" | "low";
  reason: string;
}

/** One line of the three-column table: WHONET, the uploader, the platform. */
export interface MappingRow {
  key: string;
  category: MappingCategoryKey;
  group: string | null;
  whonet: { value: string | null; detail: string | null; records: number | null; inFile: boolean };
  uploader: {
    value: string | null;
    label: string | null;
    via: "exact" | "alias" | "mapping" | "value" | "rule" | "none";
  };
  online: {
    value: string | null;
    label: string | null;
    state: "active" | "retired" | "missing" | "sent" | "local" | "fixed";
    detail: string | null;
  };
  status: MappingStatus;
  suggestion: MappingSuggestion | null;
  editable: boolean;
}

export interface MappingCategory {
  key: MappingCategoryKey;
  label: string;
  description: string;
  rows: MappingRow[];
  needsDecision: number;
  autoMapped: number;
}

export interface MappingOverview {
  categories: MappingCategory[];
  needsDecision: number;
  autoMapped: number;
  columns: string[];
  choices: Record<"organism" | "specimen" | "antibiotic", Array<{ code: string; name: string }>>;
}

export interface MappingNotice {
  at: string;
  message: string;
}

export type CodeKind = "organism" | "specimen" | "antibiotic";

export interface Settings {
  facilityCode: string | null;
  facilityName: string | null;
  apiUrl: string;
  webUrl: string;
  whonetDatabasePaths: string[];
  history: { mode: "all" | "from"; from: string | null };
  whonetConfigVersion: string | null;
  astBreakpointStandard: string | null;
  /** Whether this laboratory reads zones, MICs, or both. */
  testingMethod: "disk" | "mic" | "both";
  schedule: Schedule;
  realtime: { enabled: boolean; pollSeconds: number };
  background: { runInTray: boolean; startAtLogin: boolean };
  prompt: { enabled: boolean; settleMinutes: number; remindMinutes: number };
  connectivity: { pollSeconds: number; audibleAlert: boolean; alertIntervalSeconds: number };
  analysis: { firstIsolateOnly: boolean };
  offlineGraceDays: number;
  includeUntestedIsolates: boolean;
  log: UploadLogEntry[];
  /** Where a batch stands now, by batch id, where it has moved since sending. */
  batchOutcomes: Record<string, string>;
  hasSalt: boolean;
  stateDirectory: string;
  profile: Record<string, unknown> | null;
}

export interface UploadLogEntry {
  timestamp: string;
  batchId: string | null;
  recordCount: number;
  status: string;
  checksum: string;
  coverageStart: string;
  coverageEnd: string;
  message: string;
  trigger?: string;
}

export interface FacilityChange {
  id: string;
  facilityId: string;
  facilityCode: string;
  facilityName: string;
  status: "pending" | "approved" | "rejected" | "withdrawn";
  reason: string;
  requestedAt: string;
  requestedBy: string | null;
  proposed: Record<string, string | number | null>;
  previous: Record<string, string | number | null>;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionReason: string | null;
  /** The register moved under this request: one of the fields it proposes no
   * longer holds the value it was proposed against. */
  stale: boolean;
}

export interface CountRow {
  key: string;
  label: string;
  count: number;
  percent: number;
}

export interface SusceptibilityCell {
  tested: number;
  interpretable: number;
  susceptible: number;
  intermediate: number;
  resistant: number;
  susceptiblePercent: number | null;
  resistantPercent: number | null;
  belowThreshold: boolean;
}

export interface Antibiogram {
  antibiotics: Array<{ code: string; name: string; antimicrobialClass: string }>;
  rows: Array<{
    organismCode: string;
    organismName: string;
    isolates: number;
    cells: Record<string, SusceptibilityCell>;
  }>;
  isolateCount: number;
  minimumIsolates: number;
  firstIsolateOnly: boolean;
}

export interface PhenotypeCount {
  key: string;
  label: string;
  description: string;
  isolates: number;
  eligible: number;
  percent: number | null;
}

export interface Overview {
  options: { firstIsolateOnly: boolean; minimumIsolates: number };
  filters: AnalysisFilters;
  available: {
    organisms: Array<{ code: string; name: string; count: number }>;
    specimens: Array<{ code: string; name: string; count: number }>;
    sites: string[];
    wards: string[];
    departments: string[];
    antibiotics: Array<{ code: string; name: string }>;
    months: string[];
  };
  summary: {
    isolates: number;
    firstIsolates: number;
    patients: number;
    organisms: number;
    antibiotics: number;
    results: number;
    interpretable: number;
    pending: number;
    coveragePercent: number;
    resistantPercent: number | null;
    coverageStart: string | null;
    coverageEnd: string | null;
    topOrganisms: CountRow[];
    topSites: CountRow[];
    careSetting: CountRow[];
    monthlyVolume: Array<{ bucket: string; isolates: number; patients: number }>;
    phenotypes: PhenotypeCount[];
  };
  demographics: { sex: CountRow[]; ageBands: CountRow[]; careSetting: CountRow[] };
  specimens: CountRow[];
  sites: CountRow[];
  wards: CountRow[];
  departments: CountRow[];
  organisms: CountRow[];
  volume: Array<{ bucket: string; isolates: number; patients: number }>;
  phenotypes: PhenotypeCount[];
  isolatesInScope: number;
  isolatesAnalysed: number;
}

export interface AntibioticProfile {
  code: string;
  name: string;
  antimicrobialClass: string;
  cell: SusceptibilityCell;
  organismCount: number;
}

export interface TrendResponse {
  resistance: Array<{
    bucket: string;
    isolates: number;
    interpretable: number;
    resistant: number;
    resistantPercent: number | null;
    belowThreshold: boolean;
  }>;
  volume: Array<{ bucket: string; isolates: number; patients: number }>;
}

export interface AnalysisFilters {
  dateFrom?: string | null;
  dateTo?: string | null;
  careSetting?: string | null;
  organismCode?: string | null;
  specimenTypeCode?: string | null;
  infectionSite?: string | null;
  ward?: string | null;
  department?: string | null;
  sex?: string | null;
  ageBand?: string | null;
}

/** One breakpoint as the editable table shows it. */
export interface BreakpointTableRow {
  key: string;
  organismGroup: string;
  agentCode: string;
  agentName: string;
  method: string;
  scope: string;
  susceptible: string;
  intermediate: string;
  resistant: string;
  source: string;
  comment: string;
}

/** One row of the table as CLSI prints it. */
export interface CatalogueRow {
  key: string;
  agentCode: string;
  agentName: string;
  qualifier: string;
  susceptible: string;
  sdd: string;
  intermediate: string;
  resistant: string;
  comment: string;
  /** No threshold typed yet — a place for a number rather than a number. */
  placeholder: boolean;
  values: {
    susceptible: string;
    sddMin: string;
    sddMax: string;
    intermediateMin: string;
    intermediateMax: string;
    resistant: string;
    diskContent: string;
    site: string;
    route: string;
    dosageNote: string;
    comment: string;
    standard: string;
    tableReference: string;
  };
  advisories: string[];
}

export interface CatalogueSection {
  organismGroup: string;
  tableReference: string;
  classes: Array<{ label: string; rows: CatalogueRow[] }>;
  rowCount: number;
  /** How many of this group's rows state thresholds. */
  filled: number;
}

export interface Completeness {
  rows: number;
  filled: number;
  placeholders: number;
  percent: number;
}

export interface Catalogue {
  method: "DISK" | "MIC";
  unit: string;
  loaded: boolean;
  edition: string;
  /** The table's name alone, without the "— synced from…" suffix. */
  editionLabel: string;
  criteria: number;
  shown: number;
  sections: CatalogueSection[];
  onlyUnderOtherMethod: string[];
  organismGroups: string[];
  testingMethod: "disk" | "mic" | "both";
  /** How much of the whole table states thresholds. */
  completeness: Completeness;
  /** The same, over the rows currently shown. */
  shownCompleteness: Completeness;
  /** No thresholds anywhere: a blueprint nobody has started filling in. */
  blueprint: boolean;
  /** Where the table came from, so the page can say whose it is. */
  source: string;
  /** Whether this account may change it here, and why not when it may not. */
  editable: boolean;
  editRefusal: string;
}

export interface BreakpointTable {
  description: string;
  total: number;
  matched: number;
  offset: number;
  rows: BreakpointTableRow[];
}

/** Mirrors main/database.ts. */
export type RowState =
  | "uploaded"
  | "waiting"
  | "corrected"
  | "fix"
  | "repeat"
  | "not-surveillance"
  | "before"
  | "held-out";

export interface DatabaseColumn {
  name: string;
  label: string;
  kind: "text" | "date" | "result";
}

export interface DatabaseFinding {
  code: string;
  severity: "blocking" | "advisory";
  message: string;
  column: string | null;
}

export interface DatabaseRow {
  id: number;
  n: number;
  key: string;
  values: Array<string | null>;
  state: RowState;
  note: string | null;
  findings: DatabaseFinding[];
  sir: Record<string, string>;
  pending: Record<string, string | null>;
}

export interface DatabaseFile {
  label: string;
  path: string;
  table: string;
  writable: boolean;
  fileModifiedMs: number;
  columns: DatabaseColumn[];
  rows: DatabaseRow[];
  counts: Record<RowState, number>;
}

export interface CellEdit {
  id: number;
  column: string;
  before: string | null;
  after: string | null;
}

export interface WriteOutcome {
  ok: boolean;
  message: string;
  changed?: number;
  /** The file changed under the screen: read it again before trying again. */
  conflict?: boolean;
}

export interface Outcome {
  ok: boolean;
  message: string;
  [key: string]: unknown;
}

/** One of the platform's data headers, as the mapping screen needs it. */
export interface DataHeader {
  key: string;
  label: string;
  description: string;
  group: string;
  groupLabel: string;
  dataType: string;
  dataTypeLabel: string;
  isRequired: boolean;
  isBuiltin: boolean;
  isEssential: boolean;
  transmission: "local" | "surveillance";
  aliases: string[];
  displayOrder: number;
  isActive: boolean;
}

/** What is wrong with a proposed mapping, in the order a person would fix it. */
export interface MappingProblem {
  key: string;
  label: string;
  reason: "unmapped" | "absent" | "duplicate";
  detail: string;
}

export interface DetectionResult {
  profile: Record<string, unknown> | null;
  table: string | null;
  availableTables: string[];
  availableColumns: string[];
  unmappedRequired: string[];
  identifyingColumnsPresent: string[];
  agentColumns: Array<{ column: string; code: string; canonicalCode: string; method: string }>;
  recordCount: number;
  /** The mapping detection proposes, for the facility to confirm or correct. */
  mapping: Record<string, string | null>;
  /** The headers it was proposed against. */
  headers: DataHeader[];
}

/* --- The platform, for the administrator consoles ------------------------- */

/** Every platform call answers in this shape: never a thrown error, always a
 * sentence, and the data only when there is data. */
export interface PlatformReply<T> {
  ok: boolean;
  message: string;
  data?: T;
}

/* --- The map ------------------------------------------------------------ */
//
// The platform's own shapes, named as it names them. Snake case here, unlike
// the rest of this file, because the map endpoint is passed through unshaped:
// the bands, the tones and the suppression are the platform's decisions, and
// renaming the fields on the way in would invite a renderer to recompute one.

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

/** A region or a district, as one shape on the map. */
export interface MapArea {
  id: string;
  name: string;
  /** Key into the bundled geometry. Null where nobody has linked this row to a
   * boundary yet, in which case there are figures with nowhere to draw them. */
  boundary_code: string | null;
  region_boundary_code?: string | null;
  isolate_count: number;
  interpretable: number;
  resistant_percent: number | null;
  tone: string;
  facilities: number;
  reporting_facilities: number;
  alerts: MapAlert[];
  is_syncing: boolean;
}

export interface MapOrganismShare {
  name: string;
  interpretable: number;
  resistant_percent: number;
}

export interface MapTrendPoint {
  month: string;
  interpretable: number;
  /** Null where the month is too thin to report. Drawn as a gap, never a zero. */
  resistant_percent: number | null;
}

export interface MapPatterns {
  susceptible: number;
  intermediate: number;
  resistant: number;
  organisms: MapOrganismShare[];
  trend: MapTrendPoint[];
}

export interface MapFacility {
  id: string;
  code: string;
  name: string;
  status: string;
  district_id: string;
  district_boundary_code: string | null;
  region_boundary_code: string | null;
  /** Null where nobody has recorded where this laboratory is. It is drawn at
   * its district's centre and said to be approximate, not dropped. */
  latitude: number | null;
  longitude: number | null;
  isolate_count: number;
  interpretable: number;
  resistant_percent: number | null;
  tone: string;
  alerts: MapAlert[];
  is_syncing: boolean;
  last_upload_at: string | null;
  patterns: MapPatterns;
}

export interface MapPayload {
  /** The widest level this account may view. The map opens here and refuses to
   * zoom out past it. */
  ceiling: string;
  home_region_boundary_code: string | null;
  home_district_boundary_code: string | null;
  home_facility_id: string | null;
  bands: MapBands;
  regions: MapArea[];
  districts: MapArea[];
  facilities: MapFacility[];
}

export interface PlatformUser {
  id: string;
  email: string;
  username: string | null;
  fullName: string;
  role: string;
  facilityId: string | null;
  facilityName: string | null;
  districtId: string | null;
  districtName: string | null;
  regionalBlockId: string | null;
  isActive: boolean;
  isLocked: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  permissions: string[];
  editable: boolean;
}

export interface RoleOption {
  value: string;
  label: string;
  description: string;
  scope: "facility" | "district" | "block" | "optional";
}

export interface ScopeOption {
  id: string;
  name: string;
}

export interface UserOptions {
  roles: RoleOption[];
  facilities: ScopeOption[];
  districts: ScopeOption[];
  blocks: ScopeOption[];
  grantingAs: string;
}

/** One region as national authority reads it. Mirrors ``NationalRegion`` in
 * the main process, which mirrors ``RegionOversight`` on the API. */
export interface NationalRegion {
  id: string;
  code: string;
  name: string;
  governingBody: string;
  status: string;
  activatedOn: string | null;
  districtCount: number;
  districtsReporting: number;
  facilityCount: number;
  activeFacilities: number;
  reportingThisWeek: number;
  overdueFacilities: number;
  qualityNoncompliant: number;
  isolatesThisMonth: number;
  lastSubmissionAt: string | null;
  accountCount: number;
}

export interface NationalOverview {
  regions: NationalRegion[];
  unscopedAccounts: number;
}

export interface PlatformBlock {
  id: string;
  code: string;
  name: string;
  governingBody: string;
  status: string;
  activatedOn: string | null;
  whonetConfigStandard: string | null;
  districtCount: number;
  facilityCount: number;
}

export interface PlatformDistrict {
  id: string;
  name: string;
  regionalBlockId: string;
  facilityCount: number;
}

export interface PlatformFacility {
  id: string;
  code: string;
  name: string;
  districtId: string;
  districtName: string;
  regionalBlockId: string;
  status: string;
  whonetConfigVersion: string | null;
  uploadSchedule: string;
  lastAcceptedUploadAt: string | null;
  qcStatus: string;
  eqaStatus: string;
  availableTransitions: string[];
  blockingActivation: string[];
  breakpointOverrideGranted: boolean;
  breakpointOverrideNote: string | null;
  breakpointOverrideGrantedAt: string | null;
}

export interface PlatformBatch {
  id: string;
  facilityCode: string;
  facilityName: string;
  status: string;
  uploadedAt: string;
  recordCount: number;
  acceptedIsolateCount: number;
  coverageStart: string | null;
  coverageEnd: string | null;
  findingCount: number;
  decisionReason: string | null;
  decidedAt: string | null;
  /** Possibly absent: a platform older than this build does not send it. */
  availableTransitions?: string[];
}

export interface BatchFinding {
  id: string;
  code: string;
  severity: string;
  message: string;
  affectedRecordCount: number;
  resolvedAt: string | null;
  resolutionNote: string | null;
}

export interface PlatformBatchDetail extends PlatformBatch {
  findings: BatchFinding[];
}

export interface PlatformMapping {
  id: string;
  entityType: string;
  facilityCode: string;
  sourceCode: string;
  proposedName: string | null;
  status: string;
  observedCount: number;
}

export interface AuditEntry {
  id: string;
  recordedAt: string;
  action: string;
  entity: string;
  entityId: string | null;
  actor: string;
  note: string | null;
  sourceIp: string | null;
}

export interface Bridge {
  status(): Promise<Status>;
  settings(): Promise<Settings>;
  saveSettings(patch: Record<string, unknown>): Promise<Status>;
  openStateFolder(): Promise<Outcome>;
  apiUrlProblem(url: string): Promise<string | null>;

  signIn(input: {
    identifier: string;
    password: string;
  }): Promise<Outcome & { status: Status; code: string; detail?: string }>;
  testConnection(url: string): Promise<Outcome & { detail?: string }>;
  /** Trade an enrollment code for this machine's facility and the current
   * address. Returns no credential — the person still signs in afterwards. */
  redeemEnrollmentCode(input: { code: string }): Promise<
    Outcome & { reachable?: boolean; facility?: { code: string; name: string; district: string; region: string } }
  >;
  /** Ask the programme again where it lives. */
  refreshConnection(): Promise<Outcome>;
  signOut(): Promise<Status>;
  openWebConsole(): Promise<Outcome>;

  chooseWhonetFile(): Promise<{
    path: string;
    /** Every file chosen, in the order the dialog returned them. */
    paths: string[];
    detection: DetectionResult | null;
    error?: string;
  } | null>;
  /** What is wrong with a mapping as it stands. The same check that decides
   * when the file is confirmed. */
  checkMapping(input: {
    mapping: Record<string, string | null>;
    availableColumns: string[];
  }): Promise<MappingProblem[]>;
  /** Re-open the mapping for the file already in use, without choosing it
   * again. */
  reviewMapping(): Promise<{
    detection: DetectionResult | null;
    path: string | null;
    error?: string;
  }>;
  dataHeaders(input?: { refresh?: boolean }): Promise<{
    headers: DataHeader[];
    /** "platform" once the programme's list has been read, "shipped" until. */
    source: "platform" | "shipped";
    readAt: string | null;
  }>;
  confirmWhonetFile(input: {
    path: string;
    paths?: string[];
    /** The facility's confirmed mapping: platform header → its own column. */
    mapping?: Record<string, string | null>;
    table?: string;
    availableColumns?: string[];
    profile?: unknown;
    /** Keep the files already chosen and add these to them. */
    add?: boolean;
  }): Promise<{
    ok: boolean;
    problems: MappingProblem[];
    message: string;
    status: Status;
  }>;
  removeWhonetFile(input: { path: string }): Promise<{
    ok: boolean;
    message?: string;
    status: Status;
  }>;

  reload(): Promise<Status>;
  databaseFiles(): Promise<Array<{ label: string; path: string; problem: string | null; records: number }>>;
  databaseFile(label: string): Promise<{ ok: true; file: DatabaseFile } | { ok: false; message: string }>;
  databaseLocate(key: string): Promise<{ label: string; id: number } | null>;
  databaseSave(input: { label: string; edits: CellEdit[] }): Promise<WriteOutcome>;
  databaseDelete(input: {
    label: string;
    rows: Array<{ id: number; expected: Record<string, string | null> }>;
  }): Promise<WriteOutcome>;
  databaseApplyCorrections(): Promise<{ ok: boolean; message: string; written?: number; refused?: string[] }>;
  databaseOpenBackups(): Promise<void>;
  databaseDayFirst(): Promise<boolean>;
  databaseDownload(label: string): Promise<Outcome>;

  validationReport(): Promise<ValidationReport | null>;
  correct(input: {
    rowKey: string;
    field: string;
    value: string | null;
    note?: string;
  }): Promise<Outcome>;
  clearCorrection(input: { rowKey: string; field: string }): Promise<Outcome>;
  correctReading(input: {
    rowKey: string;
    column: string;
    value: string | null;
  }): Promise<Outcome>;
  clearReadingCorrection(input: { rowKey: string; column: string }): Promise<Outcome>;
  excludeRow(input: { rowKey: string; reason: string }): Promise<Outcome>;
  restoreRow(input: { rowKey: string }): Promise<Outcome>;
  mappings(): Promise<{
    organism: Record<string, string>;
    specimen: Record<string, string>;
    antibiotic: Record<string, string>;
  }>;
  mapCode(input: { entity: string; from: string; to: string }): Promise<Outcome>;
  unmapCode(input: { entity: string; from: string }): Promise<Outcome>;
  approve(): Promise<Outcome>;

  overview(filters: AnalysisFilters): Promise<Overview>;
  antibiogram(filters: AnalysisFilters): Promise<Antibiogram>;
  antibiotics(filters: AnalysisFilters): Promise<AntibioticProfile[]>;
  trend(input: {
    filters: AnalysisFilters;
    antibioticCode: string;
    bucket: "month" | "quarter";
  }): Promise<TrendResponse>;

  breakpointStatus(): Promise<WorkspaceSnapshot["breakpoints"]>;
  syncBreakpoints(): Promise<Outcome>;
  importBreakpoints(): Promise<Outcome & { problems?: string[] }>;
  suppliedBreakpoints(): Promise<{ available: boolean; label: string }>;
  loadSuppliedBreakpoints(): Promise<Outcome & { problems?: string[] }>;
  blueprints(): Promise<Array<{ edition: string; label: string }>>;
  loadBlueprint(input: { edition?: string }): Promise<Outcome & { problems?: string[] }>;
  newBreakpointEdition(input: { edition: string }): Promise<Outcome>;
  exportBreakpoints(input: { format?: "csv" | "xlsx" }): Promise<Outcome>;
  breakpointTable(request: {
    search?: string;
    method?: string;
    offset?: number;
    limit?: number;
  }): Promise<BreakpointTable>;
  breakpointCatalogue(request: {
    method?: "DISK" | "MIC";
    search?: string;
    organismGroup?: string;
  }): Promise<Catalogue>;
  setBreakpointCell(input: {
    key: string;
    method: "DISK" | "MIC";
    field: string;
    value: string;
  }): Promise<Outcome & { problems?: string[] }>;
  saveBreakpoint(input: {
    criterion: Record<string, unknown>;
    replacing?: string;
  }): Promise<Outcome & { problems?: string[] }>;
  removeBreakpoint(input: { key: string }): Promise<Outcome>;

  exportMappings(): Promise<Outcome>;
  importMappings(): Promise<Outcome & { problems?: string[] }>;
  /** The one Code mapping screen: every header and code, three columns. */
  mappingOverview(): Promise<{
    overview: MappingOverview | null;
    notices: MappingNotice[];
    sync: PlatformSyncState;
    values: Record<"sex" | "careSetting", Array<{ value: string; label: string }>>;
    dictionaryChoices: Record<string, string[]> | null;
    headerGroups: Array<{ value: string; label: string }>;
  }>;
  mappingSetCode(input: { kind: CodeKind; from: string; to: string }): Promise<Outcome>;
  mappingClearCode(input: { kind: CodeKind; from: string }): Promise<Outcome>;
  mappingConfirm(input: { key: string }): Promise<Outcome>;
  mappingSetValue(input: {
    field: "sex" | "careSetting";
    from: string;
    to: string | null;
  }): Promise<Outcome>;
  mappingSetHeader(input: { key: string; column: string | null }): Promise<Outcome>;
  mappingRescan(): Promise<Outcome>;
  mappingSync(): Promise<Outcome>;
  /** National authority only; the platform checks. */
  dictionaryWrite(input: {
    action: "create" | "update" | "retire";
    kind: CodeKind;
    code: string | null;
    values?: Record<string, unknown>;
  }): Promise<Outcome>;
  headersWrite(input: {
    action: "create" | "update" | "retire";
    key: string | null;
    values?: Record<string, unknown>;
  }): Promise<Outcome>;

  prepareUpload(): Promise<{
    ok: boolean;
    message?: string;
    summary?: {
      isolateCount: number;
      amendedCount: number;
      skippedAsAlreadySent: number;
      skippedBeforeHistoryStart: number;
      coverageStart: string;
      coverageEnd: string;
      organismCount: number;
      resultCount: number;
      qcStatus: string;
      compressedBytes: number;
    };
    checksum?: string;
    gate: { allowed: boolean; reason: string | null; code: string };
  }>;
  sendUpload(): Promise<
    Outcome & { batchStatus?: string; findings?: Array<{ code: string; severity: string; message: string }> }
  >;

  exportGrid(input: { mode: string }): Promise<Outcome>;
  exportValidation(): Promise<Outcome>;
  exportAntibiogram(filters: AnalysisFilters): Promise<Outcome>;
  exportAnalytics(filters: AnalysisFilters): Promise<Outcome>;
  exportTrend(input: {
    filters: AnalysisFilters;
    antibioticCode: string;
    bucket: string;
  }): Promise<Outcome>;
  exportHistory(): Promise<Outcome>;

  platformUsers(): Promise<PlatformReply<PlatformUser[]>>;
  platformUserOptions(): Promise<PlatformReply<UserOptions>>;
  platformCreateUser(input: {
    email: string;
    username?: string | null;
    fullName: string;
    role: string;
    password: string;
    facilityId?: string | null;
    districtId?: string | null;
    regionalBlockId?: string | null;
  }): Promise<PlatformReply<unknown>>;
  platformUpdateUser(input: {
    userId: string;
    patch: { email?: string; username?: string | null; fullName?: string; isActive?: boolean };
  }): Promise<PlatformReply<unknown>>;
  platformChangeRole(input: {
    userId: string;
    role: string;
    facilityId?: string | null;
    districtId?: string | null;
    regionalBlockId?: string | null;
    reason?: string;
  }): Promise<PlatformReply<unknown>>;
  platformResetPassword(input: {
    userId: string;
    password: string;
  }): Promise<PlatformReply<unknown>>;
  platformUnlockUser(input: { userId: string }): Promise<PlatformReply<unknown>>;
  platformDeleteUser(input: { userId: string; confirm: string }): Promise<PlatformReply<unknown>>;

  platformNational(): Promise<PlatformReply<NationalOverview>>;
  platformBlocks(): Promise<PlatformReply<PlatformBlock[]>>;
  platformCreateBlock(input: {
    code: string;
    name: string;
    governingBody: string;
    whonetConfigStandard?: string | null;
    districts: string[];
  }): Promise<PlatformReply<unknown>>;
  platformDistricts(input?: {
    regionalBlockId?: string | null;
  }): Promise<PlatformReply<PlatformDistrict[]>>;
  platformCreateDistrict(input: {
    regionalBlockId: string;
    name: string;
  }): Promise<PlatformReply<unknown>>;

  platformFacilities(input?: {
    regionalBlockId?: string | null;
    status?: string | null;
  }): Promise<PlatformReply<PlatformFacility[]>>;
  platformEnrollFacility(input: {
    code: string;
    name: string;
    districtId: string;
    whonetConfigVersion?: string | null;
  }): Promise<PlatformReply<unknown>>;
  platformTransitionFacility(input: {
    facilityId: string;
    target: string;
    reason: string;
  }): Promise<PlatformReply<unknown>>;
  platformSetBreakpointOverride(input: {
    facilityId: string;
    granted: boolean;
    reason: string;
  }): Promise<PlatformReply<unknown>>;

  platformBatches(input?: { status?: string | null }): Promise<PlatformReply<PlatformBatch[]>>;
  platformBatch(input: { batchId: string }): Promise<PlatformReply<PlatformBatchDetail>>;
  facilityChanges(input?: { pendingOnly?: boolean }): Promise<PlatformReply<FacilityChange[]>>;
  proposeFacilityChange(input: Record<string, unknown>): Promise<PlatformReply<unknown>>;
  decideFacilityChange(input: {
    requestId: string;
    decision: "approve" | "reject";
    reason: string;
  }): Promise<PlatformReply<unknown>>;
  withdrawFacilityChange(input: { requestId: string }): Promise<PlatformReply<unknown>>;
  platformTransitionBatch(input: {
    batchId: string;
    target: string;
    reason: string;
  }): Promise<PlatformReply<unknown>>;
  platformMappings(input?: { status?: string | null }): Promise<PlatformReply<PlatformMapping[]>>;
  platformReviewMapping(input: {
    mappingId: string;
    approve: boolean;
    note: string;
  }): Promise<PlatformReply<unknown>>;
  platformAudit(input?: {
    action?: string | null;
    limit?: number;
  }): Promise<PlatformReply<{ entries: AuditEntry[]; total: number }>>;
  platformSurveillance<T>(input: {
    path: string;
    params?: Record<string, unknown>;
  }): Promise<PlatformReply<T>>;
  platformBreakpointAuthority(input?: {
    facilityId?: string | null;
  }): Promise<PlatformReply<{
    may_publish_national: boolean;
    may_grant_override: boolean;
    may_edit_locally: boolean;
    facility_override_granted: boolean;
    refusal: string;
    source: string;
  }>>;
  platformMap(): Promise<PlatformReply<MapPayload>>;
  /** The bundled boundaries, read from this installation by the main process.
   * `unknown` because the renderer's geography module owns the shape of the
   * file, and nothing else has any business reading it. */
  geography(input: { level: "regions" | "districts" }): Promise<PlatformReply<unknown>>;

  onStatus(listener: (payload: Status) => void): () => void;
  onData(listener: (payload: { snapshot: WorkspaceSnapshot; trigger: string }) => void): () => void;
  onSchedule(
    listener: (payload: { ran: boolean; at: string; reason: string | null; code: string }) => void,
  ): () => void;
  /** How far the key derivation has got, or null when it is over. Only the
   * first prepare on a long history has anything to report; after that the
   * keys are already known and the count goes straight to nothing. */
  onPrepareProgress(listener: (payload: { done: number; total: number } | null) => void): () => void;
  onOpenConnectionSettings(listener: () => void): () => void;
  /** The tray asking for a screen. */
  onNavigate(listener: (payload: { route: string }) => void): () => void;

  /* --- The corner prompt ------------------------------------------------ */
  promptState(): Promise<PromptState>;
  promptUpload(input: { approve?: boolean }): Promise<{
    ok: boolean;
    message: string;
    openUploader?: boolean;
    route?: string;
  }>;
  promptDismiss(): Promise<{ ok: boolean }>;
  promptOpen(input: { route?: string }): Promise<{ ok: boolean }>;
  onPromptRefresh(listener: (state: PromptState) => void): () => void;

  liveState(): Promise<{ summary: LiveSummary; events: LiveEvent[] }>;
  liveClear(): Promise<boolean>;
  liveClose(): Promise<boolean>;
  liveOpenUploader(): Promise<boolean>;
  /** Open the live upload window, as the tray icon does. */
  liveOpen(): Promise<boolean>;
  onLiveEvent(listener: (event: LiveEvent) => void): () => void;
  onLiveSummary(listener: (summary: LiveSummary) => void): () => void;
}

/** One line of the live upload window. */
export interface LiveEvent {
  id: number;
  at: string;
  level: "in" | "ok" | "warn" | "err" | "info";
  text: string;
}

/** What the live upload window keeps at its head. */
export interface LiveSummary {
  facility: string | null;
  state: "uploading" | "paused" | "offline" | "signed_out" | "not_set_up";
  stateText: string;
  waiting: number | null;
  lastUploadAt: string | null;
  onPlatform: number | null;
}

/** What the corner prompt draws itself from. */
export interface PromptState {
  waiting: number;
  /** Of those, how many correct a result already sent. */
  amended: number;
  /** Of those, how many refresh a record sent under an earlier age grouping. */
  regrouped: number;
  facility: string | null;
  gate: { allowed: boolean; reason: string | null; code: string };
  /** The sign-off is the one obstacle the prompt can clear itself. */
  canApproveHere: boolean;
  recordsReady: number;
  blocking: number;
  advisory: number;
  lastSyncAt: string | null;
}

declare global {
  interface Window {
    amrss: Bridge;
  }
}

export const api: Bridge = window.amrss;
