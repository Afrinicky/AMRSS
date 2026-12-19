/**
 * Electron main process.
 *
 * All privileged work — reading the WHONET file, holding the salt, computing
 * linkage keys, holding the session token, transmitting — happens here. The
 * renderer runs with node integration off and context isolation on, and reaches
 * this process only through the narrow, explicitly-listed channels in
 * preload.ts. A renderer compromise therefore cannot read the salt, the
 * patient data or the access token.
 *
 * The renderer is served from a custom `amrss://` scheme rather than `file://`
 * so that it can be split into ES modules — a single 3,000-line script is not a
 * thing anyone can review, and reviewability is the property this application
 * trades on.
 */

import { createHash } from "node:crypto";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  net,
  Notification,
  screen,
  protocol,
  safeStorage,
  shell,
  Tray,
} from "electron";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch,
  type FSWatcher,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CONNECTION_SOURCE_LABEL,
  applyEnrollment,
  resolveConnection,
} from "../core/connection";
import { blueprintFiles, readDeploymentDefaults, suppliedBreakpointPath } from "../core/deployment";
import { redeemEnrollmentCode } from "../core/discovery";
import {
  ANTIBIOTICS,
  applyPlatformDictionary,
  dictionaryState,
  fungalCodes,
  ORGANISMS,
  type PlatformDictionary,
  SPECIMEN_TYPES,
} from "../core/dictionary";
import {
  activeAgeScheme,
  type AgeScheme,
  BUILTIN_SCHEME,
  LEGACY_SCHEME,
  setAgeScheme,
} from "../core/age";
import { schemeFromContract } from "../core/contract";
import { repairHeaders } from "../core/automap";
import {
  automaticCodeMappings,
  buildMappingOverview,
  type MappingOverview,
} from "../core/mapping-overview";
import {
  clearCorrection,
  clearReadingCorrection,
  correct,
  type CorrectableField,
  type CorrectionBook,
  correctReading,
  emptyValueMaps,
  excludeRow,
  recordsAsCorrected,
  mapCode,
  restoreRow,
  unmapCode,
} from "../core/corrections";
import { parseBreakpointCsv, type BreakpointCriterion, type BreakpointSet } from "../core/interpret";
import {
  BREAKPOINT_COLUMNS,
  breakpointCsv,
  breakpointSheetRows,
  catalogue,
  type CellField,
  completeness,
  criterionRow,
  describeSet,
  matchesPreference,
  organismGroupsIn,
  readBreakpointSheet,
  removeCriterion,
  setCell,
  upsertCriterion,
} from "../core/breakpoints";
import { convertM100Workbook } from "../core/m100";
import { buildWorkbook } from "../core/xlsx";
import { readWorkbook } from "../core/xlsx-read";
import {
  codebookWorkbook,
  describeImport,
  readCodebookWorkbook,
  unmappedCodes,
} from "../core/codebook";
import {
  batchIdentifiers,
  buildBatch,
  countWaiting,
  describeTransportFailure,
  transmit,
  UPLOADER_VERSION,
  type WaitingCount,
  type WaitingState,
} from "../core/payload";
import { decideBreakpointSync } from "../core/breakpoint-sync";
import { deriveLinkageKeys, toIsoDate, type SourceIsolate } from "../core/deidentify";
import type { FacilityIdentity } from "../core/session";
import {
  approvalIsCurrent,
  describeSchedule,
  evaluateUploadGate,
  isDue,
  nextRunAt,
  onEntryDue,
} from "../core/schedule";
import {
  apiUrlProblem,
  CredentialStore,
  normaliseApiUrl,
  probeConnectivity,
  roleLabel,
  SessionManager,
  type TokenVault,
} from "../core/session";
import { PlatformClient } from "../core/platform";
import type { PlatformResult } from "../core/session";
import {
  analysisOptions,
  daysUntilDue,
  LocalStore,
  setupComplete,
  type UploaderState,
  verifyLog,
} from "../core/store";
import { distinctUploadable } from "../core/validation";
import {
  mappingProblems,
  shippedHeaders,
  type ColumnMapping,
  type DataHeader,
  type MappingProblem,
} from "../core/fields";
import {
  CANDIDATES,
  detectProfile,
  mappingFromProfile,
  profileFromMapping,
  READER_KEYS,
  toSourceIsolates,
  type WhonetSource,
} from "../core/whonet";
import {
  analyticsWorkbook,
  antibiogramWorkbook,
  gridWorkbook,
  historyWorkbook,
  trendWorkbook,
  validationWorkbook,
  type GridMode,
} from "./exports";
import { Workspace } from "./workspace";
import { buildDatabaseFile, columnForField, locateKey, type DatabaseContext } from "./database";
import { WriteConflict, deleteRows, readTable, writeCells, type CellEdit } from "../core/whonet-table";

/**
 * What this installation was pointed at when it was installed.
 *
 * Looked for beside the packaged application first, then in the project during
 * development. Its presence is what lets the sign-in screen ask for nothing but
 * a username and password.
 */
const RESOURCE_DIRECTORIES = [
  process.resourcesPath ?? "",
  join(app.getAppPath(), ".."),
  app.getAppPath(),
  process.cwd(),
  // In development the application runs from apps/uploader, and the supplied
  // table sits under `data/` at the root of the repository. Packaged, the build
  // copies it to `breakpoints/` beside the application, which the entries above
  // already cover.
  join(process.cwd(), "..", "..", "data"),
];

// `!app.isPackaged` is the development/packaged distinction: a checkout falls
// back to the committed `deployment.default.json` so `npm run dev` connects to
// a local stack with nobody editing a file first, while a shipped installer
// never does — a published build that silently used localhost would reach a
// laboratory, fail inside fetch, and present a button that looks broken.
const deployment = readDeploymentDefaults(RESOURCE_DIRECTORIES, !app.isPackaged);

/** What the supplied table is called on screen. Named by its edition, so a
 * laboratory can tell at a glance whether it is the one they report under. */
const SUPPLIED_BREAKPOINTS_LABEL = "CLSI M100 36th edition (2026), supplied with AMRSS";

const store = new LocalStore(join(app.getPath("userData"), "amrss"), deployment);
const credentials = new CredentialStore(join(app.getPath("userData"), "amrss"));

/**
 * The saved sign-in, encrypted by the operating system for this Windows user.
 *
 * What lets the uploader the computer starts at login upload with nobody at
 * the keyboard. Where the system cannot encrypt (a Linux desktop with no
 * keyring), nothing is kept and the uploader asks for a sign-in after each
 * restart instead: a renewal token in plain text is not worth the convenience.
 */
function tokenVault(directory: string): TokenVault {
  const file = join(directory, "signin.bin");
  const usable = (): boolean => {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  };
  return {
    save(token) {
      if (!usable()) return;
      try {
        mkdirSync(directory, { recursive: true });
        writeFileSync(file, safeStorage.encryptString(token), { mode: 0o600 });
      } catch {
        // Not being able to keep it costs a sign-in after a restart, nothing more.
      }
    },
    load() {
      if (!usable() || !existsSync(file)) return null;
      try {
        return safeStorage.decryptString(readFileSync(file));
      } catch {
        return null;
      }
    },
    clear() {
      try {
        rmSync(file, { force: true });
      } catch {
        // Already gone.
      }
    },
  };
}

const session = new SessionManager(credentials, tokenVault(join(app.getPath("userData"), "amrss")));
const workspace = new Workspace(store);

/**
 * The platform, for the parts of the application that administer it.
 *
 * Reads the API address on every call rather than capturing it, because a
 * laboratory can change it in Settings without restarting, and a client holding
 * the old one would fail in a way nobody would connect to the change.
 */
const platform = new PlatformClient(session, () => store.read().apiUrl);

/**
 * Put the platform's dictionary and age grouping in force, from the copies
 * cached at the last sync. Called at start-up, before the first read, and
 * after every sync that changed either.
 */
function applyPlatformState(): void {
  const state = store.read();
  applyPlatformDictionary(state.dictionary);
  setAgeScheme(schemeFromContract(state.contract));
}

/** Groupings records may have been sent under, newest first. The legacy one
 * is always among them: it is what every uploader before 0.5.6 sent. */
function previousAgeSchemes(state: UploaderState = store.read()): AgeScheme[] {
  const current = activeAgeScheme().version;
  const schemes = [...state.previousAgeSchemes, BUILTIN_SCHEME, LEGACY_SCHEME];
  const seen = new Set<string>([current]);
  return schemes.filter((scheme) => {
    if (seen.has(scheme.version)) return false;
    seen.add(scheme.version);
    return true;
  });
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let promptWindow: BrowserWindow | null = null;
/** Armed when the watcher sees new results, reset by every further write, and
 * fired when the file has been quiet for the settle period. */
let settleTimer: NodeJS.Timeout | null = null;
/** Comes back about results still waiting. */
let reminderTimer: NodeJS.Timeout | null = null;
/** What was waiting the last time this was looked at, so growth can be told
 * from a reload that changed nothing. */
let lastWaiting = 0;
/** Set once the user has actually asked to quit, so the close handler knows the
 * difference between "put it away" and "stop". */
let quitting = false;
let connectivity = {
  online: false,
  checkedAt: null as string | null,
  latencyMs: null as number | null,
  detail: "Not checked yet.",
};
let watchers: FSWatcher[] = [];
let watchTimer: NodeJS.Timeout | null = null;
let reloadTimer: NodeJS.Timeout | null = null;
let connectivityTimer: NodeJS.Timeout | null = null;
let scheduleTimer: NodeJS.Timeout | null = null;
let pending: ReturnType<typeof buildBatch> | null = null;
/** Set when an automatic run was held back, so it complains once per retry
 * interval rather than once a minute. Held in memory: a restart is a reasonable
 * moment to try again. */
let retryAfterMs: number | null = null;
/** When this machine last saw the WHONET data change, for the quiet period
 * an on-entry upload waits. Start-up counts: results entered while the
 * uploader was closed go as soon as it has been running for the quiet
 * period. */
let lastDataChangeAt: number = Date.now();
/** The last refusal reported to the window, so a held-back automatic upload
 * is announced once rather than every tick. */
let lastReportedRefusal: string | null = null;
/** Set while an automatic upload is running, so two cannot overlap. */
let automaticRunning = false;
/** When the platform's dictionary, contract and headers were last asked for. */
let lastPlatformSyncAt = 0;

protocol.registerSchemesAsPrivileged([
  {
    scheme: "amrss",
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

function send(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    title: `AMRSS Uploader ${UPLOADER_VERSION}`,
    backgroundColor: "#eef4f0",
    show: false,
    // The menu (Close window, Quit, zoom, Help) stays one Alt press away; the
    // sidebar is the way round the application.
    autoHideMenuBar: true,
    // Started by the computer rather than by a person: out of the taskbar as
    // well as off the screen, until somebody opens it from the tray.
    skipTaskbar: startedHidden(),
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // Started by the login item, the window stays hidden: the point of starting
  // with the computer is to be watching, not to put a window in front of
  // somebody who was opening something else.
  mainWindow.once("ready-to-show", () => {
    if (startedHidden() && !needsAPerson()) return;
    mainWindow?.setSkipTaskbar(false);
    mainWindow?.show();
  });
  void mainWindow.loadURL("amrss://app/index.html");

  // Closing the window leaves the uploader running. WHONET results are
  // entered when they are entered, and somebody shutting the window at the end
  // of a shift must not be the reason the evening's results went nowhere. The
  // way out is the tray's own Quit, which says what it stops.
  mainWindow.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    mainWindow?.hide();
    refreshTray();
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  // Nothing in this application should open a second window or navigate away
  // from its own interface. A link a laboratory clicks goes to the browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
}


/**
 * A desktop notification, where the desktop has them.
 *
 * Used for statements that need no answer. Anything the laboratory has to
 * decide goes to the prompt window instead, which can carry buttons on every
 * platform — a native toast cannot, outside macOS.
 */
function notify(title: string, body: string): void {
  try {
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title, body, silent: false });
    notification.on("click", () => showWindow());
    notification.show();
  } catch {
    // A desktop with no notification daemon. Nothing here is load-bearing.
  }
}

/* ------------------------------------------------------------------ *
 * The notification area.
 *
 * The same arrangement as TransLis. The uploader lives in the tray and keeps
 * watching WHONET until the computer is shut down: closing the window hides
 * it, the computer starting starts it (hidden, and off the taskbar), and a
 * press of the icon opens the live upload window rather than the whole
 * application. Everything else is a right-click away, and Quit says what it
 * stops.
 * ------------------------------------------------------------------ */

/** Was this launch the computer starting up, rather than somebody opening it? */
function startedHidden(): boolean {
  if (process.argv.includes("--hidden")) return true;
  try {
    return app.getLoginItemSettings().wasOpenedAsHidden === true;
  } catch {
    return false;
  }
}

/** Nothing can upload until somebody signs in or chooses the file, so a run
 * the computer started in that state shows itself rather than sitting in the
 * tray doing nothing. */
function needsAPerson(): boolean {
  return !session.current && !session.hasSavedSignIn;
}

function trayIcon(): Electron.NativeImage {
  // Packaged, the icon sits beside the compiled main process; in development
  // it is still in build/. Either way a missing file must not stop the
  // application starting, so an empty image is an acceptable answer.
  const candidates = [
    join(__dirname, "..", "..", "build", "tray.png"),
    join(process.resourcesPath ?? "", "build", "tray.png"),
  ];
  for (const candidate of candidates) {
    const image = nativeImage.createFromPath(candidate);
    if (!image.isEmpty()) return image.resize({ width: 16, height: 16 });
  }
  return nativeImage.createEmpty();
}

function showWindow(route?: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    // The window is not loaded yet; the route is delivered once it is.
    if (route) {
      mainWindow?.webContents.once("did-finish-load", () => send("amrss:navigate", { route }));
    }
    mainWindow?.once("ready-to-show", () => {
      mainWindow?.setSkipTaskbar(false);
      mainWindow?.show();
    });
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  // Kept out of the taskbar when the computer started it; asked for by a
  // person it belongs there like any other window.
  mainWindow.setSkipTaskbar(false);
  mainWindow.show();
  mainWindow.focus();
  if (route) send("amrss:navigate", { route });
}

/**
 * How many isolates are waiting, for the menu and the tooltip.
 *
 * Costs no key derivation — see `countWaiting`. Returns null where the
 * question cannot be answered yet (no file read, no facility configured),
 * which the menu shows as nothing rather than as zero: "0 waiting" and "I have
 * not looked" are different statements.
 */
let waitingCache: {
  key: string;
  value: WaitingCount | null;
  /** Where each uploadable row stands, by workspace key: the database view's marks. */
  states: Map<string, WaitingState>;
} | null = null;

/** Where each row that can upload stands against the platform, by workspace key. */
function rowStates(): Map<string, WaitingState> {
  waitingCount();
  return waitingCache?.states ?? new Map();
}

function waitingCount(): WaitingCount | null {
  const state = store.read();
  const dataset = workspace.appliedDataset;
  const report = workspace.validation;
  if (!state.profile || !dataset || !report) return null;

  // Asked on every status message, and every answer walks the whole dataset.
  // The two things that can change it are the data and the last transmission,
  // and both are already summarised, so the figure is computed once per
  // combination rather than once per question.
  const key = [
    workspace.snapshot().fingerprint,
    state.lastSyncAt ?? "",
    activeAgeScheme().version,
    dictionaryState().version ?? "shipped",
  ].join("|");
  if (waitingCache?.key === key) return waitingCache.value;

  try {
    // One source per record, kept beside its key, so the count and the marks
    // on each row come from the same pass.
    const keys: string[] = [];
    const sources: SourceIsolate[] = [];
    for (const record of distinctUploadable(dataset, report)) {
      const [source] = toSourceIsolates([record], state.profile);
      if (!source) continue;
      keys.push(record.key);
      sources.push(source);
    }
    const marks: WaitingState[] = [];
    const floor = historyFloor(state);
    // Counting must not mint a salt. A facility that has never transmitted has
    // none, and no keyring either, so every record it holds is waiting.
    const known = store.hasSalt()
      ? store.openKeyring(store.loadOrCreateSalt()).known(batchIdentifiers(sources, floor))
      : new Map<string, string>();
    const sentContent = store.readSentContent();
    const counted = countWaiting(sources, {
      known,
      sent: new Set(sentContent.keys()),
      sentContent,
      earliestSpecimenDate: floor,
      deidentification: {
        salt: Buffer.alloc(0),
        facilityCode: state.facilityCode ?? "",
        fungalOrganismCodes: fungalCodes(),
        transmittedCustomFields: transmittedCustomKeys(),
      },
      previousAgeSchemes: previousAgeSchemes(state),
      states: marks,
    });
    const states = new Map<string, WaitingState>();
    keys.forEach((rowKey, at) => {
      const mark = marks[at];
      if (mark) states.set(rowKey, mark);
    });
    waitingCache = { key, value: counted, states };
    return counted;
  } catch {
    waitingCache = { key, value: null, states: new Map() };
    return null;
  }
}

function buildTray(): void {
  if (tray) return;
  try {
    tray = new Tray(trayIcon());
  } catch {
    // A desktop with no notification area still runs the uploader.
    return;
  }
  // A press of the icon opens the live upload window, not the application:
  // the only question anybody asks of the tray is whether results are going.
  // The application is a right-click away, with everything else.
  tray.on("click", () => openLiveWindow());
  tray.on("double-click", () => openLiveWindow());
  refreshTray();
}

function refreshTray(): void {
  if (!tray) return;
  const state = store.read();
  const waiting = waitingCount()?.total ?? null;
  tray.setToolTip(
    !session.current
      ? "AMRSS Uploader — sign in to upload"
      : waiting
        ? `AMRSS Uploader — ${waiting.toLocaleString()} waiting to upload`
        : "AMRSS Uploader — uploading WHONET results",
  );

  let platform = "Platform: not set";
  try {
    if (state.apiUrl) platform = `Platform: ${new URL(state.apiUrl).host}`;
  } catch {
    platform = `Platform: ${state.apiUrl}`;
  }

  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open live upload", click: () => openLiveWindow() },
      { label: "Open AMRSS Uploader", click: () => showWindow() },
      { type: "separator" },
      { label: platform, enabled: false },
      {
        label: "Start when this computer starts",
        type: "checkbox",
        checked: loginItemState().openAtLogin,
        enabled: loginItemState().supported,
        click: (item) => {
          setStartAtLogin(item.checked);
          refreshTray();
        },
      },
      { type: "separator" },
      { label: "Quit — stops uploading", click: () => confirmQuit() },
    ]),
  );
}

/** Quit, after saying what it costs. The only way the uploader stops. */
function confirmQuit(): void {
  const answer = dialog.showMessageBoxSync({
    type: "warning",
    buttons: ["Keep running", "Quit"],
    defaultId: 0,
    cancelId: 0,
    title: "Quit AMRSS Uploader?",
    message: "Quitting stops AMRSS Uploader uploading your WHONET results.",
    detail:
      "Results entered in WHONET while it is closed are not uploaded until it is started again. " +
      "Closing the window instead leaves it running in the background.",
  });
  if (answer === 1) {
    quitting = true;
    app.quit();
  }
}

/* --- Starting with the computer ---------------------------------------- *
 *
 * Registered once, the first time the uploader runs, for the signed-in user
 * (no administrator rights needed), and not again: somebody who turns it off
 * does not find it turned back on tomorrow. Started that way it opens straight
 * to the tray. Linux has no single answer, so there the setting is recorded
 * and the screen says it is not applied.
 * --------------------------------------------------------------------- */

const LOGIN_ITEM_ARGS = ["--hidden"];

function setStartAtLogin(enabled: boolean): void {
  store.write({
    ...store.read(),
    background: { ...store.read().background, startAtLogin: enabled, autostartDecided: true },
  });
  if (process.platform === "linux") return;
  try {
    app.setLoginItemSettings({ openAtLogin: enabled, openAsHidden: true, args: LOGIN_ITEM_ARGS });
  } catch {
    // A locked-down workstation may refuse; the menu reads back what it did.
  }
}

function registerStartAtLoginOnce(): void {
  const state = store.read();
  if (state.background.autostartDecided) return;
  setStartAtLogin(true);
}

/** What the system says, not what was asked for. */
function loginItemState(): { supported: boolean; openAtLogin: boolean } {
  if (process.platform === "linux") return { supported: false, openAtLogin: false };
  try {
    // The entry is written with arguments, and Windows matches on them.
    return { supported: true, openAtLogin: app.getLoginItemSettings({ args: LOGIN_ITEM_ARGS }).openAtLogin };
  } catch {
    return { supported: false, openAtLogin: false };
  }
}

/* ------------------------------------------------------------------ *
 * The live upload window.
 *
 * A window of its own rather than the application, as TransLis has for its
 * live transmission: the person at the WHONET bench wants to know whether
 * results are going, and opening the uploader to find out is a toll on the
 * one question the tray exists to answer. It shows what the uploader is doing
 * as it does it — results seen, batches sent, anything held back — and
 * changes nothing. One at a time: asking again raises the one already open.
 * ------------------------------------------------------------------ */

type LiveLevel = "in" | "ok" | "warn" | "err" | "info";
interface LiveEvent {
  id: number;
  at: string;
  level: LiveLevel;
  text: string;
}

const LIVE_LIMIT = 400;
let liveEvents: LiveEvent[] = [];
let liveSequence = 0;
let liveWindow: BrowserWindow | null = null;

/** Record what the uploader just did, for the live window. */
function live(level: LiveLevel, text: string): void {
  const event: LiveEvent = { id: ++liveSequence, at: new Date().toISOString(), level, text };
  liveEvents = [event, ...liveEvents].slice(0, LIVE_LIMIT);
  if (liveWindow && !liveWindow.isDestroyed()) liveWindow.webContents.send("live:event", event);
}

/** The few figures the live window keeps at its head. */
function liveSummary(): {
  facility: string | null;
  state: "uploading" | "paused" | "offline" | "signed_out" | "not_set_up";
  stateText: string;
  waiting: number | null;
  lastUploadAt: string | null;
  /** The platform's own count for this laboratory, as Home shows it. */
  onPlatform: number | null;
} {
  const state = store.read();
  const waiting = waitingCount()?.total ?? null;
  const summary = {
    facility: state.facilityName ?? state.facilityCode,
    waiting,
    lastUploadAt: state.lastSyncAt,
    onPlatform: currentStanding(state)?.inFigures ?? null,
  };
  if (!setupComplete(state)) return { ...summary, state: "not_set_up", stateText: "Not set up" };
  if (!session.current) return { ...summary, state: "signed_out", stateText: "Sign-in needed" };
  if (!connectivity.online || session.current.mode !== "online") {
    return { ...summary, state: "offline", stateText: "Offline — waiting for the connection" };
  }
  if (state.schedule.mode !== "automatic") return { ...summary, state: "paused", stateText: "Automatic upload off" };
  return { ...summary, state: "uploading", stateText: "Uploading automatically" };
}

function refreshLive(): void {
  if (liveWindow && !liveWindow.isDestroyed()) liveWindow.webContents.send("live:summary", liveSummary());
}

function openLiveWindow(): void {
  if (liveWindow && !liveWindow.isDestroyed()) {
    if (liveWindow.isMinimized()) liveWindow.restore();
    liveWindow.show();
    liveWindow.focus();
    return;
  }
  liveWindow = new BrowserWindow({
    width: 760,
    height: 520,
    minWidth: 480,
    minHeight: 320,
    title: "AMRSS — live upload",
    backgroundColor: "#0d3a26",
    frame: false,
    titleBarStyle: process.platform === "darwin" ? "hidden" : "default",
    show: false,
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  liveWindow.once("ready-to-show", () => {
    liveWindow?.show();
    liveWindow?.focus();
  });
  liveWindow.on("closed", () => {
    liveWindow = null;
  });
  void liveWindow.loadURL("amrss://app/live.html");
}

/* ------------------------------------------------------------------ *
 * The prompt.
 *
 * A small window at the corner of the screen, not a native toast. Two reasons,
 * and the second is the deciding one: a toast carries buttons on macOS and
 * nowhere else, and what this has to offer is not a message but a decision —
 * how many results are waiting, whether anything stands in the way, and a
 * button that sends them. A laboratory should not have to open the whole
 * application to answer "yes, send that".
 *
 * It is deliberately narrow in what it can do. It can send, and it can take
 * the sign-off that a send needs, with the figures it is signing off in front
 * of it. Anything else — a record that must be fixed, a session that has
 * expired, a mapping that is incomplete — is beyond a corner of the screen,
 * and it says so and opens the uploader at the screen that can resolve it.
 * ------------------------------------------------------------------ */

/** What the prompt draws itself from. */
function promptState(): {
  waiting: number;
  /** Of those, how many correct a result already sent. */
  amended: number;
  facility: string | null;
  gate: { allowed: boolean; reason: string | null; code: string };
  /** The sign-off is the one obstacle the prompt can clear itself. */
  canApproveHere: boolean;
  /** Records waiting: the figure the sign-off covers. */
  recordsReady: number;
  regrouped: number;
  blocking: number;
  advisory: number;
  lastSyncAt: string | null;
} {
  const state = store.read();
  const report = workspace.validation;
  const gate = currentGate(state);
  const counted = waitingCount();
  return {
    waiting: counted?.total ?? 0,
    amended: counted?.amended ?? 0,
    facility: state.facilityName ?? state.facilityCode,
    gate,
    canApproveHere: gate.code === "not_approved" && (report?.blocking ?? 0) === 0,
    recordsReady: counted?.total ?? 0,
    regrouped: counted?.regrouped ?? 0,
    blocking: report?.blocking ?? 0,
    advisory: report?.advisory ?? 0,
    lastSyncAt: state.lastSyncAt,
  };
}

function openPrompt(): void {
  const waiting = waitingCount()?.total ?? 0;
  if (waiting === 0) return;

  // Uploads that go on their own need nobody's attention. The corner is for
  // when a person is needed: to sign in, to finish a mapping, to send by hand.
  if (automaticWillSend()) return;

  // Somebody already working in the uploader is being told this by the Upload
  // screen. The reminder keeps running, so the prompt appears as soon as they
  // are doing something else.
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()) {
    return;
  }

  if (promptWindow && !promptWindow.isDestroyed()) {
    promptWindow.webContents.send("prompt:refresh", promptState());
    promptWindow.showInactive();
    return;
  }

  const area = screen.getPrimaryDisplay().workArea;
  const width = 380;
  const height = 240;
  promptWindow = new BrowserWindow({
    width,
    height,
    // The corner announcements come from, allowing for a taskbar wherever this
    // desktop keeps one: workArea already excludes it.
    x: area.x + area.width - width - 16,
    y: area.y + area.height - height - 16,
    frame: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: "#ffffff",
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // Shown without taking focus: somebody typing a result into WHONET must not
  // have the next keystroke land in this window.
  promptWindow.once("ready-to-show", () => promptWindow?.showInactive());
  promptWindow.on("closed", () => {
    promptWindow = null;
  });
  void promptWindow.loadURL("amrss://app/prompt.html");
}

/** Whether the automatic upload will send what is waiting without anybody. */
function automaticWillSend(): boolean {
  const state = store.read();
  if (state.schedule.mode !== "automatic") return false;
  return currentGate(state).allowed;
}

function closePrompt(): void {
  if (promptWindow && !promptWindow.isDestroyed()) promptWindow.close();
  promptWindow = null;
}

function refreshPrompt(): void {
  if (promptWindow && !promptWindow.isDestroyed()) {
    promptWindow.webContents.send("prompt:refresh", promptState());
  }
}

/**
 * Arm the quiet period.
 *
 * Called on every reload the watcher caused. Each write resets the clock, so
 * a bench entering twenty results gets one prompt after the last of them
 * rather than twenty.
 */
function armSettleTimer(): void {
  const state = store.read();
  if (!state.prompt.enabled) return;
  if (settleTimer) clearTimeout(settleTimer);
  const minutes = Math.max(1, state.prompt.settleMinutes);
  settleTimer = setTimeout(() => {
    settleTimer = null;
    openPrompt();
    startReminder();
  }, minutes * 60_000);
}

function startReminder(): void {
  const state = store.read();
  if (reminderTimer) clearInterval(reminderTimer);
  reminderTimer = null;
  const minutes = state.prompt.remindMinutes;
  if (!state.prompt.enabled || minutes <= 0) return;
  reminderTimer = setInterval(() => {
    // Nothing waiting means the reminder has done its job and stops; it is
    // armed again by the next thing the laboratory enters.
    if ((waitingCount()?.total ?? 0) === 0) {
      stopReminder();
      return;
    }
    openPrompt();
  }, Math.max(1, minutes) * 60_000);
}

function stopReminder(): void {
  if (reminderTimer) clearInterval(reminderTimer);
  reminderTimer = null;
}

ipcMain.handle("prompt:state", () => promptState());

ipcMain.handle("prompt:dismiss", () => {
  closePrompt();
  // Not a refusal to send, only "not now". The reminder keeps running, so the
  // results are raised again rather than forgotten.
  startReminder();
  return { ok: true };
});

ipcMain.handle("prompt:open", (_event, input: { route?: string } = {}) => {
  closePrompt();
  showWindow(input.route ?? "upload");
  return { ok: true };
});

/**
 * Send, from the corner of the screen.
 *
 * `approve` is the sign-off, taken here only where the prompt showed the
 * figures it covers and nothing is blocking. Everything else about the send is
 * the same code the Upload screen runs: the same gate, the same batch, the
 * same log entry. A second path to transmission that checked less would be a
 * way around the first.
 */
ipcMain.handle("prompt:upload", async (_event, input: { approve?: boolean } = {}) => {
  if (input.approve) {
    const approval = approveCurrentData();
    if (!approval.ok) {
      return { ...approval, openUploader: true, route: "validation" };
    }
  }

  const gate = currentGate(store.read());
  if (!gate.allowed) {
    return {
      ok: false,
      message: gate.reason ?? "This batch cannot be sent yet.",
      // Everything the prompt cannot resolve sends the laboratory to the
      // screen that can.
      openUploader: gate.code !== "nothing_to_send" && gate.code !== "offline",
      route: gate.code === "blocking_findings" || gate.code === "not_approved"
        ? "validation"
        : gate.code === "not_signed_in"
          ? "settings"
          : "upload",
    };
  }

  const result = await sendPrepared("manual");
  if (result.ok) {
    stopReminder();
    refreshPrompt();
  }
  return { ...result, openUploader: !result.ok };
});

/** Serve the compiled renderer, and nothing outside it. */
function registerRendererProtocol(): void {
  const root = join(__dirname, "..", "renderer");
  protocol.handle("amrss", async (request) => {
    const url = new URL(request.url);
    const requested = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, "");
    const target = join(root, requested === "" ? "index.html" : requested);
    // Path traversal would turn the renderer into a reader of the whole disk.
    if (!target.startsWith(root)) return new Response("Not found", { status: 404 });
    try {
      return await net.fetch(pathToFileURL(target).toString());
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
}

/**
 * One uploader per computer.
 *
 * Without this, a laboratory whose window is hidden in the tray and who
 * double-clicks the desktop shortcut gets a second process: two file watchers,
 * two schedulers, two copies of a batch prepared from the same rows. The
 * second instance hands its arguments to the first and exits; the first shows
 * its window, which is what the person clicking actually wanted.
 */
const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on("second-instance", () => showWindow());
}

app.whenReady().then(() => {
  // Windows attributes a toast to the application through this identifier, and
  // shows nothing at all when it does not match the installed shortcut's.
  // Harmless elsewhere.
  app.setAppUserModelId("org.amrss.uploader");

  // Lift the sent-record list out of the settings file, which every screen
  // reads. Does nothing on an installation that has already been upgraded.
  store.migrateSentRecords();

  // The platform's dictionary and age grouping, as last synced, before the
  // first read: an uploader started offline still follows them.
  applyPlatformState();

  // A bench with no table interprets nothing, so put the shipped edition in
  // place before the first screen is drawn. Does nothing where a table is
  // already loaded.
  void loadSuppliedIfEmpty();

  registerRendererProtocol();
  buildMenu();
  buildTray();
  registerStartAtLoginOnce();
  createWindow();
  workspace.reload();
  live("info", `AMRSS Uploader ${UPLOADER_VERSION} started${startedHidden() ? " with the computer" : ""}.`);

  // What a closed application missed. Nothing here needs to settle — it was
  // entered before this run began — but a laboratory that opened the uploader
  // itself is already looking at the figure and does not need the corner too,
  // so only a run the login item started raises it.
  lastWaiting = waitingCount()?.total ?? 0;
  if (lastWaiting > 0 && startedHidden()) armSettleTimer();

  startConnectivityMonitor();
  startFileWatcher();
  startScheduler();

  // The sign-in from the last run, so uploading resumes with nobody at the
  // keyboard. Tried again by the connectivity monitor if the link is down.
  void restoreSession();

  // Ask the programme where it lives, after the window is up rather than
  // before. A laboratory on a slow link must not watch a blank screen while a
  // network call it never asked for decides whether the application opens; and
  // every outcome of this is non-fatal, so there is nothing to wait for.
  void refreshConnection();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

/** The last thing the address ladder decided, for the connection panel. */
let connectionNote = "";

/**
 * Run the address ladder and keep what it decided.
 *
 * Called at start-up and from the connection panel. Errors are swallowed on
 * purpose: this is an improvement to the address the application already has,
 * never a precondition for opening.
 */
async function refreshConnection(): Promise<string> {
  try {
    const resolved = await resolveConnection(store.read());
    if (resolved.next) store.write(resolved.next);
    connectionNote = resolved.detail;
    if (resolved.next) {
      // The address changed under the renderer's feet, which is exactly the
      // case where it must not keep showing the old one.
      mainWindow?.webContents.send("status:changed");
    }
    return resolved.detail;
  } catch (error) {
    connectionNote =
      error instanceof Error ? error.message : "Could not check the programme's address.";
    return connectionNote;
  }
}

// No window-all-closed quit: the uploader outlives its windows on purpose, or
// an entry made at four o'clock waits until somebody opens it again.
app.on("window-all-closed", () => undefined);

app.on("before-quit", () => {
  quitting = true;
});

function buildMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: "File",
      submenu: [
        {
          label: "Reload WHONET data",
          accelerator: "CmdOrCtrl+R",
          click: () => reloadAndNotify("manual"),
        },
        { type: "separator" },
        { label: "Close window (keeps uploading)", accelerator: "CmdOrCtrl+W", click: () => mainWindow?.close() },
        { label: "Quit — stops uploading", click: () => confirmQuit() },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
        { role: "toggleDevTools" },
      ],
    },
    {
      label: "Help",
      submenu: [
        {
          label: "Connection settings (IT)",
          click: () => send("amrss:open-connection-settings", {}),
        },
        { type: "separator" },
        {
          label: "About AMRSS Uploader",
          click: () => {
            void dialog.showMessageBox({
              type: "info",
              title: "AMRSS Uploader",
              message: `AMRSS Uploader ${UPLOADER_VERSION}`,
              detail:
                "Reads your WHONET database, checks it, shows you your own data, and submits " +
                "de-identified surveillance records to the AMRSS platform. Patient identifiers " +
                "never leave this computer." +
                (deployment.supportContact ? `\n\nSupport: ${deployment.supportContact}` : ""),
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ------------------------------------------------------------------ *
 * Live connection to the file and to the platform.
 * ------------------------------------------------------------------ */

function startConnectivityMonitor(): void {
  const run = async (): Promise<void> => {
    const state = store.read();
    const result = await probeConnectivity(state.apiUrl);
    if (connectivity.checkedAt !== null && connectivity.online !== result.online) {
      live(result.online ? "ok" : "warn", result.online ? "Connection to AMRSS restored." : `Connection lost: ${result.detail}`);
    }
    connectivity = {
      online: result.online,
      latencyMs: result.latencyMs,
      checkedAt: new Date().toISOString(),
      detail: result.detail,
    };

    // An offline session promotes itself the moment the link returns, so a
    // laboratory that started work on a dead connection does not have to sign
    // in again to upload.
    if (result.online && session.current?.mode === "offline") {
      await session.upgradeIfPossible(state.apiUrl);
    }
    // The sign-in saved by the last run, resumed once the link is there.
    if (result.online && session.hasSavedSignIn) await restoreSession();
    // Renew the session before it lapses, so the uploader stays able to send
    // for as long as it runs.
    if (result.online) await session.keepAlive(state.apiUrl);

    if (
      result.online &&
      session.isOnline &&
      (Date.now() - lastStandingAt > STANDING_REFRESH_MS || !currentStanding(store.read()))
    ) {
      await refreshStanding();
    }

    // The platform's dictionary, age groups and headers, asked for again on
    // a timer: a change made online takes effect here without anybody
    // signing in again.
    if (result.online && session.isOnline && Date.now() - lastPlatformSyncAt > PLATFORM_SYNC_MS) {
      const changed = await syncPlatformVocabulary();
      if (changed) {
        reloadAndNotify("platform");
        return;
      }
    }

    // A threshold the programme publishes governs every figure from the moment
    // it is published, including the ones on this machine. Asked for again once
    // the cached copy is stale rather than on every tick, and only while there
    // is a signed-in session to ask with.
    const cachedAt = state.reportingThreshold?.readAt;
    const stale = !cachedAt || Date.now() - Date.parse(cachedAt) > THRESHOLD_STALE_MS;
    if (result.online && session.isOnline && stale && (await refreshReportingThreshold())) {
      // Every percentage on screen was computed against the old number.
      reloadAndNotify("thresholds");
      return;
    }

    // Sent on every tick rather than only on change: the payload also carries
    // the workspace, the schedule and the upload gate, and the shell redraws
    // its header from it.
    send("amrss:status", statusPayload(store.read()));
  };

  void run();
  if (connectivityTimer) clearInterval(connectivityTimer);
  const seconds = Math.max(10, store.read().connectivity.pollSeconds);
  connectivityTimer = setInterval(() => void run(), seconds * 1000);
}

/**
 * Follow the WHONET file.
 *
 * WHONET writes to its database every time a result is entered, and a laboratory
 * that has just entered twenty results should see twenty results here. A watcher
 * catches the write immediately; the poll behind it is the backstop for the
 * cases watchers miss — network shares, and editors that replace the file rather
 * than writing into it.
 *
 * Reloads are debounced. A single WHONET save produces several filesystem
 * events, and re-reading four times would be visible as a stutter.
 */
function startFileWatcher(): void {
  stopFileWatcher();
  const state = store.read();
  if (!state.realtime.enabled || state.whonetDatabasePaths.length === 0) return;

  // Every file is watched, not only the current year. A laboratory correcting
  // an old result in its 2025 file should see the correction appear here just
  // as quickly as a result entered this morning.
  for (const path of state.whonetDatabasePaths) {
    try {
      watchers.push(watch(path, () => scheduleReload()));
    } catch {
      // Unwatchable path (a network share, most often). The poll below still
      // catches changes; it is slower, not absent.
    }
  }

  const seconds = Math.max(5, state.realtime.pollSeconds);
  watchTimer = setInterval(() => {
    const snapshot = workspace.snapshot();
    if (snapshot.sources.length === 0) return;
    try {
      const changed = snapshot.sources.some((source) => {
        if (source.fileModifiedMs === null) return false;
        return statSync(source.path).mtimeMs !== source.fileModifiedMs;
      });
      if (changed) {
        scheduleReload();
      }
    } catch {
      /* the file is momentarily locked by WHONET; the next tick will see it */
    }
  }, seconds * 1000);
}

function stopFileWatcher(): void {
  for (const open of watchers) open.close();
  watchers = [];
  if (watchTimer) clearInterval(watchTimer);
  watchTimer = null;
}

/** Until when a change to the WHONET files is this application's own save,
 * which the database view has already redrawn for: not news to announce. */
let ownWriteUntil = 0;

function scheduleReload(): void {
  if (reloadTimer) clearTimeout(reloadTimer);
  reloadTimer = setTimeout(
    () => reloadAndNotify(Date.now() < ownWriteUntil ? "database" : "watcher"),
    1500,
  );
}

function reloadAndNotify(trigger: string): void {
  let state = store.read();
  let snapshot = workspace.reload(state);

  // A batch prepared before this read describes data that may no longer be
  // what the file holds. It is built again when it is next needed.
  pending = null;
  if (trigger === "watcher" || trigger === "setup" || trigger === "manual" || trigger === "database") {
    lastDataChangeAt = Date.now();
  }

  // Keep the mapping working as the file and the platform change under it.
  // Anything changed here is recorded where the Code mapping screen shows it,
  // and the data read once more against the repaired mapping.
  if (maintainMapping()) {
    state = store.read();
    snapshot = workspace.reload(state);
  }

  // The sign-off is a statement about data that has now changed.
  if (state.approval && !approvalIsCurrent(state.approval, snapshot.fingerprint)) {
    store.write({ ...state, approval: null });
  }

  send("amrss:data", { snapshot, trigger });
  send("amrss:status", statusPayload(store.read()));
  refreshTray();

  // Only a change the watcher saw arms the prompt. A reload somebody asked
  // for is a person already sitting in front of the application, who does not
  // need a window in the corner telling them what they just did.
  const waiting = waitingCount()?.total ?? 0;
  if (trigger === "watcher" && waiting > lastWaiting) {
    armSettleTimer();
    const fresh = waiting - lastWaiting;
    live("in", `WHONET: ${fresh.toLocaleString()} new or changed ${fresh === 1 ? "result" : "results"} seen. ${waiting.toLocaleString()} waiting to upload.`);
  }
  lastWaiting = waiting;
  refreshPrompt();
  refreshLive();
}

/** The batch prepared and not yet sent, read through a function so the
 * compiler does not assume an `await` left it unchanged. */
function pendingBatch(): ReturnType<typeof buildBatch> | null {
  return pending;
}

/**
 * Keep the mapping working as the file and the platform change.
 *
 * A column WHONET renamed, a new column the programme lists, a code typed out
 * as a name: each is matched here when the match is certain, recorded on the
 * Code mapping screen, and left for a person when it is not. Returns whether
 * anything changed, so the caller can read the data again.
 */
function maintainMapping(): boolean {
  const state = store.read();
  const dataset = workspace.rawDataset;
  if (!state.profile || !dataset) return false;

  const notices: Array<{ at: string; message: string }> = [];
  const at = new Date().toISOString();
  let book: CorrectionBook = store.readCorrections();
  const origins = { ...(book.origins ?? {}) };
  let profile = state.profile;

  const { mapping, repairs } = repairHeaders(
    activeDataHeaders(),
    mappingFromProfile(state.profile),
    dataset.columns,
    new Set(state.unsetHeaders),
  );
  if (repairs.length > 0) {
    const repaired = profileFromMapping(mapping, {
      table: state.profile.table,
      resultLayout: state.profile.resultLayout,
      antibioticColumnPattern: state.profile.antibioticColumnPattern,
    });
    if (repaired) {
      profile = repaired;
      for (const repair of repairs) {
        origins[`header:${repair.key}`] = "auto";
        notices.push({ at, message: `${repair.label} is now read from ${repair.to}. ${repair.reason}` });
      }
    }
  }

  const decisions = automaticCodeMappings({
    records: dataset.records,
    agentColumns: dataset.agentColumns,
    book,
  });
  for (const decision of decisions) {
    if (decision.kind === "sex" || decision.kind === "careSetting") {
      const values = book.valueMaps ?? emptyValueMaps();
      book = {
        ...book,
        valueMaps: {
          ...values,
          [decision.kind]: { ...values[decision.kind], [decision.from]: decision.to },
        } as typeof values,
      };
    } else {
      book = mapCode(book, decision.kind, decision.from, decision.to);
    }
    origins[`${decision.kind}:${decision.from}`] = "auto";
    notices.push({ at, message: `"${decision.from}" is read as ${decision.to}. ${decision.reason}` });
  }

  if (notices.length === 0) return false;
  if (decisions.length > 0 || repairs.length > 0) store.writeCorrections({ ...book, origins });
  store.write({
    ...store.read(),
    profile,
    mappingNotices: [...notices, ...state.mappingNotices].slice(0, 50),
  });
  return true;
}

function startScheduler(): void {
  if (scheduleTimer) clearInterval(scheduleTimer);
  scheduleTimer = setInterval(() => void runScheduledUpload(), 30_000);
}

/**
 * The automatic run.
 *
 * As results are entered (the default): once WHONET has been quiet for the
 * quiet period and something is waiting, it sends. On a clock: when the
 * schedule says. Either way it runs everything the send button checks, sends
 * only records that passed validation, and reports a refusal — once, not
 * every tick — rather than retrying silently, because an upload that has been
 * failing quietly for a fortnight is worse than none.
 */
async function runScheduledUpload(): Promise<void> {
  const state = store.read();
  if (state.schedule.mode !== "automatic" || automaticRunning) return;

  const now = Date.now();
  const due =
    state.schedule.frequency === "on_entry"
      ? onEntryDue({
          schedule: state.schedule,
          waiting: waitingCount()?.total ?? 0,
          lastChangeAt: lastDataChangeAt,
          retryAfter: retryAfterMs,
          now,
        })
      : (retryAfterMs === null || now >= retryAfterMs) &&
        isDue(state.schedule, state.lastAutomaticRunAt, new Date(now));
  if (!due) return;

  automaticRunning = true;
  try {
    await automaticUpload(state);
  } finally {
    automaticRunning = false;
  }
}

/** How long to wait after a refusal. A dropped connection or an expired
 * sign-in is retried soon, because it clears on its own; a finding a person
 * has to fix waits the facility's retry interval. */
function retryDelayMs(code: string, retryMinutes: number): number {
  if (code === "offline" || code === "failed") return 2 * 60_000;
  if (code === "not_signed_in") return 60_000;
  return Math.max(1, retryMinutes) * 60_000;
}

async function automaticUpload(state: UploaderState): Promise<void> {
  const record = (ok: boolean, code: string, message: string, records = 0): void => {
    const attempt = { at: new Date().toISOString(), ok, code, message, records };
    store.write({ ...store.read(), lastAutomaticAttempt: attempt });
    // Said once per kind of refusal, and every time something was sent.
    const signature = ok ? null : `${code}|${message}`;
    if (code !== "nothing_to_send" && (ok || signature !== lastReportedRefusal)) {
      send("amrss:schedule", { ran: ok, at: attempt.at, reason: message, code });
      if (!ok) live(code === "offline" ? "warn" : "err", `Held back: ${message}`);
    }
    refreshLive();
    lastReportedRefusal = signature;
  };

  const gate = currentGate(state);
  if (!gate.allowed) {
    // A blocked run stays due. `lastAutomaticRunAt` records when a batch
    // actually went, so once the obstacle clears the next tick sends.
    retryAfterMs = Date.now() + retryDelayMs(gate.code, state.schedule.retryMinutes);
    record(false, gate.code, gate.reason ?? "Not ready to send.");
    // A refusal a person has to resolve is the one thing worth the corner.
    if (gate.code !== "nothing_to_send" && gate.code !== "offline") {
      openPrompt();
    }
    send("amrss:status", statusPayload(store.read()));
    return;
  }

  // Always built afresh: the data is what it is now, not what it was when
  // somebody last opened the Upload screen.
  pending = null;
  const prepared = await prepareBatch(store.read());
  if (!prepared.ok) {
    const nothing = /^Nothing (new )?to send/.test(prepared.message);
    retryAfterMs = nothing ? null : Date.now() + retryDelayMs("failed", state.schedule.retryMinutes);
    if (nothing) store.write({ ...store.read(), lastAutomaticRunAt: new Date().toISOString() });
    record(nothing, nothing ? "nothing_to_send" : "failed", prepared.message);
    send("amrss:status", statusPayload(store.read()));
    return;
  }

  const count = pendingBatch()?.summary.isolateCount ?? 0;
  live("info", `Uploading ${count.toLocaleString()} ${count === 1 ? "record" : "records"}…`);
  const result = await sendPrepared("automatic");
  retryAfterMs = result.ok ? null : Date.now() + retryDelayMs("failed", state.schedule.retryMinutes);
  if (result.ok) {
    store.write({ ...store.read(), lastAutomaticRunAt: new Date().toISOString() });
    notify(
      "Results uploaded to AMRSS",
      `${count.toLocaleString()} ${count === 1 ? "record" : "records"} sent automatically.`,
    );
  }
  record(
    result.ok,
    result.ok ? "sent" : "failed",
    result.ok
      ? `Sent ${count.toLocaleString()} ${count === 1 ? "record" : "records"}. ${result.message}`
      : result.message,
    result.ok ? count : 0,
  );
  send("amrss:status", statusPayload(store.read()));

  // More may be waiting: a history refresh goes in several batches, and
  // results entered while this one was sending wait their own quiet period.
  if (result.ok && (waitingCount()?.total ?? 0) > 0) retryAfterMs = Date.now() + 15_000;
}

/* ------------------------------------------------------------------ *
 * Status, the payload the whole shell is drawn from.
 * ------------------------------------------------------------------ */

/**
 * Whether the stored mapping still answers every compulsory header.
 *
 * Recomputed rather than stored, because the question changes without the
 * facility doing anything: a programme marking a header compulsory this
 * morning has asked every laboratory already running a question it answered
 * before the header existed.
 */
function mappingGaps(state: UploaderState): MappingProblem[] {
  if (!state.profile) return [];
  return mappingProblems(activeDataHeaders(), mappingFromProfile(state.profile), [
    ...columnsOfProfile(state.profile),
  ]);
}

/**
 * The columns a stored profile names.
 *
 * Checking the mapping outside the file-chooser can only ask whether every
 * compulsory header has been answered — whether the answer still exists in
 * the file is a question for the next read, which reports it against the
 * file. Passing the profile's own columns as the available set is what makes
 * that limit explicit rather than accidental.
 */
function columnsOfProfile(profile: NonNullable<UploaderState["profile"]>): string[] {
  return [
    ...new Set(
      Object.values(mappingFromProfile(profile)).filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      ),
    ),
  ];
}

function currentGate(state: UploaderState) {
  const snapshot = workspace.snapshot();
  const report = workspace.validation;
  const waiting = waitingCount();
  return evaluateUploadGate({
    amendments: waiting?.amended ?? 0,
    signedIn: session.current !== null,
    online: connectivity.online && session.isOnline,
    setupComplete: setupComplete(state),
    mappingComplete: mappingGaps(state).length === 0,
    blockingFindings: report?.blocking ?? 0,
    // What is actually waiting, not every clean record: those are mostly
    // on the platform already. Where the count cannot be made yet, the clean
    // records stand in, and the batch builder decides.
    recordsReady: waiting?.total ?? report?.recordsReady ?? snapshot.recordCount,
    requireValidation: state.schedule.requireValidation,
    requireSignOff: state.schedule.requireValidatedSignOff,
    approvalCurrent: approvalIsCurrent(state.approval, snapshot.fingerprint),
  });
}

function statusPayload(state: UploaderState) {
  const snapshot = workspace.snapshot();
  const current = session.current;
  return {
    uploaderVersion: UPLOADER_VERSION,
    session: current
      ? {
          fullName: current.profile.fullName,
          role: current.profile.role,
          roleLabel: roleLabel(current.profile.role),
          email: current.profile.email,
          username: current.profile.username,
          facilityId: current.profile.facilityId,
          permissions: current.profile.permissions,
          mustChangePassword: current.profile.mustChangePassword,
          regionalBlockId: current.profile.regionalBlockId,
          breakpoints: current.profile.breakpoints,
          mode: current.mode,
          offlineDaysRemaining: current.offlineDaysRemaining,
          signedInAt: current.signedInAt,
        }
      : null,
    connectivity,
    facility: { code: state.facilityCode, name: state.facilityName },
    apiUrl: state.apiUrl,
    webUrl: state.webUrl,
    connection: {
      source: state.connectionSource,
      sourceLabel: CONNECTION_SOURCE_LABEL[state.connectionSource],
      discoveryUrl: state.discoveryUrl,
      note: connectionNote,
      // What the first-run screen asks for. True only when there is genuinely
      // nowhere to send data AND somewhere to redeem a code against, because
      // asking for a code that cannot be presented anywhere is a dead end
      // dressed up as a form.
      needsEnrollment: !state.apiUrl && Boolean(state.discoveryUrl),
    },
    setupComplete: setupComplete(state),
    mapping: {
      complete: mappingGaps(state).length === 0,
      problems: mappingGaps(state),
      source: state.dataHeaders?.length ? "platform" : "shipped",
      readAt: state.dataHeadersReadAt,
    },
    schedule: {
      ...state.schedule,
      description: describeSchedule(state.schedule),
      nextRunAt: nextRunAt(state.schedule, state.lastAutomaticRunAt, new Date())?.toISOString() ?? null,
    },
    realtime: state.realtime,
    background: { ...state.background, ...loginItemState() },
    prompt: state.prompt,
    connectivitySettings: state.connectivity,
    analysis: state.analysis,
    // The programme's number, not a setting. Carried with its provenance
    // because a laboratory looking at a cell marked "withheld" is entitled to
    // know on whose authority, and whether this machine has heard recently.
    reportingThreshold: {
      minimumIsolates: analysisOptions(state).minimumIsolates,
      source: state.reportingThreshold ? "platform" : "shipped",
      version: state.reportingThreshold?.version ?? null,
      effectiveFrom: state.reportingThreshold?.effectiveFrom ?? null,
      readAt: state.reportingThreshold?.readAt ?? null,
    },
    approval: state.approval,
    approvalCurrent: approvalIsCurrent(state.approval, snapshot.fingerprint),
    // What the platform does not yet have, by kind. The only honest answer
    // to "how many are ready to upload": the clean records Validation counts
    // are mostly on the platform already.
    pending: waitingCount(),
    platformStanding: currentStanding(state),
    automation: {
      lastAttempt: state.lastAutomaticAttempt,
      lastChangeAt: new Date(lastDataChangeAt).toISOString(),
      retryAt: retryAfterMs ? new Date(retryAfterMs).toISOString() : null,
      running: automaticRunning,
    },
    platformSync: {
      contractVersion: state.contract?.version ?? null,
      contractReadAt: state.contract?.readAt ?? null,
      ageGroups: activeAgeScheme().source,
      dictionary: dictionaryState().source,
      dictionaryVersion: dictionaryState().version,
      dictionaryReadAt: state.dictionary?.readAt ?? null,
      headersReadAt: state.dataHeadersReadAt,
      canEdit: Boolean(state.dictionary?.can_edit) && session.isOnline,
    },
    mappingAttention: mappingOverview()?.needsDecision ?? 0,
    gate: currentGate(state),
    daysUntilDue: daysUntilDue(state),
    lastSyncAt: state.lastSyncAt,
    workspace: snapshot,
    logIntegrity: verifyLog(state.log),
    uploadCount: state.log.length,
  };
}

/* ------------------------------------------------------------------ *
 * IPC.
 * ------------------------------------------------------------------ */

ipcMain.handle("app:status", () => statusPayload(store.read()));

ipcMain.handle("app:settings", () => {
  const state = store.read();
  return {
    ...state,
    hasSalt: store.hasSalt(),
    stateDirectory: store.stateDirectory,
  };
});

ipcMain.handle("settings:save", (_event, patch: Partial<UploaderState>) => {
  const previous = store.read();
  const next: UploaderState = {
    ...previous,
    ...patch,
    apiUrl: patch.apiUrl !== undefined ? normaliseApiUrl(patch.apiUrl) : previous.apiUrl,
    schedule: { ...previous.schedule, ...(patch.schedule ?? {}) },
    realtime: { ...previous.realtime, ...(patch.realtime ?? {}) },
    background: { ...previous.background, ...(patch.background ?? {}) },
    prompt: { ...previous.prompt, ...(patch.prompt ?? {}) },
    connectivity: { ...previous.connectivity, ...(patch.connectivity ?? {}) },
    analysis: { ...previous.analysis, ...(patch.analysis ?? {}) },
  };
  store.write(next);

  // Settings that change how the application listens take effect immediately
  // rather than at the next restart.
  if (
    patch.realtime !== undefined ||
    patch.whonetDatabasePaths !== undefined ||
    patch.includeUntestedIsolates !== undefined ||
    // Which method a laboratory reads changes what counts as covered, so the
    // coverage figure and the grid are recomputed rather than left stale.
    patch.testingMethod !== undefined
  ) {
    startFileWatcher();
    reloadAndNotify("settings");
  }
  if (patch.connectivity !== undefined || patch.apiUrl !== undefined) startConnectivityMonitor();
  // Another laboratory's count is not this one's: ask for the new one now,
  // rather than show "not read yet" until the next connectivity tick.
  if (patch.facilityCode !== undefined && patch.facilityCode !== previous.facilityCode) {
    void refreshStanding();
  }

  if (patch.prompt !== undefined) {
    // A prompt turned off should go away now, not at the end of its own
    // reminder interval.
    if (!next.prompt.enabled) {
      stopReminder();
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = null;
      closePrompt();
    } else {
      startReminder();
    }
  }

  if (patch.background !== undefined && patch.background.startAtLogin !== undefined) {
    setStartAtLogin(next.background.startAtLogin);
    refreshTray();
  }

  return statusPayload(next);
});

/**
 * Choose the WHONET files this laboratory contributes from.
 *
 * Several at once, because WHONET keeps a data file per year and a laboratory
 * enrolling with three years of history should be able to say so in one pass
 * rather than three. A laboratory that keeps one file for every year picks one
 * and nothing else about the flow differs.
 *
 * The profile is detected against the first file chosen and applied to all of
 * them: they are the same laboratory's exports from the same WHONET
 * configuration, so a second detection would either agree or indicate that one
 * of the files does not belong with the others — which the per-file read
 * reports as a problem against that file rather than hiding.
 */
/**
 * Read the platform's data headers and cache them.
 *
 * Failure is not an error anybody needs to see. The cached copy, or the
 * shipped list, is a working answer, and a laboratory signing in on a bad
 * line should not be told its configuration is broken because one of several
 * calls did not land.
 */
async function refreshDataHeaders(): Promise<DataHeader[]> {
  const result = await platform.dataHeaders();
  if (!result.ok || result.data.length === 0) return activeDataHeaders();
  const state = store.read();
  store.write({ ...state, dataHeaders: result.data, dataHeadersReadAt: new Date().toISOString() });
  return result.data;
}

/**
 * Read the programme's reporting threshold and cache it.
 *
 * Returns whether the number changed, because that is the only case worth
 * redrawing for: every percentage on the Analysis screen is computed against
 * it, and a laboratory looking at a figure should not have to reopen the
 * application to see it obey a decision the programme published this morning.
 *
 * Failure is silent for the same reason it is for the data headers. The cached
 * threshold, or the shipped one, is a working answer, and a laboratory on a bad
 * line should not be told its analysis is broken.
 */
async function refreshReportingThreshold(): Promise<boolean> {
  const result = await platform.reportingThreshold();
  if (!result.ok) return false;
  const state = store.read();
  const before = state.reportingThreshold?.minimumIsolates;
  store.write({
    ...state,
    reportingThreshold: { ...result.data, readAt: new Date().toISOString() },
  });
  return before !== result.data.minimumIsolates;
}

/** How often the platform's count for this laboratory is asked for again. */
const STANDING_REFRESH_MS = 2 * 60 * 1000;
let lastStandingAt = 0;

/**
 * Ask the platform what it holds and counts for this laboratory.
 *
 * The only honest source for "on the platform". What this computer sent is
 * not what the platform counts: a batch held for review is not counted until
 * somebody accepts it, and a correction waits beside the figure it replaces.
 * The website reads the same count, so the two cannot disagree.
 *
 * Quiet on failure, like every other platform read: the last answer stays on
 * screen, dated.
 */
async function refreshStanding(): Promise<void> {
  const state = store.read();
  // Only a question actually asked starts the interval: a call made before
  // the facility was known must not hold the answer back for two minutes.
  if (!session.isOnline || !state.facilityCode) return;
  lastStandingAt = Date.now();
  const result = await platform.facilityStanding(state.facilityCode);
  if (!result.ok) return;
  const latest = store.read();
  store.write({
    ...latest,
    platformStanding: { ...result.data, readAt: new Date().toISOString() },
    // The configuration every batch is checked against. An account tied to no
    // single laboratory gets no facility at sign-in, so without this its
    // batches declared none and were all held as a configuration mismatch.
    // Same rule as at sign-in: only when the platform states one.
    whonetConfigVersion: result.data.whonetConfigVersion ?? latest.whonetConfigVersion,
  });
  await refreshBatchOutcomes();
  send("amrss:status", statusPayload(store.read()));
  refreshLive();
}

/** Platform states an upload can still move out of. */
const UNDECIDED = new Set(["staged", "qc_hold", "quarantined"]);

/**
 * Ask what became of uploads that were held when they were sent.
 *
 * Without this the history said "Held for review" for ever, beside an "on the
 * platform" figure that already counted the batch once a reviewer accepted
 * it: the same upload described two ways on one screen. Only the few still
 * undecided are asked about, newest first.
 */
async function refreshBatchOutcomes(): Promise<void> {
  const state = store.read();
  const outcomes = state.batchOutcomes ?? {};
  const open = state.log
    .filter((entry) => entry.batchId && UNDECIDED.has(outcomes[entry.batchId] ?? entry.status))
    .slice(-20)
    .reverse();
  if (open.length === 0) return;
  const next = { ...outcomes };
  let changed = false;
  for (const entry of open) {
    const result = await platform.batch(entry.batchId!);
    if (!result.ok) continue;
    if (next[entry.batchId!] !== result.data.status) {
      next[entry.batchId!] = result.data.status;
      changed = true;
    }
  }
  if (changed) store.write({ ...store.read(), batchOutcomes: next });
}

/** The cached standing, where it is about the facility now configured. */
function currentStanding(state: UploaderState) {
  const standing = state.platformStanding;
  return standing && standing.facilityCode === state.facilityCode ? standing : null;
}

/** How often the platform's dictionary, contract and headers are re-read. */
const PLATFORM_SYNC_MS = 10 * 60 * 1000;

/**
 * Read the platform's contract, dictionary and data headers, and put them in
 * force. Returns whether any of them changed.
 *
 * Every failure is quiet: the cached copies are a working answer, and a
 * laboratory on a bad line must not be told its mapping is broken because a
 * request did not land.
 */
async function syncPlatformVocabulary(): Promise<boolean> {
  lastPlatformSyncAt = Date.now();
  const before = store.read();
  let changed = false;
  const readAt = new Date().toISOString();

  const contract = await platform.contract();
  if (contract.ok && contract.data.version !== before.contract?.version) {
    const previousScheme = activeAgeScheme();
    const nextScheme = schemeFromContract(contract.data);
    const state = store.read();
    store.write({
      ...state,
      contract: { ...contract.data, readAt },
      // The grouping being left behind is remembered, so records sent under
      // it are recognised and refreshed rather than counted as corrections.
      previousAgeSchemes:
        nextScheme && nextScheme.version !== previousScheme.version && previousScheme.source === "platform"
          ? [previousScheme, ...state.previousAgeSchemes].slice(0, 4)
          : state.previousAgeSchemes,
    });
    changed = true;
  } else if (contract.ok) {
    store.write({ ...store.read(), contract: { ...contract.data, readAt } });
  }

  const dictionary = await platform.dictionary();
  if (dictionary.ok) {
    const versionChanged = dictionary.data.version !== before.dictionary?.version;
    const editChanged = dictionary.data.can_edit !== before.dictionary?.can_edit;
    store.write({ ...store.read(), dictionary: { ...dictionary.data, readAt } });
    if (versionChanged) changed = true;
    else if (editChanged) send("amrss:status", statusPayload(store.read()));
  }

  const headersBefore = JSON.stringify(before.dataHeaders ?? []);
  const headers = await refreshDataHeaders();
  if (JSON.stringify(headers) !== headersBefore && store.read().dataHeaders?.length) changed = true;

  if (changed) {
    applyPlatformState();
    overviewCache = null;
  }
  return changed;
}

/** How long a cached reporting threshold is taken on trust before the
 *  connectivity tick asks the platform again. Long enough that a laboratory
 *  costs the API one small request an hour, short enough that a threshold
 *  published in the morning is in force at the bench the same morning. */
const THRESHOLD_STALE_MS = 10 * 60 * 1000;

/** The headers to work from now: the platform's if they have ever been read,
 * the installer's otherwise. */
/**
 * Registry keys of the programme-defined headers whose values may be sent.
 *
 * Read from the registry rather than from the mapping: a facility maps a column
 * because it has one, and whether the value leaves the laboratory is a decision
 * made at national level. A header the registry holds locally is mapped, read,
 * shown on the row and never transmitted.
 */
function transmittedCustomKeys(): Set<string> {
  return new Set(
    activeDataHeaders()
      .filter((header) => !header.isBuiltin && header.isActive && header.transmission === "surveillance")
      .map((header) => header.key),
  );
}

/**
 * The programme-defined headers this facility mapped, for the workbook.
 *
 * Ordered as the registry orders them, so the columns a laboratory sees in the
 * spreadsheet are in the order it answered them on the mapping screen.
 */
function mappedCustomHeaders(): Array<{ label: string; column: string; transmitted: boolean }> {
  const mapped = store.read().profile?.customColumns ?? {};
  return activeDataHeaders()
    .filter((header) => !header.isBuiltin && header.isActive && mapped[header.key])
    .map((header) => ({
      label: header.label,
      column: mapped[header.key]!,
      transmitted: header.transmission === "surveillance",
    }));
}

function activeDataHeaders(): DataHeader[] {
  const cached = store.read().dataHeaders;
  return cached?.length ? cached : shippedHeaders(CANDIDATES);
}

/**
 * The headers, with where they came from.
 *
 * The screen says which, because "the programme has not been reached, so this
 * is the list the installer shipped with" is the difference between a mapping
 * a facility can rely on and one that may be missing a header the programme
 * added last month.
 */
ipcMain.handle("setup:dataHeaders", async (_event, input?: { refresh?: boolean }) => {
  if (input?.refresh) await refreshDataHeaders();
  const state = store.read();
  return {
    headers: activeDataHeaders(),
    source: state.dataHeaders?.length ? "platform" : "shipped",
    readAt: state.dataHeadersReadAt,
  };
});

/**
 * What is wrong with a mapping as it stands.
 *
 * The screen calls this on every change rather than carrying its own copy of
 * the rules. One implementation, so a screen that says "ready" cannot be
 * refused a moment later, and a rule the programme changes does not have to
 * be changed in two places.
 */
ipcMain.handle(
  "setup:checkMapping",
  (_event, input: { mapping: ColumnMapping; availableColumns: string[] }) =>
    mappingProblems(activeDataHeaders(), input.mapping ?? {}, input.availableColumns ?? []),
);

/**
 * Re-open the mapping for the file already in use.
 *
 * Needed because the question can change without the facility touching
 * anything: a programme that makes a header compulsory has asked every
 * laboratory already running to answer it, and making them choose their file
 * again to do so would risk the file list and the corrections attached to it.
 *
 * The stored answers are kept over the fresh detection: a facility that
 * corrected a wrong guess last year must not have the guess put back.
 */
ipcMain.handle("setup:reviewMapping", () => {
  const state = store.read();
  const path = state.whonetDatabasePaths[0] ?? null;
  if (!path) return { detection: null, path: null };
  try {
    const detection = detectProfile(path, activeDataHeaders());
    const stored = state.profile ? mappingFromProfile(state.profile) : {};
    return {
      detection: { ...detection, mapping: { ...detection.mapping, ...stored } },
      path,
    };
  } catch (error) {
    return { detection: null, path, error: (error as Error).message };
  }
});

ipcMain.handle("setup:chooseWhonetFile", async () => {
  const result = await dialog.showOpenDialog({
    title: "Select your WHONET data file or files",
    properties: ["openFile", "multiSelections"],
    filters: [
      { name: "WHONET database", extensions: ["sqlite", "sqlite3", "db", "mdb"] },
      { name: "All files", extensions: ["*"] },
    ],
  });
  if (result.canceled || result.filePaths.length === 0) return null;

  const paths = result.filePaths;
  const path = paths[0] as string;
  try {
    const detection = detectProfile(path, activeDataHeaders());
    return { path, paths, detection };
  } catch (error) {
    return { path, paths, detection: null, error: (error as Error).message };
  }
});

ipcMain.handle(
  "setup:confirmWhonetFile",
  (
    _event,
    input: {
      path: string;
      paths?: string[];
      /** The facility's confirmed mapping: platform header → its own column. */
      mapping?: ColumnMapping;
      table?: string;
      availableColumns?: string[];
      /** A whole profile, as versions before the mapping screen sent. */
      profile?: unknown;
      add?: boolean;
    },
  ) => {
    const state = store.read();
    const chosen = (input.paths?.length ? input.paths : [input.path]).filter(Boolean);
    // Adding keeps the existing files, and keeps the existing first one first:
    // its row keys are what every correction already made is attached to.
    const paths = input.add ? [...state.whonetDatabasePaths, ...chosen] : chosen;

    let profile = input.profile as UploaderState["profile"];
    let problems: ReturnType<typeof mappingProblems> = [];

    if (input.mapping && input.table) {
      // Only the four columns without which a record cannot be read at all
      // refuse the file here. Anything else the mapping leaves open (a
      // compulsory header with no column, two headers on one column) is
      // saved and shown on the Code mapping screen as a decision to make, and
      // the upload gate holds uploads until it is made: a laboratory should
      // not have to finish every row before its file can even be read.
      problems = mappingProblems(activeDataHeaders(), input.mapping, input.availableColumns ?? []);
      profile = profileFromMapping(input.mapping, { table: input.table });
      if (!profile) {
        return {
          ok: false,
          problems,
          message:
            "A record cannot be read without the patient identifier, specimen date, specimen type and organism.",
          status: statusPayload(state),
        };
      }
    }

    store.write({
      ...state,
      whonetDatabasePaths: [...new Set(paths)],
      profile,
      setupCompletedAt: state.setupCompletedAt ?? new Date().toISOString(),
      approval: null,
    });
    startFileWatcher();
    reloadAndNotify("setup");
    return { ok: true, problems, message: "", status: statusPayload(store.read()) };
  },
);

/**
 * Stop contributing from one file.
 *
 * Removing the primary is refused rather than quietly re-keying every row of
 * whichever file became first: corrections are attached to the primary's keys,
 * and silently detaching a laboratory's corrections is worse than asking it to
 * choose its files again.
 */
ipcMain.handle("setup:removeWhonetFile", (_event, input: { path: string }) => {
  const state = store.read();
  const paths = state.whonetDatabasePaths;
  if (paths.length > 1 && paths[0] === input.path) {
    return {
      ok: false,
      message:
        "This is the primary file — the one the column mapping was read from and the one your corrections are attached to. Choose your files again to change it.",
      status: statusPayload(state),
    };
  }
  store.write({
    ...state,
    whonetDatabasePaths: paths.filter((path) => path !== input.path),
    approval: null,
  });
  startFileWatcher();
  reloadAndNotify("setup");
  return { ok: true, status: statusPayload(store.read()) };
});

/**
 * Take the platform's word for which laboratory this is.
 *
 * The facility code used to be typed into a settings box and trusted. A typed
 * code can be anything, and the one thing a laboratory most readily has to hand
 * is its enrollment code — paste that in and every upload is refused for
 * declaring a facility the account is not scoped to, which is exactly what
 * happened in the field. The platform knows who the account belongs to, so it
 * says so at sign-in and the answer is written here, overwriting whatever was
 * typed. Changes made on the web console therefore reach the uploader at the
 * next sign-in without anybody re-keying anything.
 *
 * Null leaves the stored values alone: an authority account tied to no single
 * laboratory, or a platform too old to send it, must not blank a facility that
 * has been uploading perfectly well.
 */
function adoptFacilityIdentity(identity: FacilityIdentity | null): void {
  if (!identity) return;
  const state = store.read();
  if (
    state.facilityCode === identity.code &&
    state.facilityName === identity.name &&
    state.whonetConfigVersion === identity.whonetConfigVersion
  ) {
    return;
  }
  store.write({
    ...state,
    facilityCode: identity.code,
    facilityName: identity.name,
    // Only when the platform states one: a laboratory that set its own version
    // locally keeps it until the platform has an opinion.
    whonetConfigVersion: identity.whonetConfigVersion ?? state.whonetConfigVersion,
  });
}

/**
 * What a new session is the moment for: the platform's breakpoints, headers,
 * threshold, dictionary and age groups, and the facility it uploads for.
 */
async function afterSignIn(online: boolean): Promise<void> {
  const current = store.read();
  const profile = session.current?.profile;
  if (online && profile) {
    await syncBreakpoints(current.apiUrl, {
      facilityKeepsItsOwn: profile.breakpoints.source === "facility",
    });
    // The same moment is the right one for the data headers: a programme
    // that relabelled one, or made one compulsory, has said so by now and
    // the mapping screen should be drawn from its answer rather than the
    // installer's. And for the reporting threshold, which decides every
    // percentage the laboratory is about to look at.
    await refreshDataHeaders();
    await refreshReportingThreshold();
    await syncPlatformVocabulary();
  }
  if (profile) adoptFacilityIdentity(profile.facility);
  if (online) await refreshStanding();
  reloadAndNotify("sign-in");
}

let restoring = false;

/**
 * Resume the sign-in saved by the last run.
 *
 * What makes the uploader the computer starts at login an uploader rather
 * than an icon: with nobody at the keyboard it signs back in as the person who
 * last signed in here, and automatic uploads carry on. A refusal (the sign-in
 * lapsed after a week offline, or the account was deactivated) is said once,
 * in the live window and as a notification, and the window opens to sign in.
 */
async function restoreSession(): Promise<void> {
  if (restoring || session.isOnline) return;
  restoring = true;
  try {
    const state = store.read();
    const outcome = await session.restore(state.apiUrl);
    if (outcome === "restored" && session.current) {
      connectivity = { ...connectivity, online: true, checkedAt: new Date().toISOString() };
      live("ok", `Signed in automatically as ${session.current.profile.fullName}.`);
      await afterSignIn(true);
      send("amrss:status", statusPayload(store.read()));
      refreshTray();
      refreshLive();
    } else if (outcome === "expired") {
      live("err", "The saved sign-in has expired. Sign in again to resume automatic uploads.");
      notify(
        "AMRSS Uploader needs you to sign in",
        "The saved sign-in has expired, so results are not being uploaded. Open the uploader and sign in.",
      );
      refreshTray();
      refreshLive();
    }
  } finally {
    restoring = false;
  }
}

ipcMain.handle(
  "auth:signIn",
  async (_event, input: { identifier: string; password: string }) => {
    const current = store.read();
    const outcome = await session.signIn(current.apiUrl, input.identifier, input.password, {
      offlineGraceDays: current.offlineGraceDays,
      supportContact: deployment.supportContact,
    });

    if (outcome.ok) {
      const probe = await probeConnectivity(current.apiUrl);
      connectivity = {
        online: probe.online,
        latencyMs: probe.latencyMs,
        checkedAt: new Date().toISOString(),
        detail: probe.detail,
      };
      // Signing in is when the platform's dictionaries and breakpoint table are
      // worth fetching: it is the one moment the software knows it has both a
      // network and an authenticated caller.
      await afterSignIn(outcome.session.mode === "online");
      live("ok", `Signed in as ${outcome.session.profile.fullName}.`);
    }

    return {
      ok: outcome.ok,
      message: outcome.message,
      code: outcome.ok ? "ok" : outcome.code,
      detail: outcome.ok ? undefined : outcome.detail,
      status: statusPayload(store.read()),
    };
  },
);

/**
 * Trade an enrollment code for this machine's facility and the current address.
 *
 * The one call in the application that runs before anybody has signed in, and
 * it returns no credential: the person still signs in with their own account
 * afterwards. See `core/discovery.ts`.
 */
ipcMain.handle("connection:redeem", async (_event, input: { code: string }) => {
  const state = store.read();
  const target = state.discoveryUrl || state.apiUrl;
  const result = await redeemEnrollmentCode(target, input.code);
  if (!result.ok) {
    return { ok: false as const, message: result.reason, reachable: result.reachable };
  }
  store.write(applyEnrollment(state, result.data));
  connectionNote = `Connected as ${result.data.facility.name}.`;
  mainWindow?.webContents.send("status:changed");
  return {
    ok: true as const,
    message: `Connected as ${result.data.facility.name}.`,
    facility: result.data.facility,
  };
});

/** Ask the programme again, for the button in the connection panel. */
ipcMain.handle("connection:refresh", async () => {
  const detail = await refreshConnection();
  const state = store.read();
  return { ok: Boolean(state.apiUrl), message: detail };
});

ipcMain.handle("auth:signOut", () => {
  session.signOut();
  live("warn", "Signed out. Automatic uploads stop until somebody signs in.");
  refreshTray();
  refreshLive();
  return statusPayload(store.read());
});

/* --- The live upload window ------------------------------------------- */

ipcMain.handle("live:state", () => ({ summary: liveSummary(), events: liveEvents.slice(0, LIVE_LIMIT) }));
ipcMain.handle("live:clear", () => {
  liveEvents = [];
  return true;
});
ipcMain.handle("live:close", () => {
  liveWindow?.close();
  return true;
});
ipcMain.handle("live:openUploader", () => {
  showWindow();
  return true;
});

// The account menu's "Live upload window": the same window the tray icon opens.
ipcMain.handle("live:open", () => {
  openLiveWindow();
  return true;
});

ipcMain.handle("auth:openWebConsole", async () => {
  const state = store.read();
  if (!state.webUrl.trim()) {
    return { ok: false, message: "No web console address is configured. Add it in Settings." };
  }
  if (!connectivity.online || !session.isOnline) {
    return {
      ok: false,
      message: "The web console needs a connection. You are working offline at the moment.",
    };
  }
  const url = await session.webConsoleUrl(state.apiUrl, state.webUrl);
  if (!url) {
    return {
      ok: false,
      message: "The server would not issue a sign-in link. Try signing in again.",
    };
  }
  await shell.openExternal(url);
  return { ok: true, message: "Opening the web console in your browser, signed in as you." };
});

ipcMain.handle("data:reload", () => {
  reloadAndNotify("manual");
  return statusPayload(store.read());
});

ipcMain.handle("analytics:overview", (_event, filters) =>
  workspace.analytics(store.read(), filters ?? {}),
);

ipcMain.handle("analytics:antibiogram", (_event, filters) =>
  workspace.antibiogram(store.read(), filters ?? {}),
);

ipcMain.handle("analytics:antibiotics", (_event, filters) =>
  workspace.antibiotics(store.read(), filters ?? {}),
);

ipcMain.handle(
  "analytics:trend",
  (_event, input: { filters: unknown; antibioticCode: string; bucket: "month" | "quarter" }) =>
    workspace.trend(
      store.read(),
      (input.filters ?? {}) as never,
      input.antibioticCode,
      input.bucket ?? "month",
    ),
);

ipcMain.handle("validation:report", () => workspace.validation);

ipcMain.handle(
  "validation:correct",
  (
    _event,
    input: { rowKey: string; field: CorrectableField; value: string | null; note?: string },
  ) => {
    const dataset = workspace.appliedDataset;
    const record = dataset?.records.find((candidate) => candidate.key === input.rowKey);
    if (!record) return { ok: false, message: "That row is no longer in the file." };

    const by = session.current?.profile.fullName ?? null;
    store.writeCorrections(
      correct(store.readCorrections(), record, input.field, input.value, {
        note: input.note ?? null,
        by,
      }),
    );
    reloadAndNotify("correction");
    return { ok: true, message: "Correction saved. The WHONET file is unchanged." };
  },
);

ipcMain.handle(
  "validation:clearCorrection",
  (_event, input: { rowKey: string; field: CorrectableField }) => {
    store.writeCorrections(clearCorrection(store.readCorrections(), input.rowKey, input.field));
    reloadAndNotify("correction");
    return { ok: true, message: "Correction removed." };
  },
);

/**
 * Correcting one susceptibility cell.
 *
 * A zone of 350 mm is a transposed digit, and before this the only remedy the
 * uploader offered was holding the whole isolate back — losing every other
 * agent on the row to fix one. The corrected text is re-read by the same
 * reader the file goes through, so it means exactly what it would have meant
 * typed in WHONET. A null value withdraws the result.
 */
ipcMain.handle(
  "validation:correctReading",
  (_event, input: { rowKey: string; column: string; value: string | null }) => {
    const dataset = workspace.appliedDataset;
    const record = dataset?.records.find((candidate) => candidate.key === input.rowKey);
    if (!record) return { ok: false, message: "That row is no longer in the file." };

    store.writeCorrections(
      correctReading(store.readCorrections(), record, input.column, input.value, {
        by: session.current?.profile.fullName ?? null,
      }),
    );
    reloadAndNotify("correction");
    return {
      ok: true,
      message:
        input.value === null
          ? "Result withdrawn. The WHONET file is unchanged."
          : "Result corrected. The WHONET file is unchanged.",
    };
  },
);

ipcMain.handle(
  "validation:clearReadingCorrection",
  (_event, input: { rowKey: string; column: string }) => {
    store.writeCorrections(
      clearReadingCorrection(store.readCorrections(), input.rowKey, input.column),
    );
    reloadAndNotify("correction");
    return { ok: true, message: "The file's own result is back." };
  },
);

ipcMain.handle("validation:exclude", (_event, input: { rowKey: string; reason: string }) => {
  const by = session.current?.profile.fullName ?? null;
  store.writeCorrections(excludeRow(store.readCorrections(), input.rowKey, input.reason, by));
  reloadAndNotify("correction");
  return { ok: true, message: "Row held out of the upload." };
});

ipcMain.handle("validation:restore", (_event, input: { rowKey: string }) => {
  store.writeCorrections(restoreRow(store.readCorrections(), input.rowKey));
  reloadAndNotify("correction");
  return { ok: true, message: "Row restored." };
});

ipcMain.handle("validation:mappings", () => store.readCorrections().mappings);

/* --- WHONET database ------------------------------------------------------
 *
 * The laboratory's files as WHONET holds them, and edits written into them.
 * See database.ts for the view and whonet-table.ts for the guards on writing.
 */

const tally = (value: number, singular: string): string =>
  `${value.toLocaleString("en")} ${value === 1 ? singular : `${singular}s`}`;

const WHONET_BACKUPS = join(app.getPath("userData"), "amrss", "whonet-backups");
const WHONET_EDIT_LOG = join(app.getPath("userData"), "amrss", "whonet-edits.log");

function databaseContext(): DatabaseContext | null {
  const state = store.read();
  if (!state.profile) return null;
  return {
    profile: state.profile,
    sources: workspace.snapshot().sources,
    dataset: workspace.appliedDataset,
    validation: workspace.validation,
    index: workspace.breakpointIndex,
    corrections: store.readCorrections(),
    states: rowStates(),
  };
}

/** Every edit, kept on this computer beside WHONET's own file: who changed which
 * cell of which record, from what to what. Never transmitted. */
function logWhonetEdit(entry: Record<string, unknown>): void {
  try {
    appendFileSync(
      WHONET_EDIT_LOG,
      `${JSON.stringify({ at: new Date().toISOString(), by: session.current?.profile.fullName ?? null, ...entry })}\n`,
    );
  } catch {
    // The file's own copy and the backup still record the change.
  }
}

function sourceByLabel(label: string): WhonetSource | null {
  return workspace.snapshot().sources.find((source) => source.label === label && !source.problem) ?? null;
}

function writeRefusal(error: unknown): { ok: false; message: string; conflict: boolean } {
  return {
    ok: false,
    message: error instanceof Error ? error.message : String(error),
    conflict: error instanceof WriteConflict,
  };
}

ipcMain.handle("database:files", () =>
  workspace.snapshot().sources.map((source) => ({
    label: source.label,
    path: source.path,
    problem: source.problem,
    records: source.recordCount + source.excludedCount,
  })),
);

ipcMain.handle("database:file", (_event, label: string) => {
  const context = databaseContext();
  if (!context) return { ok: false, message: "No WHONET file is set up yet." };
  try {
    return { ok: true, file: buildDatabaseFile(label, context) };
  } catch (error) {
    return { ok: false, message: (error as Error).message };
  }
});

/** Where a workspace row is: which file, which record. Checks links by this. */
ipcMain.handle("database:locate", (_event, key: string) => locateKey(workspace.snapshot().sources, key));

ipcMain.handle(
  "database:save",
  (_event, input: { label: string; edits: CellEdit[] }) => {
    const source = sourceByLabel(input.label);
    const profile = store.read().profile;
    if (!source || !profile) return { ok: false, message: "That WHONET file is not open.", conflict: false };
    try {
      ownWriteUntil = Date.now() + 5000;
      const result = writeCells(source.path, profile.table, input.edits, { backupDirectory: WHONET_BACKUPS });
      for (const edit of input.edits) logWhonetEdit({ file: source.label, action: "edit", ...edit });
      reloadAndNotify("database");
      return {
        ok: true,
        changed: result.changed,
        message:
          result.changed === 0
            ? "Nothing to save."
            : `Saved to ${source.label}. ${tally(result.changed, "change")} written to the WHONET file.`,
      };
    } catch (error) {
      reloadAndNotify("database");
      return writeRefusal(error);
    }
  },
);

ipcMain.handle(
  "database:delete",
  (_event, input: { label: string; rows: Array<{ id: number; expected: Record<string, string | null> }> }) => {
    const source = sourceByLabel(input.label);
    const profile = store.read().profile;
    if (!source || !profile) return { ok: false, message: "That WHONET file is not open.", conflict: false };
    try {
      ownWriteUntil = Date.now() + 5000;
      const result = deleteRows(source.path, profile.table, input.rows, { backupDirectory: WHONET_BACKUPS });
      for (const row of input.rows) logWhonetEdit({ file: source.label, action: "delete", id: row.id, before: row.expected });
      reloadAndNotify("database");
      return {
        ok: true,
        changed: result.changed,
        message: `${tally(result.changed, "record")} deleted from ${source.label}. A copy of the file was made first.`,
      };
    } catch (error) {
      reloadAndNotify("database");
      return writeRefusal(error);
    }
  },
);

/**
 * Corrections made in AMRSS before edits went into the file, written into it.
 *
 * They were applied on every read and uploaded, but WHONET never had them.
 * Each is written only where the cell still holds what it held when the
 * correction was made; any other is left as a correction and named.
 */
ipcMain.handle("database:applyCorrections", () => {
  const state = store.read();
  const profile = state.profile;
  if (!profile) return { ok: false, message: "No WHONET file is set up yet." };
  const sources = workspace.snapshot().sources;
  let book = store.readCorrections();
  const byFile = new Map<string, Array<{ key: string; edit: CellEdit; field: string | null }>>();
  for (const [key, row] of Object.entries(book.rows)) {
    const where = locateKey(sources, key);
    if (!where) continue;
    const list = byFile.get(where.label) ?? [];
    for (const [field, change] of Object.entries(row.fields)) {
      const column = change ? columnForField(profile, field as CorrectableField) : null;
      if (!change || !column) continue;
      list.push({ key, field, edit: { id: where.id, column, before: change.originalValue, after: change.value } });
    }
    for (const [column, change] of Object.entries(row.readings ?? {})) {
      list.push({ key, field: null, edit: { id: where.id, column, before: change.originalValue, after: change.value } });
    }
    byFile.set(where.label, list);
  }

  let written = 0;
  const refused: string[] = [];
  ownWriteUntil = Date.now() + 5000;
  for (const [label, list] of byFile) {
    const source = sourceByLabel(label);
    if (!source) {
      refused.push(`${label} is not open`);
      continue;
    }
    for (const item of list) {
      try {
        const edit = item.field === "specimenDate" && item.edit.after
          ? { ...item.edit, before: rawCell(source.path, profile.table, item.edit.id, item.edit.column) }
          : item.edit;
        writeCells(source.path, profile.table, [edit], { backupDirectory: WHONET_BACKUPS });
        logWhonetEdit({ file: label, action: "edit", from: "amrss-correction", ...edit });
        book = item.field
          ? clearCorrection(book, item.key, item.field as CorrectableField)
          : clearReadingCorrection(book, item.key, item.edit.column);
        written += 1;
      } catch (error) {
        refused.push(`${label} record ${item.edit.id}, ${item.edit.column}: ${(error as Error).message}`);
      }
    }
  }
  store.writeCorrections(book);
  reloadAndNotify("database");
  return {
    ok: refused.length === 0,
    written,
    refused,
    message:
      refused.length === 0
        ? `${tally(written, "correction")} written into the WHONET files.`
        : `${tally(written, "correction")} written. ${tally(refused.length, "correction")} could not be: ${refused.join("; ")}`,
  };
});

/** What a cell holds now, for a correction whose original was recorded in a
 * different spelling (a date read as a date rather than as the file's text). */
function rawCell(path: string, table: string, id: number, column: string): string | null {
  const read = readTable(path, table);
  const at = read.columns.findIndex((candidate) => candidate.name === column);
  return read.rows.find((row) => row.id === id)?.values[at] ?? null;
}

/**
 * Whether this computer writes the day before the month.
 *
 * WHONET shows dates in the computer's own short-date format, so the database
 * view does the same: 6/1/2025 is the sixth of January on a computer set to
 * day-first and the first of June on one that is not. The regional setting,
 * not the display language, decides it.
 */
function dayFirst(): boolean {
  try {
    const parts = new Intl.DateTimeFormat(app.getSystemLocale(), {
      day: "numeric",
      month: "numeric",
      year: "numeric",
    }).formatToParts(new Date(2026, 0, 6));
    return parts.findIndex((part) => part.type === "day") < parts.findIndex((part) => part.type === "month");
  } catch {
    return true;
  }
}

ipcMain.handle("database:dayFirst", () => dayFirst());

ipcMain.handle("database:download", async (_event, label: string) => {
  const context = databaseContext();
  if (!context) return { ok: false, message: "No WHONET file is set up yet." };
  let file;
  try {
    file = buildDatabaseFile(label, context);
  } catch (error) {
    return { ok: false, message: (error as Error).message };
  }
  const base = label.replace(/\.[^.]+$/, "");
  return saveWorkbook(`${base}-${stamp()}.xlsx`, () =>
    buildWorkbook([
      {
        // Written to the laboratory's own disk, like WHONET's own export: the
        // file's identifiers stay in it. Nothing here is transmitted.
        name: base,
        header: ["Row", ...file.columns.map((column) => column.label), "AMRSS"],
        rows: file.rows.map((row) => [row.n, ...row.values.map((value) => value ?? ""), row.note ?? ""]),
      },
    ]),
  );
});

ipcMain.handle("database:openBackups", async () => {
  mkdirSync(WHONET_BACKUPS, { recursive: true });
  await shell.openPath(WHONET_BACKUPS);
});

ipcMain.handle(
  "validation:mapCode",
  (_event, input: { entity: "organism" | "specimen" | "antibiotic"; from: string; to: string }) =>
    setCodeMapping(input.entity, input.from, input.to),
);

ipcMain.handle(
  "validation:unmapCode",
  (_event, input: { entity: "organism" | "specimen" | "antibiotic"; from: string }) =>
    clearCodeMapping(input.entity, input.from),
);

/* ------------------------------------------------------------------ *
 * Code mapping: one screen, three columns.
 *
 * Everything the Code mapping screen shows and changes goes through here:
 * which column fills each header, which platform code each of this file's
 * codes is counted as, what its sex and care-setting values mean, and — for
 * national authority — the platform's own dictionary and headers.
 * ------------------------------------------------------------------ */

let overviewCache: { key: string; value: MappingOverview | null } | null = null;

function mappingOverview(): MappingOverview | null {
  const state = store.read();
  const dataset = workspace.rawDataset;
  if (!state.profile || !dataset) return null;
  const book = store.readCorrections();
  // Row corrections are part of the key: correcting the only records that
  // carried a code takes that code off this screen.
  const key = [
    workspace.snapshot().fingerprint,
    activeAgeScheme().version,
    dictionaryState().version ?? "shipped",
    state.dataHeadersReadAt ?? "",
    JSON.stringify(state.profile),
    createHash("sha256").update(JSON.stringify(book)).digest("hex"),
  ].join("|");
  if (overviewCache?.key === key) return overviewCache.value;
  try {
    const value = buildMappingOverview({
      headers: activeDataHeaders(),
      mapping: mappingFromProfile(state.profile),
      columns: dataset.columns,
      agentColumns: dataset.agentColumns,
      records: recordsAsCorrected(dataset.records, book),
      book,
      contract: state.contract,
      scheme: activeAgeScheme(),
      dictionaryFromPlatform: dictionaryState().source === "platform",
      choices: {
        organism: ORGANISMS.map((entry) => ({ code: entry.code, name: entry.name })),
        specimen: SPECIMEN_TYPES.map((entry) => ({ code: entry.code, name: entry.name })),
        antibiotic: ANTIBIOTICS.map((entry) => ({ code: entry.code, name: entry.name })),
      },
    });
    overviewCache = { key, value };
    return value;
  } catch {
    overviewCache = { key, value: null };
    return null;
  }
}

type CodeEntity = "organism" | "specimen" | "antibiotic";

function withOrigin(book: CorrectionBook, key: string, origin: "auto" | "user" | null): CorrectionBook {
  const origins = { ...(book.origins ?? {}) };
  if (origin) origins[key] = origin;
  else delete origins[key];
  return { ...book, origins };
}

function codeToken(entity: CodeEntity, code: string): string {
  return entity === "antibiotic" ? code.trim().toUpperCase() : code.trim().toLowerCase();
}

function setCodeMapping(entity: CodeEntity, from: string, to: string): { ok: boolean; message: string } {
  if (!from.trim() || !to.trim()) return { ok: false, message: "Enter both codes." };
  const book = mapCode(store.readCorrections(), entity, from, to);
  store.writeCorrections(withOrigin(book, `${entity}:${codeToken(entity, from)}`, "user"));
  overviewCache = null;
  reloadAndNotify("mapping");
  return { ok: true, message: `"${from}" is now read as ${codeToken(entity, to)} everywhere in your data.` };
}

function clearCodeMapping(entity: CodeEntity, from: string): { ok: boolean; message: string } {
  const book = unmapCode(store.readCorrections(), entity, from);
  store.writeCorrections(withOrigin(book, `${entity}:${codeToken(entity, from)}`, null));
  overviewCache = null;
  reloadAndNotify("mapping");
  return { ok: true, message: "Mapping removed." };
}

ipcMain.handle("mapping:overview", () => {
  const state = store.read();
  return {
    overview: mappingOverview(),
    notices: state.mappingNotices.slice(0, 12),
    sync: statusPayload(state).platformSync,
    // What a sex or care-setting value may be read as: the platform's own
    // list when it has sent one, the shipped one until then.
    values: {
      sex: state.contract?.sexes.length
        ? state.contract.sexes
        : [
            { value: "male", label: "Male" },
            { value: "female", label: "Female" },
            { value: "unknown", label: "Unknown" },
          ],
      careSetting: state.contract?.careSettings.length
        ? state.contract.careSettings
        : [
            { value: "IPD", label: "Inpatient" },
            { value: "OPD", label: "Outpatient" },
            { value: "unknown", label: "Unknown" },
          ],
    },
    dictionaryChoices: state.dictionary?.choices ?? null,
    headerGroups: [
      { value: "patient", label: "Patient" },
      { value: "specimen", label: "Specimen" },
      { value: "organism", label: "Organism" },
      { value: "result", label: "Result" },
      { value: "context", label: "Context" },
    ],
  };
});

ipcMain.handle(
  "mapping:setCode",
  (_event, input: { kind: CodeEntity; from: string; to: string }) =>
    setCodeMapping(input.kind, input.from, input.to),
);

ipcMain.handle("mapping:clearCode", (_event, input: { kind: CodeEntity; from: string }) =>
  clearCodeMapping(input.kind, input.from),
);

/** Keep an automatic match, as a person's decision. */
ipcMain.handle("mapping:confirm", (_event, input: { key: string }) => {
  const book = store.readCorrections();
  store.writeCorrections(withOrigin(book, input.key, "user"));
  overviewCache = null;
  return { ok: true, message: "Confirmed." };
});

ipcMain.handle(
  "mapping:setValue",
  (_event, input: { field: "sex" | "careSetting"; from: string; to: string | null }) => {
    const book = store.readCorrections();
    const values = book.valueMaps ?? emptyValueMaps();
    const token = input.from.trim().toLowerCase();
    if (!token) return { ok: false, message: "There is no value to map." };
    const nextField: Record<string, string> = { ...values[input.field] };
    if (input.to) nextField[token] = input.to;
    else delete nextField[token];
    const next = withOrigin(
      { ...book, valueMaps: { ...values, [input.field]: nextField } as typeof values },
      `${input.field}:${token}`,
      input.to ? "user" : null,
    );
    store.writeCorrections(next);
    overviewCache = null;
    reloadAndNotify("mapping");
    return {
      ok: true,
      message: input.to ? `"${input.from}" is now read as ${input.to}.` : "Mapping removed.",
    };
  },
);

/** Point a header at a column, or at none. */
ipcMain.handle("mapping:setHeader", (_event, input: { key: string; column: string | null }) => {
  const state = store.read();
  if (!state.profile) return { ok: false, message: "Choose your WHONET file first." };
  const mapping = { ...mappingFromProfile(state.profile), [input.key]: input.column || null };
  const profile = profileFromMapping(mapping, {
    table: state.profile.table,
    resultLayout: state.profile.resultLayout,
    antibioticColumnPattern: state.profile.antibioticColumnPattern,
  });
  if (!profile) {
    return {
      ok: false,
      message:
        "A record cannot be read without the patient identifier, specimen date, specimen type and organism, so those cannot be left without a column.",
    };
  }
  const unset = new Set(state.unsetHeaders);
  if (input.column) unset.delete(input.key);
  else unset.add(input.key);
  store.write({ ...state, profile, unsetHeaders: [...unset], approval: null });
  store.writeCorrections(withOrigin(store.readCorrections(), `header:${input.key}`, input.column ? "user" : null));
  overviewCache = null;
  reloadAndNotify("mapping");
  const header = activeDataHeaders().find((entry) => entry.key === input.key);
  return {
    ok: true,
    message: input.column
      ? `${header?.label ?? input.key} is now read from ${input.column}.`
      : `${header?.label ?? input.key} is no longer read from your file.`,
  };
});

/** Look again: repair headers, match codes, and say what changed. */
ipcMain.handle("mapping:rescan", async () => {
  if (session.isOnline) await syncPlatformVocabulary();
  const before = store.read().mappingNotices.length;
  reloadAndNotify("rescan");
  const after = store.read().mappingNotices.length;
  const made = Math.max(0, after - before);
  const waiting = mappingOverview()?.needsDecision ?? 0;
  return {
    ok: true,
    message:
      (made > 0 ? `Matched ${made} item(s) automatically. ` : "Nothing new could be matched automatically. ") +
      (waiting > 0 ? `${waiting} still need a decision.` : "Nothing needs a decision."),
  };
});

/** Ask the platform now, rather than at the next timer. */
ipcMain.handle("mapping:sync", async () => {
  if (!session.isOnline) {
    return { ok: false, message: "Sign in while connected to read the platform's dictionary and headers." };
  }
  const changed = await syncPlatformVocabulary();
  if (changed) reloadAndNotify("platform");
  return {
    ok: true,
    message: changed
      ? "The platform's dictionary, age groups and headers were updated and are in force."
      : "Already up to date with the platform.",
  };
});

/**
 * Change the platform's dictionary from here. National authority only — the
 * platform checks, and a refusal comes back as its own sentence.
 */
ipcMain.handle(
  "dictionary:write",
  async (
    _event,
    input: {
      action: "create" | "update" | "retire";
      kind: CodeEntity;
      code: string | null;
      values?: Record<string, unknown>;
    },
  ) => {
    const kind = input.kind === "specimen" ? "specimen_type" : input.kind;
    const result = await platform.dictionaryWrite(input.action, kind, input.code, input.values ?? {});
    if (!result.ok) return { ok: false, message: result.error };
    store.write({ ...store.read(), dictionary: { ...result.data, readAt: new Date().toISOString() } });
    applyPlatformState();
    overviewCache = null;
    reloadAndNotify("platform");
    return {
      ok: true,
      message:
        input.action === "create"
          ? "Added to the AMRSS dictionary. Every uploader picks it up at its next sync."
          : input.action === "retire"
            ? "Retired. Records already counted keep it; new ones need another code."
            : "Saved to the AMRSS dictionary.",
    };
  },
);

/** Change the platform's data headers from here. National authority only. */
ipcMain.handle(
  "headers:write",
  async (
    _event,
    input: { action: "create" | "update" | "retire"; key: string | null; values?: Record<string, unknown> },
  ) => {
    const result = await platform.headerWrite(input.action, input.key, input.values ?? {});
    if (!result.ok) return { ok: false, message: result.error };
    if (result.data.length > 0) {
      store.write({ ...store.read(), dataHeaders: result.data, dataHeadersReadAt: new Date().toISOString() });
    }
    overviewCache = null;
    reloadAndNotify("platform");
    return {
      ok: true,
      message:
        input.action === "create"
          ? "Header added to the platform. Map a column to it here, and every laboratory can do the same."
          : input.action === "retire"
            ? "Header retired on the platform."
            : "Header saved on the platform.",
    };
  },
);

/**
 * The whole code book, out and back.
 *
 * The workbook opens with the laboratory's outstanding gaps already listed, so
 * the job is filling in a column rather than transcribing codes off a screen.
 */
ipcMain.handle("mapping:export", async () => {
  const mappings = store.readCorrections().mappings;
  const dataset = workspace.appliedDataset;
  const gaps = dataset ? unmappedCodes(dataset.records, mappings) : {};
  return saveWorkbook(`amrss-code-mapping-${stamp()}.xlsx`, () =>
    codebookWorkbook(mappings, gaps),
  );
});

ipcMain.handle("mapping:import", async () => {
  const chosen = await dialog.showOpenDialog({
    title: "Select your completed code mapping workbook",
    properties: ["openFile"],
    filters: [{ name: "Excel workbook", extensions: ["xlsx"] }],
  });
  if (chosen.canceled || !chosen.filePaths[0]) return { ok: false, message: "Import cancelled." };

  let result;
  try {
    result = readCodebookWorkbook(readFileSync(chosen.filePaths[0]), store.readCorrections().mappings);
  } catch (error) {
    return {
      ok: false,
      message: `That file could not be read as a workbook: ${(error as Error).message}`,
    };
  }

  const book = store.readCorrections();
  const origins = { ...(book.origins ?? {}) };
  for (const [entity, entries] of Object.entries(result.mappings)) {
    for (const from of Object.keys(entries)) origins[`${entity}:${from}`] = "user";
  }
  store.writeCorrections({ ...book, mappings: result.mappings, origins });
  overviewCache = null;
  reloadAndNotify("mapping");

  // Rows naming a code AMRSS does not hold are reported, never applied — a
  // mapping onto a code that does not exist would fail silently on every row
  // that used it. The rest of the workbook still goes in.
  return {
    ok: result.problems.length === 0,
    message:
      result.problems.length === 0
        ? describeImport(result)
        : `${describeImport(result)} ${result.problems.length} row(s) were not applied.`,
    problems: result.problems.slice(0, 20),
  };
});

/**
 * A person signing off on the data as it stands.
 *
 * Recorded against a fingerprint of the data, so it lapses the instant WHONET
 * writes another result. An automatic upload will not send without a current
 * sign-off unless the facility has turned that requirement off.
 */
/**
 * Record the sign-off against the data as it stands.
 *
 * One implementation, because there are two places it can be given — the
 * Validation screen and the prompt — and an approval recorded two ways is an
 * approval that means two different things.
 */
function approveCurrentData(): { ok: boolean; message: string } {
  const state = store.read();
  const snapshot = workspace.snapshot();
  const report = workspace.validation;

  if (state.schedule.requireValidation && (report?.blocking ?? 0) > 0) {
    return {
      ok: false,
      message: `${report?.blocking} record problem(s) must be fixed before the data can be approved.`,
    };
  }

  store.write({
    ...state,
    approval: {
      fingerprint: snapshot.fingerprint,
      approvedAt: new Date().toISOString(),
      approvedBy: session.current?.profile.fullName ?? null,
      recordCount: snapshot.recordCount,
      blockingAtApproval: report?.blocking ?? 0,
    },
  });
  send("amrss:status", statusPayload(store.read()));
  return { ok: true, message: "Data approved for upload." };
}

ipcMain.handle("validation:approve", () => approveCurrentData());

ipcMain.handle("breakpoints:status", () => workspace.snapshot().breakpoints);

/** Whether this installation was built with a breakpoint table, so Settings can
 * offer it rather than advertising a button that does nothing. */
ipcMain.handle("breakpoints:supplied", () => {
  const path = suppliedBreakpointPath(RESOURCE_DIRECTORIES);
  return { available: path !== null, label: SUPPLIED_BREAKPOINTS_LABEL };
});

/**
 * Load the table the installer was built with.
 *
 * Shared by the button and by the start-up load below, so a table that arrives
 * by itself has been through the same parser and the same method filter as one
 * a person asked for.
 */
async function loadSuppliedTable(): Promise<{
  ok: boolean;
  message: string;
  problems?: string[];
  criteria?: number;
}> {
  const path = suppliedBreakpointPath(RESOURCE_DIRECTORIES);
  if (!path) {
    return { ok: false, message: "This installation was not built with a breakpoint table." };
  }

  const parsed = parseBreakpointCsv(await readFile(path, "utf8"));
  if (parsed.problems.length > 0) {
    return {
      ok: false,
      message: `The supplied table could not be read. ${parsed.problems.slice(0, 3).join("; ")}`,
      problems: parsed.problems.slice(0, 20),
    };
  }

  const preference = store.read().testingMethod;
  const criteria = parsed.criteria.filter((criterion) => matchesPreference(criterion, preference));
  store.writeBreakpoints({
    version: "CLSI-M100-Ed36",
    label: SUPPLIED_BREAKPOINTS_LABEL,
    effectiveFrom: new Date().toISOString().slice(0, 10),
    source: "local-import",
    syncedAt: new Date().toISOString(),
    criteria,
  });
  reloadAndNotify("breakpoints");
  return {
    ok: true,
    criteria: criteria.length,
    message:
      `Loaded ${criteria.length} criteria from ${SUPPLIED_BREAKPOINTS_LABEL}. ` +
      "Check it against your own copy of the edition before you rely on it.",
  };
}

ipcMain.handle("breakpoints:loadSupplied", () => loadSuppliedTable());

/**
 * Put a table in place at start-up when there is none.
 *
 * This used to be a button and nothing else, on the reasoning that a table
 * nobody chose is a table nobody checked. In practice the opposite happened: a
 * laboratory pressed the button, worked all day, and found the table gone the
 * next morning — because signing in replaced it with the platform's answer and
 * the platform had never had one published. The cost of the caution was not
 * deliberation, it was a bench reading PI on every result until somebody
 * remembered the button again.
 *
 * So the edition that ships is loaded when the cupboard is bare, and the
 * screen still says which edition it is and to check it against the
 * laboratory's own licensed copy. It never replaces a table that is already
 * there — imported, edited or synced — so nobody's checked table is touched.
 */
async function loadSuppliedIfEmpty(): Promise<void> {
  if (store.readBreakpoints().criteria.length > 0) return;
  const result = await loadSuppliedTable();
  console.log(
    result.ok
      ? `Breakpoints: ${result.message}`
      : `Breakpoints: none loaded at start-up. ${result.message}`,
  );
}

/**
 * The blueprints this installation carries, newest first.
 *
 * Distinct from the supplied table: the blueprint holds no thresholds at all,
 * so it ships regardless of what a deployment's CLSI licence permits, and
 * loading it turns "no breakpoint table" from a dead end into a form to fill
 * in.
 */
ipcMain.handle("breakpoints:blueprints", () =>
  blueprintFiles(RESOURCE_DIRECTORIES).map((file) => ({
    edition: file.edition,
    label: `CLSI M100, ${file.edition} edition — structure only, no thresholds`,
  })),
);

/**
 * Load a blueprint as the working table.
 *
 * Every row arrives as a placeholder: the combination is real, the numbers are
 * not there yet. That is safe to hold and impossible to be misled by — the
 * interpretation engine selects on thresholds, so a row with none never
 * matches and the measurement stays `PI`, which is exactly what it is.
 *
 * Refuses to overwrite a table that already has thresholds in it. Loading a
 * blueprint over a filled table would discard somebody's typing with no way
 * back, and the two are one click apart on the same screen.
 */
ipcMain.handle("breakpoints:loadBlueprint", async (_event, input: { edition?: string } = {}) => {
  const available = blueprintFiles(RESOURCE_DIRECTORIES);
  const chosen = input.edition
    ? available.find((file) => file.edition === input.edition)
    : available[0];
  if (!chosen) {
    return {
      ok: false,
      message: "This installation was not built with a breakpoint blueprint.",
    };
  }

  const existing = store.readBreakpoints();
  const filled = completeness(existing.criteria).filled;
  if (filled > 0) {
    return {
      ok: false,
      message:
        `The table already holds ${filled} threshold${filled === 1 ? "" : "s"}. Loading a ` +
        "blueprint would replace them. Export what you have first, or start a new edition, " +
        "which keeps this one intact.",
    };
  }

  const parsed = parseBreakpointCsv(await readFile(chosen.path, "utf8"));
  if (parsed.problems.length > 0) {
    return {
      ok: false,
      message: `The blueprint could not be read. ${parsed.problems.slice(0, 3).join("; ")}`,
      problems: parsed.problems.slice(0, 20),
    };
  }

  const preference = store.read().testingMethod;
  const criteria = parsed.criteria.filter((criterion) => matchesPreference(criterion, preference));
  store.writeBreakpoints({
    version: `M100-blueprint-${chosen.edition}`,
    label: `CLSI M100, ${chosen.edition} edition`,
    effectiveFrom: `${chosen.edition}-01-01`,
    source: "blueprint",
    syncedAt: new Date().toISOString(),
    criteria,
  });
  reloadAndNotify("breakpoints");
  return {
    ok: true,
    message:
      `Loaded the ${chosen.edition} layout: ${criteria.length} rows across ` +
      `${new Set(criteria.map((criterion) => criterion.organism_group)).size} organism groups, ` +
      "with every threshold blank. Export it, fill it in from your licensed M100, and import " +
      "it back — or type the values straight into the table.",
  };
});

/**
 * Begin the next edition from this one's structure.
 *
 * A new edition is a new table, not an edit to the old one. Every result
 * already interpreted cites the version it was interpreted under, so changing
 * a threshold inside a published edition would silently rewrite what past
 * antibiograms mean. Starting fresh keeps the old table exportable and the old
 * results explicable.
 *
 * What carries over is the *shape* — organism groups, agents, disk potencies,
 * site and route qualifiers — because that is what does not change much between
 * editions and what would take a day to retype. What does not carry over is a
 * single number.
 */
ipcMain.handle("breakpoints:newEdition", async (_event, input: { edition: string }) => {
  const edition = (input.edition ?? "").trim();
  if (!/^\d{4}$/.test(edition)) {
    return { ok: false, message: "An edition is a four-digit year, e.g. 2027." };
  }

  const existing = store.readBreakpoints();
  if (existing.criteria.length === 0) {
    return {
      ok: false,
      message: "There is no table to take a structure from. Load a blueprint first.",
    };
  }

  const criteria = existing.criteria.map((criterion) => ({
    organism_group: criterion.organism_group,
    agent_code: criterion.agent_code,
    method: criterion.method,
    standard: criterion.standard ?? "CLSI M100",
    table_reference: criterion.table_reference ?? null,
    tier: criterion.tier ?? null,
    site: criterion.site ?? null,
    route: criterion.route ?? null,
    disk_content: criterion.disk_content ?? null,
    dosage_note: null,
    comment: `Carried forward from ${describeSet(existing)} — enter the ${edition} thresholds.`,
  }));

  store.writeBreakpoints({
    version: `M100-blueprint-${edition}`,
    label: `CLSI M100, ${edition} edition`,
    effectiveFrom: `${edition}-01-01`,
    source: "blueprint",
    syncedAt: new Date().toISOString(),
    criteria,
  });
  reloadAndNotify("breakpoints");
  return {
    ok: true,
    message:
      `Started the ${edition} edition from ${criteria.length} rows of structure. Every ` +
      "threshold is blank; the previous edition is no longer loaded, so export it first if " +
      "you have not already.",
  };
});

ipcMain.handle("breakpoints:sync", async () => {
  const state = store.read();
  if (!session.isOnline) {
    return { ok: false, message: "Sign in online to fetch the breakpoint table." };
  }
  const result = await syncBreakpoints(state.apiUrl, {
    facilityKeepsItsOwn: session.current?.profile.breakpoints.source === "facility",
  });
  reloadAndNotify("breakpoints");
  return result;
});

/**
 * Loading a breakpoint table from a file.
 *
 * Two shapes are accepted and they are not equivalent. The **template CSV** is
 * the interchange format: it is what Export writes, what the platform imports,
 * and it round-trips exactly. A **CLSI M100 workbook** is the laboratory's own
 * licensed copy of the standard, converted on the way in — useful because it is
 * the file a laboratory actually possesses, and imperfect because a spreadsheet
 * lifted out of a printed document loses the occasional cell. Rows that cannot
 * be read are reported and left out, never guessed at, and the drop list comes
 * back with the result so the laboratory can complete them in the table editor.
 */
ipcMain.handle("breakpoints:import", async () => {
  const chosen = await dialog.showOpenDialog({
    title: "Select your breakpoint table",
    properties: ["openFile"],
    filters: [
      { name: "Breakpoint table", extensions: ["csv", "xlsx"] },
      { name: "Template CSV", extensions: ["csv"] },
      { name: "CLSI M100 workbook", extensions: ["xlsx"] },
    ],
  });
  if (chosen.canceled || !chosen.filePaths[0]) return { ok: false, message: "Import cancelled." };

  const path = chosen.filePaths[0];
  const preference = store.read().testingMethod;
  let criteria: BreakpointCriterion[];
  let label: string;
  let notes: string[] = [];

  if (path.toLowerCase().endsWith(".xlsx")) {
    // Two quite different workbooks arrive through this dialogue, and telling
    // them apart matters. One is *ours* — a blueprint or a table exported from
    // here, filled in in Excel, coming back. The other is the laboratory's own
    // licensed CLSI M100, which has to be converted and loses rows on the way.
    // The header row says which: a sheet carrying the template's columns is
    // ours and is read exactly, not converted approximately.
    const sheet = readTemplateSheet(path);
    if (sheet) {
      if (sheet.problems.length > 0) {
        return {
          ok: false,
          message: `The workbook was not imported. ${sheet.problems.slice(0, 5).join("; ")}`,
          problems: sheet.problems.slice(0, 20),
        };
      }
      criteria = sheet.criteria.filter((criterion) => matchesPreference(criterion, preference));
      const stated = completeness(criteria);
      store.writeBreakpoints({
        version: `local-import-${new Date().toISOString().slice(0, 10)}`,
        label: `Imported from ${basename(path)}`,
        effectiveFrom: new Date().toISOString().slice(0, 10),
        source: stated.filled === 0 ? "blueprint" : "local-import",
        syncedAt: new Date().toISOString(),
        criteria,
      });
      reloadAndNotify("breakpoints");
      return {
        ok: true,
        message:
          `Loaded ${criteria.length} rows, ${stated.filled} of them with thresholds` +
          (stated.placeholders > 0
            ? `. ${stated.placeholders} are still blank — those combinations read as pending until they are filled in.`
            : "."),
      };
    }

    let conversion;
    try {
      conversion = convertM100Workbook(readFileSync(path), {
        standard: "CLSI M100",
        only: preference === "both" ? undefined : preference,
      });
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
    criteria = conversion.criteria;
    label = `CLSI M100 workbook — ${conversion.organismGroups.length} organism groups, ${conversion.agentCodes.length} agents`;
    notes = conversion.dropped.map((row) => `Row ${row.row}: ${row.label} — ${row.reason}`);
    if (criteria.length === 0) {
      return {
        ok: false,
        message:
          "No breakpoints could be read from that workbook. Check that it holds the M100 tables "
          + "with Organism and Antimicrobial Agent columns.",
        problems: notes.slice(0, 20),
      };
    }
  } else {
    const parsed = parseBreakpointCsv(await readFile(path, "utf8"));
    if (parsed.problems.length > 0) {
      return {
        ok: false,
        message: `The table was not imported. ${parsed.problems.slice(0, 5).join("; ")}`,
        problems: parsed.problems.slice(0, 20),
      };
    }
    criteria = parsed.criteria.filter((criterion) => matchesPreference(criterion, preference));
    label = `Imported from ${basename(path)}`;
  }

  const stated = completeness(criteria);
  const set: BreakpointSet = {
    version: `local-import-${new Date().toISOString().slice(0, 10)}`,
    label,
    effectiveFrom: new Date().toISOString().slice(0, 10),
    // A file with rows but no thresholds is a blueprint however it was
    // produced, and saying so is what lets the rest of the application explain
    // why nothing is being interpreted yet.
    source: stated.filled === 0 && criteria.length > 0 ? "blueprint" : "local-import",
    syncedAt: new Date().toISOString(),
    criteria,
  };
  store.writeBreakpoints(set);
  reloadAndNotify("breakpoints");

  const filled =
    stated.placeholders > 0
      ? ` ${stated.filled} state thresholds; ${stated.placeholders} are blank and read as pending until filled in.`
      : "";
  return {
    ok: true,
    message:
      notes.length === 0
        ? `Loaded ${criteria.length} breakpoint rows.${filled}`
        : `Loaded ${criteria.length} breakpoint rows.${filled} ${notes.length} row(s) could not be read `
          + "and are listed below — add them in the table if your laboratory reports those agents.",
    problems: notes.slice(0, 40),
  };
});

/** Read an .xlsx as the template, or say it is not one.
 *
 * Every sheet is tried, because a laboratory that has been working in the file
 * may well have put its notes on the first one. A workbook that is not ours at
 * all returns null and goes to the M100 converter instead. */
function readTemplateSheet(
  path: string,
): { criteria: BreakpointCriterion[]; problems: string[] } | null {
  let workbook;
  try {
    workbook = readWorkbook(readFileSync(path));
  } catch {
    return null;
  }
  for (const name of workbook.sheetNames) {
    const parsed = readBreakpointSheet(workbook.sheet(name));
    if (parsed) return parsed;
  }
  return null;
}

/** The loaded table as the template CSV — the file Import accepts. Exporting,
 * correcting a threshold in Excel and importing again is a supported loop. */
ipcMain.handle("breakpoints:export", async (_event, input: { format?: "csv" | "xlsx" } = {}) => {
  const set = store.readBreakpoints();
  if (set.criteria.length === 0) {
    return { ok: false, message: "There is no breakpoint table loaded to export." };
  }

  const stated = completeness(set.criteria);

  if (input.format === "xlsx") {
    return saveWorkbook(`amrss-breakpoints-${stamp()}.xlsx`, () =>
      buildWorkbook([
        {
          name: "Breakpoints",
          header: [...BREAKPOINT_COLUMNS],
          rows: breakpointSheetRows(set.criteria),
          // Wide enough to type in without fighting the column. The four
          // threshold columns a person actually fills in come first among the
          // numeric ones, and the comment is last and widest because it is
          // read rather than edited.
          columnWidths: [34, 12, 9, 14, 12, 10, 13, 10, 7, ...Array(12).fill(11), 18, 70],
        },
        {
          name: "How to use this",
          header: ["", ""],
          rows: [
            ["Table", describeSet(set)],
            ["Rows", set.criteria.length],
            ["With thresholds", stated.filled],
            ["Still blank", stated.placeholders],
            ["Exported", new Date().toISOString()],
            ["", ""],
            [
              "Filling it in",
              "Type the thresholds from your own licensed CLSI M100 into the "
                + "mic_* and disk_* columns on the Breakpoints sheet. Leave a cell "
                + "empty where the standard states nothing — empty means "
                + "'not stated', not zero.",
            ],
            [
              "Zone diameters",
              "disk_susceptible_min is the S bound (≥) and disk_resistant_max is "
                + "the R bound (≤). Larger zone means more susceptible, so S must "
                + "be the larger number.",
            ],
            [
              "MICs",
              "mic_susceptible_max is the S bound (≤) and mic_resistant_min is "
                + "the R bound (≥). These run the opposite way to zones: S is the "
                + "smaller number.",
            ],
            [
              "Putting it back",
              "Save the workbook and use Import a table. This file imports "
                + "unchanged — same columns, same order — and so does the CSV "
                + "export. Every row is validated on the way in, and a row that "
                + "contradicts itself is refused with the reason.",
            ],
            [
              "Rows you do not need",
              "Delete them. A row your laboratory does not report is a row "
                + "nothing will ever match, and leaving it blank costs nothing "
                + "either.",
            ],
            [
              "Rows that are missing",
              "Add them. Organism group, agent code, method and — for a disk "
                + "row — the disk content are what identify a row; the rest is "
                + "the thresholds.",
            ],
          ],
          columnWidths: [22, 96],
        },
      ]),
    );
  }

  const chosen = await dialog.showSaveDialog({
    title: "Save breakpoint table",
    defaultPath: `amrss-breakpoints-${stamp()}.csv`,
    filters: [{ name: "Breakpoint template CSV", extensions: ["csv"] }],
  });
  if (chosen.canceled || !chosen.filePath) return { ok: false, message: "Download cancelled." };
  try {
    writeFileSync(chosen.filePath, breakpointCsv(set.criteria), "utf8");
    return {
      ok: true,
      message:
        `Saved ${set.criteria.length} rows to ${chosen.filePath}` +
        (stated.placeholders > 0
          ? `, ${stated.placeholders} of them blank and waiting for thresholds. `
          : ". ") +
        "This file imports back unchanged.",
    };
  } catch (error) {
    return { ok: false, message: `Could not save the file: ${(error as Error).message}` };
  }
});

/**
 * The table on screen.
 *
 * Filtered and paged in the main process rather than the renderer: a full M100
 * conversion is several hundred criteria, and sending all of them across the
 * bridge on every keystroke is the difference between a table that responds and
 * one that stutters.
 */
ipcMain.handle(
  "breakpoints:table",
  (_event, input: { search?: string; method?: string; offset?: number; limit?: number } = {}) => {
    const set = store.readBreakpoints();
    const search = (input.search ?? "").trim().toLowerCase();
    const method = (input.method ?? "").trim().toUpperCase();

    const rows = set.criteria
      .filter((criterion) => !method || (criterion.method ?? "").toUpperCase() === method)
      .map(criterionRow)
      .filter((row) =>
        !search
          ? true
          : `${row.organismGroup} ${row.agentCode} ${row.agentName} ${row.scope}`
              .toLowerCase()
              .includes(search),
      )
      .sort(
        (a, b) =>
          a.organismGroup.localeCompare(b.organismGroup) || a.agentName.localeCompare(b.agentName),
      );

    const offset = Math.max(0, input.offset ?? 0);
    const limit = Math.min(500, Math.max(1, input.limit ?? 100));
    return {
      description: describeSet(set),
      total: set.criteria.length,
      matched: rows.length,
      offset,
      rows: rows.slice(offset, offset + limit),
    };
  },
);

/** One criterion the laboratory has typed or corrected. Checked exactly as a
 * file import is: a threshold typed into a form and one read from a CSV are the
 * same claim about a patient's result. */
ipcMain.handle(
  "breakpoints:save",
  (_event, input: { criterion: BreakpointCriterion; replacing?: string }) => {
    const set = store.readBreakpoints();
    const result = upsertCriterion(set.criteria, input.criterion, input.replacing);
    if (result.problems.length > 0) {
      return { ok: false, message: result.problems[0]!, problems: result.problems };
    }
    store.writeBreakpoints({
      ...set,
      // A table a person has edited is theirs, whatever it started as. Saying it
      // is still the platform's would misattribute a local decision.
      source: "local-import",
      label: set.source === "platform" ? `${set.label ?? "Platform table"} (edited here)` : set.label,
      criteria: result.criteria,
    });
    reloadAndNotify("breakpoints");
    return { ok: true, message: "Breakpoint saved." };
  },
);

/**
 * The table arranged the way CLSI prints it.
 *
 * Built here rather than in the renderer: the whole table is several hundred
 * criteria and the grouping is the same work every time, so doing it once per
 * request in the process that already holds the data beats sending all of it
 * across the bridge for the renderer to sort.
 */
ipcMain.handle(
  "breakpoints:catalogue",
  (_event, input: { method?: "DISK" | "MIC"; search?: string; organismGroup?: string } = {}) => {
    const set = store.readBreakpoints();
    // Which half opens first follows what the laboratory said it tests with, so
    // a disk laboratory is not shown a page of concentrations it never reads.
    const preference = store.read().testingMethod;
    const method = input.method ?? (preference === "mic" ? "MIC" : "DISK");
    const standing = session.current?.profile.breakpoints;
    return {
      ...catalogue(set, { method, search: input.search, organismGroup: input.organismGroup }),
      organismGroups: organismGroupsIn(set),
      testingMethod: preference,
      source: set.source,
      // Whether this account may change the table here, decided by the
      // platform at sign-in and not by this process. Breakpoints are national;
      // a facility edits its own only where the national authority has granted
      // it an exception, and that grant is recorded against the facility
      // rather than against the role.
      //
      // An installation that has never been online has no standing yet. It is
      // treated as editable, because a laboratory setting itself up offline
      // with a blueprint and a printed page has to be able to type into it —
      // and what it types is checked again when it reaches the platform.
      editable: standing?.mayEditLocally ?? true,
      editRefusal: standing?.mayEditLocally === false ? standing.refusal : "",
    };
  },
);

/** One threshold, corrected in place. Re-validated on every change, so a
 * correction that makes the row self-contradictory is refused as it is made. */
ipcMain.handle(
  "breakpoints:setCell",
  (
    _event,
    input: { key: string; method: "DISK" | "MIC"; field: CellField; value: string },
  ) => {
    const set = store.readBreakpoints();
    const result = setCell(set.criteria, input.key, input.method, input.field, input.value);
    if (result.problems.length > 0) {
      return { ok: false, message: result.problems[0]!, problems: result.problems };
    }
    store.writeBreakpoints({
      ...set,
      source: "local-import",
      label: set.source === "platform" ? `${set.label ?? "Platform table"} (edited here)` : set.label,
      criteria: result.criteria,
    });
    reloadAndNotify("breakpoints");
    return { ok: true, message: "Saved." };
  },
);

ipcMain.handle("breakpoints:remove", (_event, input: { key: string }) => {
  const set = store.readBreakpoints();
  const criteria = removeCriterion(set.criteria, input.key);
  if (criteria.length === set.criteria.length) {
    return { ok: false, message: "That breakpoint is no longer in the table." };
  }
  store.writeBreakpoints({ ...set, source: "local-import", criteria });
  reloadAndNotify("breakpoints");
  return { ok: true, message: "Breakpoint removed." };
});

/**
 * Take the programme's table, where the programme has one.
 *
 * The national table wins: one set of thresholds across the programme is the
 * point of publishing one, and a laboratory interpreting under its own numbers
 * reports figures that do not mean what the region's mean. Two cases are not
 * overwritten, and both were learned the hard way.
 *
 * **An empty answer.** The platform returning no table used to be written over
 * the local one, so a laboratory that had loaded its CLSI table lost it at the
 * next sign-in and every measurement went back to reading PI. An empty answer
 * now changes nothing: it means nothing has been published, not that the
 * programme has decided on no thresholds.
 *
 * **A facility holding an override.** The superadmin can grant a laboratory
 * leave to keep its own table — the whole mechanism exists for the laboratory
 * whose licensed edition differs from the programme's — and syncing over it
 * would quietly revoke a grant somebody signed off on.
 */
async function syncBreakpoints(
  apiUrl: string,
  options: { facilityKeepsItsOwn?: boolean } = {},
): Promise<{ ok: boolean; message: string }> {
  const token = session.token;
  if (!token) return { ok: false, message: "Sign in first." };

  if (options.facilityKeepsItsOwn) {
    return {
      ok: true,
      message:
        "This laboratory holds a breakpoint override, so its own table is kept and the "
        + "national one is not applied.",
    };
  }

  try {

    const response = await fetch(`${normaliseApiUrl(apiUrl)}/api/v1/breakpoints/active`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      return { ok: false, message: `The server answered ${response.status}.` };
    }
    const body = (await response.json()) as {
      version: string | null;
      label: string | null;
      effective_from: string | null;
      criteria: unknown[];
    };
    const criteria = (body.criteria ?? []) as BreakpointSet["criteria"];
    const held = store.readBreakpoints();
    const decision = decideBreakpointSync({
      published: criteria.length,
      held: held.criteria.length,
      facilityKeepsItsOwn: false,
    });

    if (decision.kind === "keep") {
      return {
        ok: true,
        message:
          held.criteria.length > 0
            ? "The platform has published no breakpoint table, so this computer keeps the "
              + `${held.criteria.length} criteria it already holds `
              + `(${held.label ?? held.version ?? "loaded locally"}).`
            : "The platform has no breakpoint table loaded yet, so measurements stay pending.",
      };
    }

    store.writeBreakpoints({
      version: body.version,
      label: body.label,
      effectiveFrom: body.effective_from,
      source: "platform",
      syncedAt: new Date().toISOString(),
      criteria,
    });
    return {
      ok: true,
      message: `Synced ${criteria.length} breakpoint criteria (${body.label ?? body.version}).`,
    };
  } catch (error) {
    return { ok: false, message: `Could not fetch breakpoints: ${(error as Error).message}` };
  }
}

/* ------------------------------------------------------------------ *
 * The batch.
 * ------------------------------------------------------------------ */

/**
 * Prepare a batch for review.
 *
 * Nothing leaves the machine here. The returned summary is what the facility
 * user confirms, and it contains counts only — never a patient identifier, and
 * never the linkage keys themselves (SDD 8.2 item 9).
 */
/**
 * The date before which this facility does not contribute, where it set one.
 *
 * An unparseable stored date is treated as no floor rather than as the epoch or
 * as today: a corrupt setting must not silently stop a laboratory contributing,
 * and must not silently widen what it contributes either — "everything in the
 * files" is what the facility gets by default anyway, and the Settings screen
 * shows what is in force.
 */
function historyFloor(state: UploaderState): Date | undefined {
  if (state.history.mode !== "from" || !state.history.from) return undefined;
  const date = new Date(`${state.history.from}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * Build the batch, without stopping the window.
 *
 * The expensive part is not reading the file or assembling the records — it is
 * the memory-hard key derivation, one per distinct patient, and it used to run
 * synchronously on this thread for *every patient in the laboratory's whole
 * history* on every single prepare. That is not an exaggeration of the design:
 * the hash that marks a record as already sent is built from the patient's
 * key, so a record cannot be recognised as sent until its key exists. A
 * laboratory with a few thousand patients was paying minutes of blocked main
 * process each time, scheduled runs included, and the bill grew with every
 * month of use.
 *
 * Two changes, and both are needed. The keys are now derived off this thread,
 * four at a time, so the pointer keeps moving whatever the batch costs. And
 * they are kept between runs, so each patient is paid for once rather than
 * once per prepare — after the first run, a batch of new results costs the
 * derivations for its new patients and nothing else.
 */
async function prepareBatch(
  state: UploaderState,
  onProgress?: (done: number, total: number) => void,
): Promise<{ ok: true; summary: unknown; checksum: string } | { ok: false; message: string }> {
  if (!state.profile || state.whonetDatabasePaths.length === 0 || !state.facilityCode) {
    return { ok: false, message: "Complete setup before preparing an upload." };
  }
  const dataset = workspace.appliedDataset;
  const report = workspace.validation;
  if (!dataset || !report) {
    return { ok: false, message: "No WHONET data has been read yet." };
  }

  const salt = store.loadOrCreateSalt();
  try {
    store.verifySalt(state, salt);
  } catch (error) {
    return { ok: false, message: (error as Error).message };
  }

  try {
    // Only records that cleared validation. A blocked row stays at the
    // laboratory until it is fixed, and uploads on a later run.
    const sources = toSourceIsolates(distinctUploadable(dataset, report), state.profile);
    const floor = historyFloor(state);

    const keyring = store.openKeyring(salt);
    // Entries dated before the history floor can never be offered again, so
    // they go now rather than being carried for the life of the installation.
    if (floor) store.pruneSentRecords(toIsoDate(floor));
    const alreadySent = store.readSentContent();

    const identifiers = batchIdentifiers(sources, floor);
    const linkageKeys = await deriveLinkageKeys(identifiers, salt, {
      known: keyring.known(identifiers),
      onProgress,
    });
    keyring.remember(linkageKeys);
    keyring.save();

    const batch = buildBatch(state.facilityCode, sources, {
      salt,
      facilityCode: state.facilityCode,
      fungalOrganismCodes: fungalCodes(),
      transmittedCustomFields: transmittedCustomKeys(),
      whonetConfigVersion: state.whonetConfigVersion ?? undefined,
      astBreakpointStandard: state.astBreakpointStandard ?? undefined,
      alreadySent: new Set(alreadySent.keys()),
      sentContent: alreadySent,
      earliestSpecimenDate: floor,
      linkageKeys,
      previousAgeSchemes: previousAgeSchemes(state),
      contract: state.contract,
    });
    pending = batch;
    return { ok: true, summary: batch.summary, checksum: batch.checksum };
  } catch (error) {
    return { ok: false, message: (error as Error).message };
  }
}

ipcMain.handle("upload:prepare", async () => {
  const state = store.read();
  const prepared = await prepareBatch(state, (done, total) => {
    send("amrss:prepare", { done, total });
  });
  send("amrss:prepare", null);
  return { ...prepared, gate: currentGate(state) };
});

/** Requires an explicit confirmation from the review screen — the practical
 * implementation of facility-level MOU-based consent (SDD 8.2 item 9). */
ipcMain.handle("upload:send", async () => {
  const gate = currentGate(store.read());
  if (!gate.allowed) return { ok: false, message: gate.reason ?? "Upload is not permitted yet." };
  return sendPrepared("manual");
});

async function sendPrepared(trigger: "manual" | "automatic"): Promise<{
  ok: boolean;
  message: string;
  batchStatus?: string;
  findings?: unknown[];
}> {
  if (!pending) {
    const prepared = await prepareBatch(store.read(), (done, total) => {
      send("amrss:prepare", { done, total });
    });
    send("amrss:prepare", null);
    if (!prepared.ok) return { ok: false, message: prepared.message };
  }
  const batch = pending!;
  const token = session.token;
  if (!token) return { ok: false, message: "Sign in before sending." };

  let state = store.read();

  // transmit reports a transport failure rather than throwing, but a guard here
  // too: an error escaping this line would skip the log entry below, and an
  // upload that leaves no trace is indistinguishable from one never attempted.
  let result: Awaited<ReturnType<typeof transmit>>;
  try {
    result = await transmit(state.apiUrl, token, batch);
    // An access token lasts an hour; an uploader runs all day. A refusal
    // because it lapsed is renewed and sent again, once, rather than
    // reported as a failed upload.
    if (result.status === 401 && (await session.refresh(state.apiUrl)) && session.token) {
      result = await transmit(state.apiUrl, session.token, batch);
    }
  } catch (error) {
    result = {
      ok: false,
      status: 0,
      message: describeTransportFailure(error, state.apiUrl),
      findings: [],
      transportFailure: true,
    };
  }

  state = store.appendLog(state, {
    timestamp: new Date().toISOString(),
    batchId: result.batchId ?? null,
    recordCount: batch.summary.isolateCount,
    status: result.batchStatus ?? (result.ok ? "sent" : "failed"),
    checksum: batch.checksum,
    coverageStart: batch.summary.coverageStart,
    coverageEnd: batch.summary.coverageEnd,
    message: result.message,
    trigger,
  });

  // Record hashes are marked sent only on acceptance or hold — both mean the
  // server has the data. A failed transmission must leave them unsent so the
  // next run retries rather than silently skipping them forever.
  if (result.ok) {
    store.appendSentRecords(batch.records);
    state = { ...state, lastSyncAt: new Date().toISOString() };
  }
  store.write(state);
  pending = null;
  // The platform's own count, now that it has the batch: what the screens
  // show as "on the platform" is the figure the website shows.
  if (result.ok) await refreshStanding();
  // What is waiting now is the baseline for the next change WHONET makes.
  // Left at its pre-upload figure, results entered after this upload would
  // count as fewer than before: never announced, and never arming the prompt.
  lastWaiting = waitingCount()?.total ?? 0;

  live(
    result.ok ? "ok" : "err",
    result.ok
      ? `Uploaded ${batch.summary.isolateCount.toLocaleString()} ${batch.summary.isolateCount === 1 ? "record" : "records"}${trigger === "automatic" ? "" : " (sent by hand)"}. ${result.message}`.trim()
      : `Upload failed: ${result.message}`,
  );
  send("amrss:status", statusPayload(store.read()));
  refreshTray();
  refreshLive();
  return result;
}

/* ------------------------------------------------------------------ *
 * Downloads.
 * ------------------------------------------------------------------ */

async function saveWorkbook(suggestedName: string, build: () => Buffer): Promise<{
  ok: boolean;
  message: string;
  path?: string;
}> {
  const chosen = await dialog.showSaveDialog({
    title: "Save workbook",
    defaultPath: suggestedName,
    filters: [{ name: "Excel workbook", extensions: ["xlsx"] }],
  });
  if (chosen.canceled || !chosen.filePath) return { ok: false, message: "Download cancelled." };

  try {
    writeFileSync(chosen.filePath, build());
    return { ok: true, message: `Saved to ${chosen.filePath}`, path: chosen.filePath };
  } catch (error) {
    return { ok: false, message: `Could not save the file: ${(error as Error).message}` };
  }
}

const stamp = (): string => new Date().toISOString().slice(0, 10);

ipcMain.handle("export:grid", async (_event, input: { mode: GridMode }) => {
  const dataset = workspace.appliedDataset;
  if (!dataset) return { ok: false, message: "No WHONET data has been read yet." };
  const state = store.read();
  return saveWorkbook(
    `amrss-database-${input.mode}-${stamp()}.xlsx`,
    () =>
      gridWorkbook(dataset, workspace.breakpointIndex, input.mode, {
        facility: state.facilityCode,
        // This workbook is written to the laboratory's own disk and never
        // transmitted, so it carries the laboratory's own identifiers — the
        // same ones already on screen and in WHONET. What leaves the building
        // is the batch, and the batch is built from an allow-list that has no
        // route for them.
        includeIdentifiers: true,
        customHeaders: mappedCustomHeaders(),
      }),
  );
});

ipcMain.handle("export:validation", async () => {
  const dataset = workspace.appliedDataset;
  const report = workspace.validation;
  if (!dataset || !report) return { ok: false, message: "No WHONET data has been read yet." };
  return saveWorkbook(`amrss-validation-${stamp()}.xlsx`, () =>
    validationWorkbook(report, dataset),
  );
});

ipcMain.handle("export:antibiogram", async (_event, filters) => {
  const state = store.read();
  return saveWorkbook(`amrss-antibiogram-${stamp()}.xlsx`, () =>
    antibiogramWorkbook(
      workspace.filtered(filters ?? {}),
      analysisOptions(state),
      filters ?? {},
      workspace.breakpointIndex,
    ),
  );
});

ipcMain.handle("export:analytics", async (_event, filters) => {
  const state = store.read();
  return saveWorkbook(`amrss-analysis-${stamp()}.xlsx`, () =>
    analyticsWorkbook(workspace.filtered(filters ?? {}), analysisOptions(state), filters ?? {}),
  );
});

ipcMain.handle(
  "export:trend",
  async (
    _event,
    input: { filters: unknown; antibioticCode: string; bucket: "month" | "quarter" },
  ) => {
    const state = store.read();
    return saveWorkbook(`amrss-trend-${input.antibioticCode}-${stamp()}.xlsx`, () =>
      trendWorkbook(
        workspace.filtered((input.filters ?? {}) as never),
        analysisOptions(state),
        (input.filters ?? {}) as never,
        input.antibioticCode,
        input.bucket ?? "month",
      ),
    );
  },
);

ipcMain.handle("export:history", async () =>
  saveWorkbook(`amrss-upload-history-${stamp()}.xlsx`, () => historyWorkbook(store.read().log)),
);

/* ------------------------------------------------------------------ *
 * The administrator consoles.
 * ------------------------------------------------------------------ *
 *
 * Every channel below is one call to the platform, with the answer turned into
 * the same `{ ok, message }` shape the rest of the bridge speaks so a view can
 * render a failure without knowing whether it came from HTTP, from a dropped
 * connection, or from a permission the account does not hold.
 *
 * Nothing here decides anything. The consoles hide controls an account cannot
 * use, which is a courtesy; the refusal that counts happens at the API, exactly
 * as it does for the browser console. A renderer that reached these channels
 * directly would gain no authority its account did not already have.
 */

/**
 * One platform result, as the renderer wants it.
 *
 * Never a thrown error, always a sentence, and the data only when there is
 * data. The renderer draws a screen either way and has nothing to do with an
 * exception; what it needs is something to put on the page.
 *
 * The success message is the caller's rather than the server's, because the
 * server's is written for an API client — "204 No Content" is true and useless
 * — while the caller knows what was just done and to whom.
 */
function bridged<T>(
  result: PlatformResult<T>,
  onSuccess: string,
): { ok: boolean; message: string; data?: T } {
  return result.ok
    ? { ok: true, message: onSuccess, data: result.data }
    : { ok: false, message: result.error };
}

ipcMain.handle("platform:facilityChanges", async (_event, input?: { pendingOnly?: boolean }) =>
  bridged(await platform.facilityChanges(input?.pendingOnly ?? false), "Corrections loaded."),
);

ipcMain.handle(
  "platform:proposeFacilityChange",
  async (_event, input: Record<string, unknown>) =>
    bridged(
      await platform.proposeFacilityChange(input),
      "Correction sent for approval.",
    ),
);

ipcMain.handle(
  "platform:decideFacilityChange",
  async (
    _event,
    input: { requestId: string; decision: "approve" | "reject"; reason: string },
  ) =>
    bridged(
      await platform.decideFacilityChange(input.requestId, input.decision, input.reason),
      input.decision === "approve" ? "Correction applied." : "Correction rejected.",
    ),
);

ipcMain.handle(
  "platform:withdrawFacilityChange",
  async (_event, input: { requestId: string }) =>
    bridged(await platform.withdrawFacilityChange(input.requestId), "Correction withdrawn."),
);

ipcMain.handle("platform:users", async () =>
  bridged(await platform.users(), "Accounts loaded."),
);

ipcMain.handle("platform:userOptions", async () =>
  bridged(await platform.userOptions(), "Options loaded."),
);

ipcMain.handle("platform:createUser", async (_event, input: Parameters<PlatformClient["createUser"]>[0]) =>
  bridged(await platform.createUser(input), `Created ${input.email}.`),
);

ipcMain.handle(
  "platform:updateUser",
  async (_event, input: { userId: string; patch: Parameters<PlatformClient["updateUser"]>[1] }) =>
    bridged(await platform.updateUser(input.userId, input.patch), "Account updated."),
);

/**
 * Change somebody's role.
 *
 * Its own channel, mirroring its own endpoint. A regional administrator being
 * promoted to superadmin gains authority over every region in the programme,
 * and that is not something that should travel as one field inside a general
 * update alongside a corrected surname.
 */
ipcMain.handle(
  "platform:changeRole",
  async (_event, input: { userId: string } & Parameters<PlatformClient["changeRole"]>[1]) => {
    const { userId, ...change } = input;
    return bridged(await platform.changeRole(userId, change), `Role changed to ${change.role}.`);
  },
);

ipcMain.handle(
  "platform:resetPassword",
  async (_event, input: { userId: string; password: string }) =>
    bridged(
      await platform.resetPassword(input.userId, input.password),
      "Password set. The account must change it at next sign-in — deliver it in person, not by email.",
    ),
);

ipcMain.handle("platform:unlockUser", async (_event, input: { userId: string }) =>
  bridged(await platform.unlockUser(input.userId), "Lockout cleared."),
);

ipcMain.handle(
  "platform:deleteUser",
  async (_event, input: { userId: string; confirm: string }) =>
    bridged(await platform.deleteUser(input.userId, input.confirm), "Account deleted."),
);

ipcMain.handle("platform:national", async () =>
  bridged(await platform.national(), "National picture loaded."),
);

ipcMain.handle("platform:blocks", async () => bridged(await platform.blocks(), "Regions loaded."));

ipcMain.handle("platform:createBlock", async (_event, input: Parameters<PlatformClient["createBlock"]>[0]) =>
  bridged(await platform.createBlock(input), `Created the ${input.name} region.`),
);

ipcMain.handle("platform:districts", async (_event, input: { regionalBlockId?: string } = {}) =>
  bridged(await platform.districts(input.regionalBlockId), "Districts loaded."),
);

ipcMain.handle(
  "platform:createDistrict",
  async (_event, input: { regionalBlockId: string; name: string }) =>
    bridged(
      await platform.createDistrict(input.regionalBlockId, input.name),
      `Added the ${input.name} district.`,
    ),
);

ipcMain.handle("platform:facilities", async (_event, input: Parameters<PlatformClient["facilities"]>[0] = {}) =>
  bridged(await platform.facilities(input), "Facilities loaded."),
);

ipcMain.handle("platform:enrollFacility", async (_event, input: Parameters<PlatformClient["enrollFacility"]>[0]) =>
  bridged(
    await platform.enrollFacility(input),
    `${input.name} enrolled. It contributes nothing until it is activated.`,
  ),
);

ipcMain.handle(
  "platform:transitionFacility",
  async (_event, input: { facilityId: string; target: string; reason: string }) =>
    bridged(
      await platform.transitionFacility(input.facilityId, input.target, input.reason),
      `Facility moved to ${input.target}.`,
    ),
);

ipcMain.handle(
  "platform:setBreakpointOverride",
  async (_event, input: { facilityId: string; granted: boolean; reason: string }) =>
    bridged(
      await platform.setBreakpointOverride(input.facilityId, input.granted, input.reason),
      input.granted
        ? "This facility may now keep its own breakpoint table. The exception is recorded with your name on it."
        : "Override withdrawn. The facility falls back to the national table at its next sync; nothing it entered has been deleted.",
    ),
);

ipcMain.handle("platform:batches", async (_event, input: { status?: string } = {}) =>
  bridged(await platform.batches(input.status), "Submissions loaded."),
);

ipcMain.handle("platform:batch", async (_event, input: { batchId: string }) =>
  bridged(await platform.batch(input.batchId), "Loaded."),
);

ipcMain.handle(
  "platform:transitionBatch",
  async (_event, input: { batchId: string; target: string; reason: string }) =>
    bridged(
      await platform.transitionBatch(input.batchId, input.target, input.reason),
      `Batch moved to ${input.target}.`,
    ),
);

ipcMain.handle("platform:mappings", async (_event, input: { status?: string } = {}) =>
  bridged(await platform.mappings(input.status), "Mappings loaded."),
);

ipcMain.handle(
  "platform:reviewMapping",
  async (_event, input: { mappingId: string; approve: boolean; note: string }) =>
    bridged(
      await platform.reviewMapping(input.mappingId, input.approve, input.note),
      input.approve ? "Mapping approved." : "Mapping rejected.",
    ),
);

ipcMain.handle("platform:audit", async (_event, input: { action?: string; limit?: number } = {}) =>
  bridged(await platform.audit(input), "Audit trail loaded."),
);

/**
 * The platform's own surveillance figures.
 *
 * Distinct from the `analytics:*` channels, which compute over the WHONET file
 * on this machine. These are the regional numbers — every contributing
 * facility, deduplicated and quality-gated by the platform — and a laboratory
 * needs both: its own data to check, and the region's to compare itself
 * against. Conflating them in one screen is how a facility reads a national
 * resistance rate as its own.
 */
ipcMain.handle(
  "platform:surveillance",
  async (_event, input: { path: string; params?: Record<string, unknown> }) =>
    bridged(await platform.surveillance(input.path, input.params ?? {}), "Loaded."),
);

ipcMain.handle("platform:breakpointAuthority", async (_event, input: { facilityId?: string } = {}) =>
  bridged(await platform.breakpointAuthority(input.facilityId), "Loaded."),
);

ipcMain.handle("platform:map", async () => bridged(await platform.map(), "Loaded."));

/**
 * The bundled boundaries.
 *
 * Read here rather than in the renderer because the renderer's content policy
 * allows no connections of any kind, and a map drawn from a file already on
 * this disk is no reason to open one — ADR-0007 chose bundled geometry partly
 * so that nothing about which district an official is looking at ever leaves
 * the machine. The files are staged beside the renderer at build time, so the
 * same path serves the unpacked build and the installed application.
 */
ipcMain.handle("map:geography", async (_event, input: { level?: string } = {}) => {
  const level = input.level;
  if (level !== "regions" && level !== "districts") {
    return { ok: false, message: "Unknown map level." };
  }
  try {
    const path = join(__dirname, "..", "renderer", "geography", `${level}.json`);
    return { ok: true, message: "Loaded.", data: JSON.parse(await readFile(path, "utf8")) };
  } catch {
    return {
      ok: false,
      message: "The map outlines are missing from this installation of the uploader.",
    };
  }
});

ipcMain.handle("app:openStateFolder", async () => {
  await shell.openPath(store.stateDirectory);
  return { ok: true, message: "Opened the AMRSS data folder." };
});

ipcMain.handle("app:apiUrlProblem", (_event, url: string) => apiUrlProblem(url));

/**
 * Try an address without signing in.
 *
 * Answers in the two registers the interface needs: a sentence for whoever is
 * standing at the machine, and the technical reason underneath for whoever
 * fixes it.
 */
ipcMain.handle("connection:test", async (_event, url: string) => {
  const problem = apiUrlProblem(url);
  if (problem) {
    return { ok: false, message: "That address cannot be used.", detail: problem };
  }
  const probe = await probeConnectivity(url);
  if (probe.online) {
    return {
      ok: true,
      message: `Connected${probe.latencyMs ? ` — answered in ${probe.latencyMs} ms.` : "."}`,
    };
  }
  return {
    ok: false,
    message: "No AMRSS service answered at that address.",
    detail: `${normaliseApiUrl(url)}: ${probe.detail}`,
  };
});
