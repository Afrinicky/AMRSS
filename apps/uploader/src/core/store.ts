/**
 * Local state: the facility salt, the confirmed WHONET profile, the corrections
 * overlay, the cached breakpoint table, and the upload log.
 *
 * The salt is the single most sensitive artefact the uploader holds. It never
 * leaves the machine, and if it is lost the facility's historical linkage keys
 * cannot be regenerated — repeat isolates from a patient would stop linking to
 * their earlier ones and quietly start counting as separate patients. That
 * irrecoverability is the property that makes the key genuinely irreversible
 * (ADR-0004), so salt backup is an explicit, documented facility responsibility
 * rather than something the software can silently paper over.
 *
 * Everything else here is recoverable and is kept in separate files by size and
 * by lifetime: settings change rarely and are small, the corrections overlay is
 * edited constantly, and a breakpoint table is hundreds of rows that would
 * otherwise be rewritten on every settings change.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { type CorrectionBook, emptyCorrections } from "./corrections";
import {
  type AnalysisOptions,
  DEFAULT_FACILITY_ANALYSIS,
  type FacilityAnalysisSettings,
  SHIPPED_REPORTING_THRESHOLD,
} from "./analytics";
import { type BreakpointSet, EMPTY_BREAKPOINTS } from "./interpret";
import type { TestingMethodPreference } from "./breakpoints";
import type { AgeScheme } from "./age";
import type { PlatformContract } from "./contract";
import type { PlatformDictionary } from "./dictionary";
import type { DataHeader } from "./fields";
import type { PlatformStanding } from "./platform";
import { Keyring } from "./keyring";
import type { SentRecord } from "./payload";
import { type DeploymentDefaults, NO_DEPLOYMENT } from "./deployment";
import { DEFAULT_SCHEDULE, type SyncSchedule, type ValidationApproval } from "./schedule";
import type { ColumnProfile } from "./whonet";

const SALT_BYTES = 32;

export interface UploadLogEntry {
  timestamp: string;
  batchId: string | null;
  recordCount: number;
  status: string;
  checksum: string;
  coverageStart: string;
  coverageEnd: string;
  message: string;
  /** "manual" or "automatic", so a facility can see which runs it made itself. */
  trigger?: string;
  /** Chained hash over the previous entry, making silent edits detectable
   * (SDD 8.2 item 11). Not tamper-proof — a determined local administrator can
   * rewrite the whole chain — but tamper-evident, which is what the requirement
   * asks for. */
  chain: string;
}

/** How closely the uploader follows WHONET's file. */
export interface RealtimeSettings {
  /** Watch the file and reload when WHONET writes to it. */
  enabled: boolean;
  /** How often to check, in seconds. A file watcher catches most changes
   * immediately; the poll is the backstop for network drives and for editors
   * that replace rather than write. */
  pollSeconds: number;
}

/**
 * Whether the uploader keeps running when its window is closed.
 *
 * On by default, and the default matters. The point of this application is
 * that a result entered in WHONET reaches the programme without anybody
 * remembering to open anything; an uploader that only runs while its window is
 * open is an uploader that runs on the days somebody thought of it. Closing
 * the window therefore hides it, and quitting is a separate, deliberate act
 * from the tray.
 *
 * A laboratory that does not want it can turn both off, and then the window is
 * the application again.
 */
export interface BackgroundSettings {
  /** Keep running in the notification area when the window is closed. */
  runInTray: boolean;
  /** Start with the computer, hidden, so the first entry of the day is seen. */
  startAtLogin: boolean;
  /** Set once the start-up entry has been written, so a later choice to turn
   * it off is not undone at the next start. */
  autostartDecided?: boolean;
}

/**
 * When the uploader offers to send, and how often it asks again.
 *
 * WHONET is typed into all day, and a prompt that appeared on every keystroke
 * would be closed unread within a week — at which point the laboratory is
 * worse off than with no prompt at all. So the uploader waits for entry to
 * settle: a quiet period after the last write to the file, and only then one
 * prompt naming how many results are waiting.
 *
 * Five minutes is the default because it is longer than the gap between two
 * results of the same batch being typed, and shorter than the gap between one
 * bench session and the next. A laboratory that enters results in a different
 * rhythm can change it.
 */
export interface PromptSettings {
  /** Offer to send when new results settle. */
  enabled: boolean;
  /** Quiet period after the last write to the WHONET file, in minutes. */
  settleMinutes: number;
  /** How often to come back about results still waiting, in minutes. Zero
   * never comes back: the first offer is the only one. */
  remindMinutes: number;
}

/** Which layer of `deployment.ts`'s ladder supplied the address in force. */
export type ConnectionSource =
  | "unset"
  | "administrator"
  | "installer"
  | "discovery"
  | "enrollment-code";

export interface ConnectivitySettings {
  pollSeconds: number;
  /** Sound the periodic alert while offline. On by default: a laboratory that
   * has silently dropped off the network for a week is the failure this exists
   * to prevent. */
  audibleAlert: boolean;
  alertIntervalSeconds: number;
}

export interface UploaderState {
  facilityCode: string | null;
  facilityName: string | null;
  apiUrl: string;
  /** The web console, for the "open the dashboard" handoff. */
  webUrl: string;
  /**
   * Where this installation asks which address to use.
   *
   * Kept separately from `apiUrl` because they answer different questions and
   * change at different rates: `apiUrl` is where data goes and the programme
   * may redirect it at any time, while this is the fixed home that answers
   * "where should it be going now". Carried into state rather than read from
   * the deployment file on every call so that an administrator can correct it
   * on the machine, the same way they can correct the API address.
   */
  discoveryUrl: string;
  /**
   * How this installation learned its address, for the connection panel.
   *
   * A laboratory ringing IT about a connection problem needs to know which of
   * the four layers is in force before anything can be diagnosed: a machine an
   * administrator pointed somewhere by hand and a machine following the
   * programme's discovery document fail in different ways and are fixed in
   * different places.
   */
  connectionSource: ConnectionSource;
  saltFingerprint: string | null;
  profile: ColumnProfile | null;
  /**
   * Every WHONET data file this laboratory contributes from, read as one body
   * of data. WHONET's own convention is a file per year, so a laboratory with
   * history has several; one that keeps everything in one file has a list of
   * one. The first is the primary: the profile was detected against it, and its
   * row keys are the ones corrections are attached to.
   */
  whonetDatabasePaths: string[];
  /** How much of those files' history this facility contributes. */
  history: HistoryWindow;
  whonetConfigVersion: string | null;
  astBreakpointStandard: string | null;
  /** Whether this laboratory reads zone diameters, MICs, or both. Set once
   * during configuration; governs which criteria are imported, exported and
   * counted as coverage. */
  testingMethod: TestingMethodPreference;
  schedule: SyncSchedule;
  realtime: RealtimeSettings;
  background: BackgroundSettings;
  prompt: PromptSettings;
  connectivity: ConnectivitySettings;
  /** The counting rules this facility sets for itself. The reporting threshold
   * is not among them — it is the programme's, cached below. */
  analysis: FacilityAnalysisSettings;
  /**
   * The programme's reporting threshold, as last read.
   *
   * Cached for the reason the data headers are: a laboratory analysing its own
   * data on a morning the line is down must still read it the way the platform
   * reads it. Null means this installation has never reached the platform, and
   * the shipped threshold stands in until it has.
   */
  reportingThreshold: ReportingThreshold | null;
  /**
   * What the platform last said it holds for this laboratory, and when.
   * Kept so a laboratory offline still sees the last figure the platform
   * gave, dated, rather than nothing.
   */
  platformStanding: (PlatformStanding & { readAt: string }) | null;
  /** What became of an upload after it was sent, by batch id, as the platform
   * last said. The log records the answer at the moment of sending and is
   * never rewritten — it is the tamper-evident record — so a batch held for
   * review and accepted later is shown from here, not by editing the log. */
  batchOutcomes: Record<string, string>;
  /** Days a laboratory may keep working offline before it must reach the
   * server again. */
  offlineGraceDays: number;
  /** Keep isolates that name an organism but carry no susceptibility result. */
  includeUntestedIsolates: boolean;
  /**
   * The platform's data headers, as last read.
   *
   * Cached so that a laboratory configuring its files on a morning the
   * network is down still gets the programme's list rather than the
   * installer's. Null means this installation has never reached the platform,
   * and the shipped list stands in.
   */
  dataHeaders: DataHeader[] | null;
  dataHeadersReadAt: string | null;
  approval: ValidationApproval | null;
  lastSyncAt: string | null;
  lastAutomaticRunAt: string | null;
  /** The last time an automatic upload tried, and how it ended, so a
   * laboratory can see that it is running — and why, when it is not. */
  lastAutomaticAttempt: AutomaticAttempt | null;
  setupCompletedAt: string | null;
  log: UploadLogEntry[];
  /** What the platform accepts, read at sign-in and on a timer. */
  contract: PlatformContract | null;
  /** The platform's dictionary, read the same way. Applied over the copy
   * shipped in the installer, so a code the programme added this morning is
   * recognised at the bench this morning. */
  dictionary: PlatformDictionary | null;
  /** Groupings this installation has banded ages under before the one in
   * force, newest first, so a record sent under one can be recognised and
   * refreshed. The legacy grouping is always considered as well. */
  previousAgeSchemes: AgeScheme[];
  /** Mapping changes the uploader made on its own, newest first, so they can
   * be seen and undone on the Code mapping screen. */
  mappingNotices: MappingNotice[];
  /** Headers a person deliberately left without a column, which the
   * uploader must not then fill in on its own. */
  unsetHeaders: string[];
  /** Which settings migrations have run. See `migrate`. */
  settingsVersion: number;
  /* Written by versions up to 0.5.3, which kept every hash ever sent inside
   * this file. Moved to sent-records.txt on first read and never written
   * here again — see `migrateSentRecords`. */
  sentRecordHashes?: string[];
  /* Retained for files written by earlier versions, so a facility upgrading
   * does not lose its schedule. Read once and folded into `schedule`. */
  uploadSchedule?: "weekly" | "fortnightly" | "monthly" | "custom";
  uploadIntervalDays?: number | null;
  /* The single file earlier versions pointed at. Folded into
   * `whonetDatabasePaths` on first read, so an upgrade keeps the file the
   * laboratory already chose and the corrections already attached to it. */
  whonetDatabasePath?: string | null;
}

/**
 * How far back this facility contributes.
 *
 * A laboratory enrolling today may have been recording in WHONET for years,
 * and the honest default is to contribute all of it: surveillance is more
 * useful with a baseline than without one, and the first upload is the only
 * chance to establish one cheaply. But it is the facility's data and the
 * facility's decision — a laboratory may have agreed to contribute from the
 * date the programme began, or may know its earlier years were recorded under
 * a configuration it would not stand behind.
 *
 * Nothing here hides data from the laboratory's own screens. The grid, the
 * validation queue and the local analysis still show every isolate in the
 * files; this governs only what leaves the building.
 */
export interface AutomaticAttempt {
  at: string;
  ok: boolean;
  /** The gate's code, or "sent", "failed", "nothing_to_send". */
  code: string;
  message: string;
  records: number;
}

export interface MappingNotice {
  at: string;
  message: string;
}

export interface HistoryWindow {
  mode: "all" | "from";
  /** ISO date (YYYY-MM-DD). Used when `mode` is "from". */
  from: string | null;
}

export const DEFAULT_HISTORY: HistoryWindow = { mode: "all", from: null };

/**
 * The programme's reporting threshold, as this installation last read it.
 *
 * The number itself is the whole of it; the rest is provenance, so the Settings
 * screen can say which methodology version set it and when this machine last
 * heard from the platform. A laboratory that sees a figure withheld is entitled
 * to know on whose authority.
 */
export interface ReportingThreshold {
  /** Interpretable results below which a percentage is withheld. */
  minimumIsolates: number;
  /** The methodology version that set it, as the platform names it. */
  version: string;
  /** The date the programme considers it to apply from. */
  effectiveFrom: string | null;
  /** When this installation read it. */
  readAt: string;
}

/**
 * The counting rules every analysis on this machine runs under.
 *
 * The one place the two halves meet: the facility's own first-isolate decision,
 * and the programme's reporting threshold. Built here rather than read off the
 * state so that no screen can accidentally analyse to a local number.
 */
export function analysisOptions(state: UploaderState): AnalysisOptions {
  return {
    firstIsolateOnly: state.analysis.firstIsolateOnly,
    minimumIsolates: state.reportingThreshold?.minimumIsolates ?? SHIPPED_REPORTING_THRESHOLD,
  };
}

/** The file the profile was detected against, and the one corrections key on. */
export function primaryWhonetPath(state: UploaderState): string | null {
  return state.whonetDatabasePaths[0] ?? null;
}

/**
 * 2: uploads are automatic, as results are entered, with no sign-off.
 *
 * Every installation before 0.6 was manual or on a clock, and asked for a
 * sign-off that each WHONET write voided — so an "automatic" upload never
 * went. The programme's decision is that results upload as they are entered,
 * so upgrading moves every installation there once. A facility that then
 * chooses otherwise keeps its choice: the migration does not run again.
 */
export const CURRENT_SETTINGS_VERSION = 3;

const EMPTY_STATE: UploaderState = {
  facilityCode: null,
  facilityName: null,
  // Deliberately blank rather than a localhost default. A default that points at
  // a developer's machine produces a sign-in that fails inside fetch and a
  // button that looks broken; an empty field produces a setup screen that asks
  // for the address.
  apiUrl: "",
  webUrl: "",
  discoveryUrl: "",
  connectionSource: "unset",
  saltFingerprint: null,
  profile: null,
  whonetDatabasePaths: [],
  history: DEFAULT_HISTORY,
  whonetConfigVersion: null,
  astBreakpointStandard: null,
  // Most laboratories run disks routinely and MICs for confirmation, so the
  // default keeps both rather than hiding half a table behind a setting nobody
  // was asked about.
  testingMethod: "both",
  schedule: DEFAULT_SCHEDULE,
  realtime: { enabled: true, pollSeconds: 30 },
  background: { runInTray: true, startAtLogin: true },
  prompt: { enabled: true, settleMinutes: 5, remindMinutes: 60 },
  connectivity: { pollSeconds: 30, audibleAlert: true, alertIntervalSeconds: 60 },
  analysis: DEFAULT_FACILITY_ANALYSIS,
  reportingThreshold: null,
  platformStanding: null,
  batchOutcomes: {},
  offlineGraceDays: 30,
  includeUntestedIsolates: false,
  dataHeaders: null,
  dataHeadersReadAt: null,
  approval: null,
  lastSyncAt: null,
  lastAutomaticRunAt: null,
  lastAutomaticAttempt: null,
  setupCompletedAt: null,
  log: [],
  contract: null,
  dictionary: null,
  previousAgeSchemes: [],
  mappingNotices: [],
  unsetHeaders: [],
  settingsVersion: CURRENT_SETTINGS_VERSION,
};

export class LocalStore {
  private readonly statePath: string;
  private readonly saltPath: string;
  private readonly correctionsPath: string;
  private readonly breakpointsPath: string;
  private readonly keyringPath: string;
  private readonly sentRecordsPath: string;

  /**
   * `defaults` is what the installer was built with: where the service lives,
   * and — where an installer was prepared for one facility — which facility.
   * They fill anything nobody has set here, so a fresh installation is already
   * pointed at the right place and the person signing in is asked for nothing
   * but their username and password.
   */
  constructor(
    private readonly directory: string,
    private readonly defaults: DeploymentDefaults = NO_DEPLOYMENT,
  ) {
    this.statePath = join(directory, "uploader-state.json");
    this.saltPath = join(directory, "facility.amrss-salt");
    this.correctionsPath = join(directory, "corrections.json");
    this.breakpointsPath = join(directory, "breakpoints.json");
    this.keyringPath = join(directory, "linkage-keys.json");
    this.sentRecordsPath = join(directory, "sent-records.txt");
  }

  read(): UploaderState {
    if (!existsSync(this.statePath)) {
      return this.fromDeployment();
    }
    let stored: Partial<UploaderState> = {};
    try {
      stored = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<UploaderState>;
    } catch {
      // A settings file damaged by a crash or a full disk must not stop the
      // application from opening: the deployment defaults are usable and the
      // setup screen asks for the rest.
      return this.fromDeployment();
    }

    return migrate({
      ...EMPTY_STATE,
      ...stored,
      // Deployment values are a floor, not an override: an administrator who
      // has pointed this installation somewhere else keeps that setting.
      apiUrl: (stored.apiUrl ?? "").trim() || this.defaults.apiUrl,
      webUrl: (stored.webUrl ?? "").trim() || this.defaults.webUrl,
      // The discovery address is the one value the deployment file OUTRANKS
      // what is stored. It is how the programme reaches an installation to
      // redirect it, so a stale copy in state would defeat the mechanism
      // exactly when it was needed — an upgrade that moves the discovery home
      // has to take effect.
      discoveryUrl: this.defaults.discoveryUrl || (stored.discoveryUrl ?? "").trim(),
      connectionSource: stored.connectionSource ?? (stored.apiUrl ? "administrator" : "unset"),
      // A file with no version predates the migrations, whatever the empty
      // state's own number says.
      settingsVersion: stored.settingsVersion ?? 0,
      previousAgeSchemes: Array.isArray(stored.previousAgeSchemes) ? stored.previousAgeSchemes : [],
      mappingNotices: Array.isArray(stored.mappingNotices) ? stored.mappingNotices : [],
      unsetHeaders: Array.isArray(stored.unsetHeaders) ? stored.unsetHeaders : [],
      facilityCode: stored.facilityCode ?? this.defaults.facilityCode,
      facilityName: stored.facilityName ?? this.defaults.facilityName,
      // Nested objects are merged rather than replaced, so a file written by an
      // earlier version keeps the new defaults instead of arriving undefined.
      schedule: { ...DEFAULT_SCHEDULE, ...(stored.schedule ?? {}) },
      realtime: { ...EMPTY_STATE.realtime, ...(stored.realtime ?? {}) },
      background: { ...EMPTY_STATE.background, ...(stored.background ?? {}) },
      prompt: { ...EMPTY_STATE.prompt, ...(stored.prompt ?? {}) },
      connectivity: { ...EMPTY_STATE.connectivity, ...(stored.connectivity ?? {}) },
      // Named rather than spread: files written before 0.5.6 kept a local
      // reporting threshold in here, and it is not a setting any more.
      analysis: {
        firstIsolateOnly:
          stored.analysis?.firstIsolateOnly ?? DEFAULT_FACILITY_ANALYSIS.firstIsolateOnly,
      },
    });
  }

  /** A state built from the deployment file alone, for a machine with nothing
   * stored yet or whose settings file is unreadable. */
  private fromDeployment(): UploaderState {
    return {
      ...EMPTY_STATE,
      apiUrl: this.defaults.apiUrl,
      webUrl: this.defaults.webUrl,
      discoveryUrl: this.defaults.discoveryUrl,
      connectionSource: this.defaults.apiUrl ? "installer" : "unset",
      facilityCode: this.defaults.facilityCode,
      facilityName: this.defaults.facilityName,
    };
  }

  write(state: UploaderState): void {
    mkdirSync(dirname(this.statePath), { recursive: true });
    writeFileSync(this.statePath, JSON.stringify(state, null, 2), "utf8");
  }

  readCorrections(): CorrectionBook {
    if (!existsSync(this.correctionsPath)) return emptyCorrections();
    try {
      const stored = JSON.parse(readFileSync(this.correctionsPath, "utf8")) as CorrectionBook;
      return {
        rows: stored.rows ?? {},
        mappings: {
          organism: stored.mappings?.organism ?? {},
          specimen: stored.mappings?.specimen ?? {},
          antibiotic: stored.mappings?.antibiotic ?? {},
        },
        valueMaps: {
          sex: stored.valueMaps?.sex ?? {},
          careSetting: stored.valueMaps?.careSetting ?? {},
        },
        origins: stored.origins ?? {},
      };
    } catch {
      return emptyCorrections();
    }
  }

  writeCorrections(book: CorrectionBook): void {
    mkdirSync(this.directory, { recursive: true });
    writeFileSync(this.correctionsPath, JSON.stringify(book, null, 2), "utf8");
  }

  readBreakpoints(): BreakpointSet {
    if (!existsSync(this.breakpointsPath)) return EMPTY_BREAKPOINTS;
    try {
      return JSON.parse(readFileSync(this.breakpointsPath, "utf8")) as BreakpointSet;
    } catch {
      return EMPTY_BREAKPOINTS;
    }
  }

  writeBreakpoints(set: BreakpointSet): void {
    mkdirSync(this.directory, { recursive: true });
    writeFileSync(this.breakpointsPath, JSON.stringify(set), "utf8");
  }

  /* ------------------------------------------------------------------ *
   * What has already been sent.
   * ------------------------------------------------------------------ *
   *
   * One line per accepted record, `YYYY-MM-DD hash contentHash`, in its own
   * file. Lines from earlier versions carry two fields, or one, and are read
   * as having an unknown content hash.
   *
   * It used to be an array inside uploader-state.json, which is read on
   * almost every action the interface takes — so a laboratory that had sent
   * 60,000 records was parsing 4.3 MB of JSON to answer questions like "are
   * we online". Here it is read only when a batch is prepared, and written by
   * appending the new lines rather than rewriting the lot.
   *
   * It is not truncated to a fixed size, and that is deliberate: dropping a
   * hash that a record could still match re-sends that record, the platform
   * counts it as a duplicate, and the batch lands in quality hold. A line is
   * dropped only when the record behind it can no longer be offered at all.
   */

  /** The hashes, for the duplicate check. */
  readSentRecords(): Set<string> {
    return new Set(this.readSentContent().keys());
  }

  /**
   * What each sent record said when it was sent, by its identity hash.
   *
   * An empty string means the line predates content hashes, which is read as
   * "unknown" rather than "blank": a record whose previous content cannot be
   * compared is left alone, because resending the whole history to find out
   * would reach the platform as a duplicate storm.
   *
   * A record corrected and sent again appends a second line, so the last
   * occurrence wins.
   */
  readSentContent(): Map<string, string> {
    const sent = new Map<string, string>();
    if (!existsSync(this.sentRecordsPath)) return sent;
    try {
      for (const line of readFileSync(this.sentRecordsPath, "utf8").split("\n")) {
        const parts = line.trim().split(" ").filter((part) => part !== "");
        if (parts.length === 0) continue;
        // 1: hash (before 0.5.4). 2: date hash (before 0.5.5).
        // 3: date hash contentHash.
        if (parts.length === 1) sent.set(parts[0]!, "");
        else sent.set(parts[1]!, parts[2] ?? "");
      }
    } catch {
      // Unreadable: the duplicate check falls back to the platform's own,
      // which holds the batch for review rather than double-counting it.
    }
    return sent;
  }

  appendSentRecords(records: readonly SentRecord[]): void {
    if (records.length === 0) return;
    const lines = records
      .map((record) => `${record.date} ${record.hash} ${record.content}`.trim())
      .join("\n");
    mkdirSync(this.directory, { recursive: true });
    appendFileSync(this.sentRecordsPath, `${lines}\n`, "utf8");
  }

  /**
   * Drop records dated before a cut-off, and say how many went.
   *
   * Safe because the cut-off is the facility's own history start, applied in
   * `buildBatch` before anything else: an isolate older than it is skipped
   * whether or not it was ever sent, so its hash can never be consulted
   * again. A line with no date is from a file written before 0.5.4, which did
   * not record one; those are kept, always.
   */
  pruneSentRecords(before: string | null): number {
    if (!before || !existsSync(this.sentRecordsPath)) return 0;
    let kept: string[];
    let dropped = 0;
    try {
      kept = [];
      for (const line of readFileSync(this.sentRecordsPath, "utf8").split("\n")) {
        const trimmed = line.trim();
        if (trimmed === "") continue;
        const parts = trimmed.split(" ");
        if (parts.length >= 2 && parts[0]! < before) dropped += 1;
        else kept.push(trimmed);
      }
    } catch {
      return 0;
    }
    if (dropped === 0) return 0;
    try {
      const temporary = `${this.sentRecordsPath}.writing`;
      writeFileSync(temporary, kept.length > 0 ? `${kept.join("\n")}\n` : "", "utf8");
      renameSync(temporary, this.sentRecordsPath);
    } catch {
      return 0;
    }
    return dropped;
  }

  /**
   * Move what an older version kept inside the state file.
   *
   * Those hashes have no specimen date — the old format did not record one —
   * so they are written without one and are never pruned. They age out of
   * relevance on their own: the records behind them stop being offered once
   * the laboratory's files no longer hold them.
   */
  migrateSentRecords(): void {
    const stored = this.read();
    const legacy = stored.sentRecordHashes;
    if (legacy === undefined) return;
    delete stored.sentRecordHashes;
    if (legacy.length > 0) {
      mkdirSync(this.directory, { recursive: true });
      appendFileSync(this.sentRecordsPath, `${legacy.join("\n")}\n`, "utf8");
    }
    this.write(stored);
  }

  /** Linkage keys already derived under the current salt. Local working
   * state, never transmitted; see keyring.ts for what it holds and why that
   * is safe to keep. */
  openKeyring(salt: Buffer): Keyring {
    return Keyring.open(this.keyringPath, salt);
  }

  get stateDirectory(): string {
    return this.directory;
  }

  get deployment(): DeploymentDefaults {
    return this.defaults;
  }

  hasSalt(): boolean {
    return existsSync(this.saltPath);
  }

  /**
   * Load the facility salt, creating it on first run.
   *
   * Written with owner-only permissions. A salt readable by every account on a
   * shared facility computer would let anyone who also obtained the transmitted
   * keys mount an offline search against a small patient-identifier space.
   */
  loadOrCreateSalt(): Buffer {
    if (existsSync(this.saltPath)) {
      const salt = readFileSync(this.saltPath);
      if (salt.length !== SALT_BYTES) {
        throw new Error(
          `The facility salt file at ${this.saltPath} is the wrong size. Do not delete it — ` +
            `restore it from your backup, because linkage keys computed with a different salt ` +
            `will not match records already submitted.`,
        );
      }
      return salt;
    }

    mkdirSync(this.directory, { recursive: true });
    const salt = randomBytes(SALT_BYTES);
    writeFileSync(this.saltPath, salt, { mode: 0o600 });
    try {
      chmodSync(this.saltPath, 0o600);
    } catch {
      /* filesystems without POSIX permissions (some Windows volumes) */
    }
    return salt;
  }

  /** Detect a salt that has been replaced between runs.
   *
   * Silently continuing would break deduplication with no visible error: the
   * same patients would produce new keys and start counting as distinct people.
   */
  verifySalt(state: UploaderState, salt: Buffer): void {
    const fingerprint = saltFingerprintOf(salt);
    if (state.saltFingerprint && state.saltFingerprint !== fingerprint) {
      throw new Error(
        "The facility salt has changed since the last upload. Linkage keys computed with " +
          "this salt will not match previously submitted records, so patient-level " +
          "deduplication will be wrong. Restore the original salt file from backup, or " +
          "contact the Regional AMR administrator before uploading.",
      );
    }
  }

  appendLog(state: UploaderState, entry: Omit<UploadLogEntry, "chain">): UploaderState {
    const previous = state.log.at(-1)?.chain ?? "genesis";
    const chain = createHash("sha256")
      .update(previous)
      .update(JSON.stringify(entry))
      .digest("hex");
    return { ...state, log: [...state.log, { ...entry, chain }] };
  }
}

/**
 * One file becomes a list of one.
 *
 * Versions before multi-file support stored a single `whonetDatabasePath`.
 * Folding it in as the first — and therefore primary — entry keeps its row keys
 * unchanged, so every correction the laboratory has already made stays attached
 * to the row it corrected.
 */
function migrateWhonetPaths(state: UploaderState): UploaderState {
  const { whonetDatabasePath: legacy, ...rest } = state;
  const paths = Array.isArray(state.whonetDatabasePaths) ? [...state.whonetDatabasePaths] : [];
  if (paths.length === 0 && legacy) paths.push(legacy);

  return {
    ...rest,
    whonetDatabasePaths: [...new Set(paths.filter((path) => typeof path === "string" && path))],
    history:
      state.history && (state.history.mode === "all" || state.history.mode === "from")
        ? state.history
        : DEFAULT_HISTORY,
  };
}

function saltFingerprintOf(salt: Buffer): string {
  return createHash("sha256").update(salt).digest("hex").slice(0, 16);
}

/** Fold settings written by an earlier version into their current shape. */
function migrate(state: UploaderState): UploaderState {
  state = migrateWhonetPaths(state);
  state = migrateToAutomatic(state);
  if (!state.uploadSchedule) return state;

  const legacyIntervalHours =
    state.uploadSchedule === "weekly"
      ? 7 * 24
      : state.uploadSchedule === "fortnightly"
        ? 14 * 24
        : state.uploadSchedule === "monthly"
          ? 31 * 24
          : (state.uploadIntervalDays ?? 7) * 24;

  const { uploadSchedule: _schedule, uploadIntervalDays: _interval, ...rest } = state;
  return {
    ...rest,
    schedule: {
      ...state.schedule,
      // The earlier setting was a reminder interval, not an automatic sender, so
      // the mode stays manual: upgrading software must not start transmitting on
      // a schedule nobody agreed to.
      mode: state.schedule.mode,
      frequency: state.schedule.frequency === "weekly" ? "interval" : state.schedule.frequency,
      intervalHours: legacyIntervalHours,
    },
  };
}

function migrateToAutomatic(state: UploaderState): UploaderState {
  const version = state.settingsVersion ?? 0;
  if (version >= CURRENT_SETTINGS_VERSION) return state;
  let next = state;
  if (version < 2) {
    // Uploads go as results are entered, with nobody signing anything off.
    next = {
      ...next,
      schedule: {
        ...next.schedule,
        mode: "automatic",
        frequency: "on_entry",
        requireValidation: false,
        requireValidatedSignOff: false,
      },
    };
  }
  if (version < 3) {
    // The uploader always lives in the tray now, as TransLis does, and the
    // start-up entry is written afresh once.
    next = {
      ...next,
      background: { ...next.background, runInTray: true, startAtLogin: true, autostartDecided: false },
    };
  }
  return { ...next, settingsVersion: CURRENT_SETTINGS_VERSION };
}

/** Recompute the chain to detect edited or removed entries. */
export function verifyLog(log: UploadLogEntry[]): { valid: boolean; firstBrokenIndex: number } {
  let previous = "genesis";
  for (const [index, entry] of log.entries()) {
    const { chain, ...rest } = entry;
    const expected = createHash("sha256")
      .update(previous)
      .update(JSON.stringify(rest))
      .digest("hex");
    if (expected !== chain) return { valid: false, firstBrokenIndex: index };
    previous = chain;
  }
  return { valid: true, firstBrokenIndex: -1 };
}

/** Days until the next upload is due, negative when overdue (SDD 8.2 item 14). */
export function daysUntilDue(state: UploaderState, now: Date = new Date()): number | null {
  if (!state.lastSyncAt) return null;
  // Sent as results are entered: there is no due date to miss.
  if (state.schedule.mode === "automatic" && state.schedule.frequency === "on_entry") return null;
  const interval = intervalDays(state.schedule);
  const elapsed = (now.getTime() - new Date(state.lastSyncAt).getTime()) / 86_400_000;
  return Math.round(interval - elapsed);
}

function intervalDays(schedule: SyncSchedule): number {
  switch (schedule.frequency) {
    case "on_entry":
    case "hourly":
      return 1 / 24;
    case "interval":
      return Math.max(1, schedule.intervalHours) / 24;
    case "daily":
      return 1;
    case "weekly":
      return 7;
    case "monthly":
      return 31;
  }
}

export function setupComplete(state: UploaderState): boolean {
  return Boolean(
    state.facilityCode &&
      state.apiUrl &&
      state.profile &&
      // At least one of the chosen files is still where it was. A laboratory
      // whose 2025 file has been archived off the workstation is not unset up;
      // it is a laboratory with one fewer year to read, and the file list says
      // which one.
      state.whonetDatabasePaths.some((path) => existsSync(path)),
  );
}
