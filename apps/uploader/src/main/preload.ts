/**
 * The only bridge between the renderer and privileged code.
 *
 * Each channel is listed explicitly. There is deliberately no generic
 * `invoke(channel, ...)` escape hatch, because that would let renderer code
 * reach any handler the main process registers, present or future.
 *
 * Nothing here returns a secret. The renderer receives counts, labels and
 * already-de-identified summaries; the salt, the access token and the password
 * never cross this boundary in either direction, except for the password on its
 * way to the sign-in handler, which is the one call that needs it.
 */

import { contextBridge, ipcRenderer } from "electron";

type Listener = (payload: unknown) => void;

function subscribe(channel: string, listener: Listener): () => void {
  const wrapped = (_event: unknown, payload: unknown): void => listener(payload);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

contextBridge.exposeInMainWorld("amrss", {
  status: () => ipcRenderer.invoke("app:status"),
  settings: () => ipcRenderer.invoke("app:settings"),
  saveSettings: (patch: unknown) => ipcRenderer.invoke("settings:save", patch),
  openStateFolder: () => ipcRenderer.invoke("app:openStateFolder"),
  apiUrlProblem: (url: string) => ipcRenderer.invoke("app:apiUrlProblem", url),

  signIn: (input: { identifier: string; password: string }) =>
    ipcRenderer.invoke("auth:signIn", input),
  testConnection: (url: string) => ipcRenderer.invoke("connection:test", url),
  // Both run before anybody has signed in, and neither returns a credential:
  // redeeming a code tells this machine which laboratory it is, not who is
  // using it. See core/discovery.ts.
  redeemEnrollmentCode: (input: { code: string }) =>
    ipcRenderer.invoke("connection:redeem", input),
  refreshConnection: () => ipcRenderer.invoke("connection:refresh"),
  signOut: () => ipcRenderer.invoke("auth:signOut"),
  openWebConsole: () => ipcRenderer.invoke("auth:openWebConsole"),

  chooseWhonetFile: () => ipcRenderer.invoke("setup:chooseWhonetFile"),
  checkMapping: (input: { mapping: Record<string, string | null>; availableColumns: string[] }) =>
    ipcRenderer.invoke("setup:checkMapping", input),
  reviewMapping: () => ipcRenderer.invoke("setup:reviewMapping"),
  dataHeaders: (input?: { refresh?: boolean }) =>
    ipcRenderer.invoke("setup:dataHeaders", input ?? {}),
  confirmWhonetFile: (input: {
    path: string;
    paths?: string[];
    mapping?: Record<string, string | null>;
    table?: string;
    availableColumns?: string[];
    profile?: unknown;
    add?: boolean;
  }) => ipcRenderer.invoke("setup:confirmWhonetFile", input),
  removeWhonetFile: (input: { path: string }) =>
    ipcRenderer.invoke("setup:removeWhonetFile", input),

  reload: () => ipcRenderer.invoke("data:reload"),
  databaseFiles: () => ipcRenderer.invoke("database:files"),
  databaseFile: (label: string) => ipcRenderer.invoke("database:file", label),
  databaseLocate: (key: string) => ipcRenderer.invoke("database:locate", key),
  databaseSave: (input: unknown) => ipcRenderer.invoke("database:save", input),
  databaseDelete: (input: unknown) => ipcRenderer.invoke("database:delete", input),
  databaseApplyCorrections: () => ipcRenderer.invoke("database:applyCorrections"),
  databaseOpenBackups: () => ipcRenderer.invoke("database:openBackups"),
  databaseDayFirst: () => ipcRenderer.invoke("database:dayFirst"),
  databaseDownload: (label: string) => ipcRenderer.invoke("database:download", label),

  validationReport: () => ipcRenderer.invoke("validation:report"),
  correct: (input: unknown) => ipcRenderer.invoke("validation:correct", input),
  clearCorrection: (input: unknown) => ipcRenderer.invoke("validation:clearCorrection", input),
  correctReading: (input: unknown) => ipcRenderer.invoke("validation:correctReading", input),
  clearReadingCorrection: (input: unknown) =>
    ipcRenderer.invoke("validation:clearReadingCorrection", input),
  excludeRow: (input: unknown) => ipcRenderer.invoke("validation:exclude", input),
  restoreRow: (input: unknown) => ipcRenderer.invoke("validation:restore", input),
  mappings: () => ipcRenderer.invoke("validation:mappings"),
  mapCode: (input: unknown) => ipcRenderer.invoke("validation:mapCode", input),
  unmapCode: (input: unknown) => ipcRenderer.invoke("validation:unmapCode", input),
  approve: () => ipcRenderer.invoke("validation:approve"),

  overview: (filters: unknown) => ipcRenderer.invoke("analytics:overview", filters),
  antibiogram: (filters: unknown) => ipcRenderer.invoke("analytics:antibiogram", filters),
  antibiotics: (filters: unknown) => ipcRenderer.invoke("analytics:antibiotics", filters),
  trend: (input: unknown) => ipcRenderer.invoke("analytics:trend", input),

  breakpointStatus: () => ipcRenderer.invoke("breakpoints:status"),
  syncBreakpoints: () => ipcRenderer.invoke("breakpoints:sync"),
  importBreakpoints: () => ipcRenderer.invoke("breakpoints:import"),
  suppliedBreakpoints: () => ipcRenderer.invoke("breakpoints:supplied"),
  loadSuppliedBreakpoints: () => ipcRenderer.invoke("breakpoints:loadSupplied"),
  exportBreakpoints: (input: { format?: "csv" | "xlsx" }) =>
    ipcRenderer.invoke("breakpoints:export", input),
  blueprints: () => ipcRenderer.invoke("breakpoints:blueprints"),
  loadBlueprint: (input: { edition?: string }) =>
    ipcRenderer.invoke("breakpoints:loadBlueprint", input),
  newBreakpointEdition: (input: { edition: string }) =>
    ipcRenderer.invoke("breakpoints:newEdition", input),
  breakpointTable: (request: unknown) => ipcRenderer.invoke("breakpoints:table", request),
  breakpointCatalogue: (request: unknown) => ipcRenderer.invoke("breakpoints:catalogue", request),
  setBreakpointCell: (input: unknown) => ipcRenderer.invoke("breakpoints:setCell", input),
  saveBreakpoint: (input: unknown) => ipcRenderer.invoke("breakpoints:save", input),
  removeBreakpoint: (input: { key: string }) => ipcRenderer.invoke("breakpoints:remove", input),

  exportMappings: () => ipcRenderer.invoke("mapping:export"),
  importMappings: () => ipcRenderer.invoke("mapping:import"),
  mappingOverview: () => ipcRenderer.invoke("mapping:overview"),
  mappingSetCode: (input: unknown) => ipcRenderer.invoke("mapping:setCode", input),
  mappingClearCode: (input: unknown) => ipcRenderer.invoke("mapping:clearCode", input),
  mappingConfirm: (input: unknown) => ipcRenderer.invoke("mapping:confirm", input),
  mappingSetValue: (input: unknown) => ipcRenderer.invoke("mapping:setValue", input),
  mappingSetHeader: (input: unknown) => ipcRenderer.invoke("mapping:setHeader", input),
  mappingRescan: () => ipcRenderer.invoke("mapping:rescan"),
  mappingSync: () => ipcRenderer.invoke("mapping:sync"),
  dictionaryWrite: (input: unknown) => ipcRenderer.invoke("dictionary:write", input),
  headersWrite: (input: unknown) => ipcRenderer.invoke("headers:write", input),

  prepareUpload: () => ipcRenderer.invoke("upload:prepare"),
  sendUpload: () => ipcRenderer.invoke("upload:send"),

  exportGrid: (input: { mode: string }) => ipcRenderer.invoke("export:grid", input),
  exportValidation: () => ipcRenderer.invoke("export:validation"),
  exportAntibiogram: (filters: unknown) => ipcRenderer.invoke("export:antibiogram", filters),
  exportAnalytics: (filters: unknown) => ipcRenderer.invoke("export:analytics", filters),
  exportTrend: (input: unknown) => ipcRenderer.invoke("export:trend", input),
  exportHistory: () => ipcRenderer.invoke("export:history"),

  // The administrator consoles. Each is one call to the platform; none of them
  // grants the renderer authority its account does not already have, because
  // every one is refused at the API for an account that should not make it.
  platformUsers: () => ipcRenderer.invoke("platform:users"),
  platformUserOptions: () => ipcRenderer.invoke("platform:userOptions"),
  platformCreateUser: (input: unknown) => ipcRenderer.invoke("platform:createUser", input),
  platformUpdateUser: (input: unknown) => ipcRenderer.invoke("platform:updateUser", input),
  platformChangeRole: (input: unknown) => ipcRenderer.invoke("platform:changeRole", input),
  platformResetPassword: (input: unknown) => ipcRenderer.invoke("platform:resetPassword", input),
  platformUnlockUser: (input: unknown) => ipcRenderer.invoke("platform:unlockUser", input),
  platformDeleteUser: (input: unknown) => ipcRenderer.invoke("platform:deleteUser", input),

  platformNational: () => ipcRenderer.invoke("platform:national"),
  platformBlocks: () => ipcRenderer.invoke("platform:blocks"),
  platformCreateBlock: (input: unknown) => ipcRenderer.invoke("platform:createBlock", input),
  platformDistricts: (input: unknown) => ipcRenderer.invoke("platform:districts", input),
  platformCreateDistrict: (input: unknown) => ipcRenderer.invoke("platform:createDistrict", input),

  platformFacilities: (input: unknown) => ipcRenderer.invoke("platform:facilities", input),
  platformEnrollFacility: (input: unknown) => ipcRenderer.invoke("platform:enrollFacility", input),
  platformTransitionFacility: (input: unknown) =>
    ipcRenderer.invoke("platform:transitionFacility", input),
  platformSetBreakpointOverride: (input: unknown) =>
    ipcRenderer.invoke("platform:setBreakpointOverride", input),

  platformBatches: (input: unknown) => ipcRenderer.invoke("platform:batches", input),
  platformBatch: (input: unknown) => ipcRenderer.invoke("platform:batch", input),
  facilityChanges: (input: unknown) => ipcRenderer.invoke("platform:facilityChanges", input),
  proposeFacilityChange: (input: unknown) =>
    ipcRenderer.invoke("platform:proposeFacilityChange", input),
  decideFacilityChange: (input: unknown) =>
    ipcRenderer.invoke("platform:decideFacilityChange", input),
  withdrawFacilityChange: (input: unknown) =>
    ipcRenderer.invoke("platform:withdrawFacilityChange", input),
  platformTransitionBatch: (input: unknown) =>
    ipcRenderer.invoke("platform:transitionBatch", input),
  platformMappings: (input: unknown) => ipcRenderer.invoke("platform:mappings", input),
  platformReviewMapping: (input: unknown) => ipcRenderer.invoke("platform:reviewMapping", input),
  platformAudit: (input: unknown) => ipcRenderer.invoke("platform:audit", input),
  platformSurveillance: (input: unknown) => ipcRenderer.invoke("platform:surveillance", input),
  platformBreakpointAuthority: (input: unknown) =>
    ipcRenderer.invoke("platform:breakpointAuthority", input),
  platformMap: () => ipcRenderer.invoke("platform:map"),
  geography: (input: unknown) => ipcRenderer.invoke("map:geography", input),

  onStatus: (listener: Listener) => subscribe("amrss:status", listener),
  onData: (listener: Listener) => subscribe("amrss:data", listener),
  onSchedule: (listener: Listener) => subscribe("amrss:schedule", listener),
  onPrepareProgress: (listener: Listener) => subscribe("amrss:prepare", listener),
  onOpenConnectionSettings: (listener: Listener) =>
    subscribe("amrss:open-connection-settings", listener),
  onNavigate: (listener: Listener) => subscribe("amrss:navigate", listener),

  // The corner prompt. Its window is served from the same origin and uses
  // this same bridge; these are the only channels it needs of its own.
  promptState: () => ipcRenderer.invoke("prompt:state"),
  promptUpload: (input: unknown) => ipcRenderer.invoke("prompt:upload", input),
  promptDismiss: () => ipcRenderer.invoke("prompt:dismiss"),
  promptOpen: (input: unknown) => ipcRenderer.invoke("prompt:open", input),
  onPromptRefresh: (listener: Listener) => subscribe("prompt:refresh", listener),

  // The live upload window the tray opens, likewise.
  liveState: () => ipcRenderer.invoke("live:state"),
  liveClear: () => ipcRenderer.invoke("live:clear"),
  liveClose: () => ipcRenderer.invoke("live:close"),
  liveOpenUploader: () => ipcRenderer.invoke("live:openUploader"),
  liveOpen: () => ipcRenderer.invoke("live:open"),
  onLiveEvent: (listener: Listener) => subscribe("live:event", listener),
  onLiveSummary: (listener: Listener) => subscribe("live:summary", listener),
});
