/**
 * Building and transmitting a batch.
 *
 * The uploader is offline up to the final step. Everything here — reading,
 * de-identifying, validating, compressing — happens on the facility's machine,
 * and only the last function touches the network.
 */

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

import { type AgeScheme, activeAgeScheme, bandAgeWith, LEGACY_SCHEME } from "./age";
import { type PlatformContract, preflight } from "./contract";
import {
  assertNoDirectIdentifiers,
  computeContentHash,
  computeSourceRecordHash,
  type DeidentifiedIsolate,
  deidentify,
  type DeidentificationOptions,
  normaliseIdentifier,
  type SourceIsolate,
  toIsoDate,
} from "./deidentify";

export const PAYLOAD_VERSION = "1.0";
export const UPLOADER_VERSION = "0.7.1";

export interface QcAttestationInput {
  periodStart: Date;
  periodEnd: Date;
  status: "satisfactory" | "unsatisfactory" | "not_submitted";
  correctiveAction?: string;
  notes?: string;
}

export interface BuildOptions extends DeidentificationOptions {
  whonetConfigVersion?: string;
  astBreakpointStandard?: string;
  qcAttestation?: QcAttestationInput;
  /** Records already accepted by the cloud, so incremental sync sends only what
   * is new. Held locally; the server checks independently. */
  alreadySent?: ReadonlySet<string>;
  /** What each of those records said when it was sent, keyed by its identity
   * hash. A record whose content has changed since is a correction and is
   * sent again; one whose content is unknown — absent, or the empty string a
   * ledger line written before this was recorded reads as — is treated as
   * unchanged, because resending the whole history to find out would arrive
   * as a duplicate storm. */
  sentContent?: ReadonlyMap<string, string>;
  /** The facility's history window: isolates dated before this are not
   * contributed. Omitted means everything in the files, which is the default
   * and the usual answer — a laboratory's first upload is the cheapest
   * baseline surveillance will ever get. */
  earliestSpecimenDate?: Date;
  /** Groupings records may have been sent under before the one in force.
   * See `classifySent`. */
  previousAgeSchemes?: readonly AgeScheme[];
  /** Most records already on the platform to refresh in one batch, so a
   * laboratory with years of history refreshes over a few runs rather than
   * in one enormous upload. New results and corrections are never held back
   * by it. */
  refreshLimit?: number;
  /** What the platform accepts. Where given, a batch it would refuse is not
   * built, and the reason is named instead. */
  contract?: PlatformContract | null;
}

/** Records per batch spent on refreshing what the platform already holds. */
export const DEFAULT_REFRESH_LIMIT = 2_000;

/**
 * What a record already sent is now, compared with what was sent.
 *
 * - `sent` — the platform holds exactly what the bench holds.
 * - `amended` — the bench has changed it since: a correction.
 * - `regrouped` — nothing changed at the bench; the record was sent under an
 *   earlier age grouping and the platform's copy carries a band it no longer
 *   uses (it filed those records under a band it had to guess). Sent again,
 *   as an amendment, so the platform holds the exact band. Exact age never
 *   leaves the laboratory, so this is the only way to repair them.
 *
 * `previous` is what the ledger says was sent; an empty string is a record
 * sent before content was recorded, which was always under the old grouping.
 */
export function classifySent(
  record: DeidentifiedIsolate,
  source: SourceIsolate,
  previous: string | undefined,
  previousSchemes: readonly AgeScheme[] = [LEGACY_SCHEME],
): "sent" | "amended" | "regrouped" {
  if (previous === undefined) return "sent";
  if (previous === "") {
    // Unknown content, sent under the old grouping. An age that groups as
    // unknown now grouped as unknown then, so there is nothing to repair.
    const fallback =
      activeAgeScheme().bands.find((band) => band.fallback)?.value ?? "unknown";
    return record.age_band === fallback ? "sent" : "regrouped";
  }
  if (previous === record.content_hash) return "sent";
  for (const scheme of previousSchemes) {
    const band = bandAgeWith(scheme, source.ageYears, source.dateOfBirth, source.specimenDate);
    if (band === record.age_band) continue;
    if (computeContentHash({ ...record, age_band: band }) === previous) return "regrouped";
  }
  return "amended";
}

export interface BuiltBatch {
  /** What a facility user reviews before confirming. Contains no identifiers. */
  summary: {
    isolateCount: number;
    /** Of those, how many correct a result the platform already holds. */
    amendedCount: number;
    /** Of those, how many refresh a record sent under an earlier age grouping. */
    regroupedCount: number;
    /** Of those, how many the platform has never had. */
    newCount: number;
    /** Records still to refresh after this batch, held for the next. */
    regroupedDeferred: number;
    skippedAsAlreadySent: number;
    /** Another copy of a record already in this batch. */
    skippedAsRepeated: number;
    /** Held back by the facility's own history window, not by validation. */
    skippedBeforeHistoryStart: number;
    coverageStart: string;
    coverageEnd: string;
    organismCount: number;
    resultCount: number;
    qcStatus: string;
    compressedBytes: number;
  };
  checksum: string;
  body: Buffer;
  /** What this batch contained, recorded locally once it is accepted so the
   * records are not offered again. The specimen date travels with the hash:
   * it is what later lets an entry be dropped safely, because a record dated
   * before the history the facility contributes can never be offered again
   * however long the laboratory keeps working. */
  records: SentRecord[];
}

export interface SentRecord {
  hash: string;
  /** ISO date of the specimen, as the transmitted record carries it. */
  date: string;
  /** What the record said when it was sent. Comparing it against what the
   * record says now is how a correction at the bench is told from a row
   * nobody has touched. */
  content: string;
}

/**
 * The distinct patients a batch would need a key for.
 *
 * The history floor is applied here as well as in `buildBatch`, and for the
 * same reason: an isolate the facility has not agreed to contribute should not
 * have a linkage key derived for it at all. Deriving the set up front is what
 * lets the derivation happen off the calling thread, in one pass, with a
 * progress count that means something.
 */
export function batchIdentifiers(
  sources: SourceIsolate[],
  earliestSpecimenDate?: Date,
): Set<string> {
  const floor = earliestSpecimenDate ? toIsoDate(earliestSpecimenDate) : null;
  const identifiers = new Set<string>();
  for (const source of sources) {
    if (floor && toIsoDate(source.specimenDate) < floor) continue;
    const normalised = normaliseIdentifier(source.patientIdentifier);
    if (normalised !== "") identifiers.add(normalised);
  }
  return identifiers;
}

/**
 * How many isolates are waiting to be transmitted, without paying to find out.
 *
 * The popup and the tray both need this number on every file change, and
 * `buildBatch` cannot supply it: the hash that marks a record as already sent
 * is derived from the patient's linkage key, and deriving one costs tens of
 * milliseconds of memory-hard work. Doing that for a whole laboratory every
 * time WHONET writes a row would make the uploader the slowest thing on the
 * workstation.
 *
 * The shortcut is sound rather than clever. A patient whose identifier is not
 * in the keyring has never had a key derived, so no record of theirs can ever
 * have been transmitted — they are waiting, and nothing need be computed. A
 * patient who is in the keyring has their key already, so the hash is free.
 * The answer is therefore exact, not an estimate, and costs no derivations at
 * all.
 *
 * It counts; it does not decide. What is actually sent is still whatever
 * `buildBatch` assembles under the same rules, which are applied here in the
 * same order: the history floor first, then the sent ledger.
 *
 * Corrections are counted apart from new results, because they are a
 * different act: one adds a figure to the national aggregate, the other
 * rewrites one that is already in it, and the sign-off rules differ.
 */
export interface WaitingCount {
  /** Records the platform has not got in the form the bench now holds. */
  total: number;
  /** Of those, how many it has never had. */
  fresh: number;
  /** Of those, how many correct a result already sent. */
  amended: number;
  /** Of those, how many refresh a record sent under an earlier age grouping. */
  regrouped: number;
  /** Records the platform already holds exactly as they are here. */
  alreadySent: number;
  /** Dated before the history this facility contributes, so never sent. */
  beforeHistoryStart: number;
}

/** Where one record stands against what the platform has. */
export type WaitingState = "fresh" | "amended" | "regrouped" | "sent" | "before" | "repeat";

export function countWaiting(
  sources: SourceIsolate[],
  options: {
    /** Linkage keys already derived, by normalised identifier. */
    known: ReadonlyMap<string, string>;
    /** Hashes of records this facility has already transmitted. */
    sent: ReadonlySet<string>;
    /** What each of those said when it was sent. A record whose content has
     * changed since is waiting, the same as one never sent: the platform
     * holds a figure the bench no longer agrees with. */
    sentContent?: ReadonlyMap<string, string>;
    earliestSpecimenDate?: Date;
    /** Needed only to tell a corrected record from an untouched one. Absent,
     * the figure counts records never sent, which is what it meant before
     * corrections could be transmitted. */
    deidentification?: DeidentificationOptions;
    previousAgeSchemes?: readonly AgeScheme[];
    /** Filled, where given, with what each source is, by its position in
     * `sources`: the database view marks every row with it. */
    states?: WaitingState[];
  },
): WaitingCount {
  const floor = options.earliestSpecimenDate ? toIsoDate(options.earliestSpecimenDate) : null;
  const counted: WaitingCount = {
    total: 0,
    fresh: 0,
    amended: 0,
    regrouped: 0,
    alreadySent: 0,
    beforeHistoryStart: 0,
  };

  // The same guarantee as `buildBatch`: one count per record, the first copy.
  const seen = new Set<string>();

  const mark = (at: number, state: WaitingState): void => {
    if (options.states) options.states[at] = state;
  };

  for (const [at, source] of sources.entries()) {
    if (floor && toIsoDate(source.specimenDate) < floor) {
      counted.beforeHistoryStart += 1;
      mark(at, "before");
      continue;
    }
    const identity = [
      normaliseIdentifier(source.patientIdentifier),
      source.specimenNumber?.trim().toUpperCase() ?? "",
      toIsoDate(source.specimenDate),
      source.organismCode.trim().toLowerCase(),
    ].join("|");
    if (seen.has(identity)) {
      mark(at, "repeat");
      continue;
    }
    seen.add(identity);

    const key = options.known.get(normaliseIdentifier(source.patientIdentifier));
    if (key === undefined) {
      // No key was ever derived for this patient, so no record of theirs was
      // ever sent.
      counted.fresh += 1;
      mark(at, "fresh");
      continue;
    }
    const hash = computeSourceRecordHash(
      key,
      source.specimenNumber,
      source.specimenDate,
      source.organismCode.trim().toLowerCase(),
    );
    if (!options.sent.has(hash)) {
      counted.fresh += 1;
      mark(at, "fresh");
      continue;
    }

    // Sent, so the only thing that could make it wait again is a change at
    // the bench or in the grouping. The linkage key is already known, so
    // saying which costs a hash rather than a key derivation.
    if (!options.deidentification) {
      counted.alreadySent += 1;
      mark(at, "sent");
      continue;
    }
    const record = deidentify(source, {
      ...options.deidentification,
      linkageKeys: options.known,
    });
    const state = classifySent(
      record,
      source,
      options.sentContent?.get(hash),
      options.previousAgeSchemes,
    );
    if (state === "amended") counted.amended += 1;
    else if (state === "regrouped") counted.regrouped += 1;
    else counted.alreadySent += 1;
    mark(at, state);
  }

  counted.total = counted.fresh + counted.amended + counted.regrouped;
  return counted;
}

export function buildBatch(
  facilityCode: string,
  sources: SourceIsolate[],
  options: BuildOptions,
): BuiltBatch {
  const isolates: DeidentifiedIsolate[] = [];
  let skipped = 0;
  let amended = 0;
  let regrouped = 0;
  let deferred = 0;
  let beforeHistoryStart = 0;
  const refreshLimit = Math.max(0, options.refreshLimit ?? DEFAULT_REFRESH_LIMIT);

  // The history floor is applied before de-identification rather than after:
  // an isolate the facility has not agreed to contribute should not have a
  // linkage key computed for it at all.
  const floor = options.earliestSpecimenDate
    ? toIsoDate(options.earliestSpecimenDate)
    : null;

  // One record per identity, whatever the caller passed. The callers collapse
  // repeated rows before this (see identity.ts); this is the guarantee behind
  // it, because two copies of one record in a batch are what made the sent
  // ledger alternate between them and resend one on every run.
  const included = new Set<string>();
  let repeated = 0;

  for (const source of sources) {
    if (floor && toIsoDate(source.specimenDate) < floor) {
      beforeHistoryStart += 1;
      continue;
    }
    const record = deidentify(source, options);
    // Registered before the sent check, not after it: a copy the platform
    // already holds is still the copy, and a second copy of the same record
    // that disagrees with it is a repeat, not a correction.
    if (included.has(record.source_record_hash)) {
      repeated += 1;
      continue;
    }
    included.add(record.source_record_hash);
    if (options.alreadySent?.has(record.source_record_hash)) {
      const state = classifySent(
        record,
        source,
        // A ledger line with no content is a record sent before content was
        // recorded; no ledger at all is a caller that cannot say.
        options.sentContent?.get(record.source_record_hash),
        options.previousAgeSchemes,
      );
      if (state === "sent") {
        skipped += 1;
        continue;
      }
      if (state === "regrouped") {
        if (regrouped >= refreshLimit) {
          deferred += 1;
          continue;
        }
        regrouped += 1;
      } else {
        amended += 1;
      }
      // The same bench result, saying something different from what the
      // platform holds. It goes again, declared as the amendment it is.
      record.amends_previous = true;
    }
    isolates.push(record);
  }

  if (isolates.length === 0) {
    throw new Error(
      beforeHistoryStart > 0 && skipped === 0
        ? `Nothing to send: all ${beforeHistoryStart.toLocaleString()} isolates are dated before ` +
          "the start of the history this facility contributes. Change that date under Settings " +
          "if earlier years should be included."
        : "Nothing new to send: every isolate in the selected period has already been " +
          "accepted. This is normal if no new results have been entered since the last upload.",
    );
  }

  // The platform's own rules, checked here, where a mismatch costs a sentence
  // instead of a refused upload. See contract.ts.
  const problems = preflight(isolates, options.contract ?? null, UPLOADER_VERSION);
  if (problems.length > 0) {
    throw new Error(
      `Not sent: the platform would refuse this batch. ${problems.join(" ")} ` +
        "Sign in again to read the platform's current rules; if this persists, update the uploader.",
    );
  }

  const dates = isolates.map((isolate) => isolate.specimen_date).sort();
  const document = {
    payload_version: PAYLOAD_VERSION,
    uploader_version: UPLOADER_VERSION,
    facility_code: facilityCode,
    whonet_config_version: options.whonetConfigVersion ?? null,
    ast_breakpoint_standard: options.astBreakpointStandard ?? null,
    generated_at: new Date().toISOString(),
    coverage_start: dates[0]!,
    coverage_end: dates[dates.length - 1]!,
    isolates,
    qc_attestation: options.qcAttestation
      ? {
          period_start: toIsoDate(options.qcAttestation.periodStart),
          period_end: toIsoDate(options.qcAttestation.periodEnd),
          status: options.qcAttestation.status,
          corrective_action: options.qcAttestation.correctiveAction ?? null,
          notes: options.qcAttestation.notes ?? null,
        }
      : null,
  };

  // Last line of defence before anything is serialised for transmission. The
  // allow-list construction in deidentify() should make this unreachable; if it
  // ever fires, the upload stops at the facility rather than succeeding quietly.
  assertNoDirectIdentifiers(document);

  const body = gzipSync(Buffer.from(JSON.stringify(document), "utf8"), { level: 9 });
  const checksum = createHash("sha256").update(body).digest("hex");

  return {
    summary: {
      isolateCount: isolates.length,
      amendedCount: amended,
      regroupedCount: regrouped,
      newCount: isolates.length - amended - regrouped,
      regroupedDeferred: deferred,
      skippedAsAlreadySent: skipped,
      skippedAsRepeated: repeated,
      skippedBeforeHistoryStart: beforeHistoryStart,
      coverageStart: document.coverage_start,
      coverageEnd: document.coverage_end,
      organismCount: new Set(isolates.map((isolate) => isolate.organism_code)).size,
      resultCount: isolates.reduce((total, isolate) => total + isolate.ast_results.length, 0),
      qcStatus: options.qcAttestation?.status ?? "not submitted with this batch",
      compressedBytes: body.byteLength,
    },
    checksum,
    body,
    records: isolates.map((isolate) => ({
      hash: isolate.source_record_hash,
      date: isolate.specimen_date,
      content: isolate.content_hash,
    })),
  };
}

export interface TransmitResult {
  ok: boolean;
  status: number;
  batchId?: string;
  batchStatus?: string;
  message: string;
  findings: Array<{ code: string; severity: string; message: string }>;
  /** True when the batch never reached the server: no connection, no reply, or
   * the request timed out. Distinct from a reply that rejected the batch,
   * because one is worth retrying unchanged and the other is not. */
  transportFailure?: boolean;
}

/** How long to wait for the server to answer. Generous on purpose: a platform
 * hosted on an instance that sleeps when idle can take most of a minute to wake,
 * and a facility that gets "could not connect" while the server is merely
 * starting up will conclude the platform is down. */
const SEND_TIMEOUT_MS = 120_000;

/**
 * What went wrong, in words a laboratory can act on.
 *
 * Node reports a transport failure as a terse cause code on a generic
 * `TypeError: fetch failed`, which tells a microbiologist nothing. Each of these
 * has a different remedy, so each is named.
 */
export function describeTransportFailure(error: unknown, apiUrl: string): string {
  const cause = (error as { cause?: { code?: string } } | undefined)?.cause;
  const code = cause?.code ?? (error as { code?: string } | undefined)?.code ?? "";
  const name = (error as { name?: string } | undefined)?.name ?? "";

  if (name === "TimeoutError" || name === "AbortError" || code === "UND_ERR_HEADERS_TIMEOUT") {
    return `The platform at ${apiUrl} did not answer within two minutes. It may be starting up — wait a moment and send again.`;
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return `Could not look up ${apiUrl}. Check the server address in Settings and this computer's internet connection.`;
  }
  if (code === "ECONNREFUSED") {
    return `${apiUrl} refused the connection. The platform may be stopped, or the address in Settings may be wrong.`;
  }
  if (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET") {
    return `The connection to ${apiUrl} was cut off while the batch was being sent. Nothing was recorded; send again.`;
  }
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") {
    return `Could not reach ${apiUrl} — the connection timed out. Check this computer's internet connection or firewall.`;
  }
  if (code.startsWith("CERT_") || code === "SELF_SIGNED_CERT_IN_CHAIN" || code === "DEPTH_ZERO_SELF_SIGNED_CERT") {
    return `The security certificate presented by ${apiUrl} could not be verified. Ask your IT department whether a proxy is intercepting the connection.`;
  }

  const detail = error instanceof Error ? error.message : String(error);
  return `Could not send to ${apiUrl}: ${detail}${code ? ` (${code})` : ""}`;
}

/** The only function in the uploader that touches the network. */
export async function transmit(
  apiUrl: string,
  accessToken: string,
  batch: BuiltBatch,
): Promise<TransmitResult> {
  // Attempted twice. A platform on an instance that sleeps when idle refuses or
  // drops the first request of the day while it wakes, and a facility should not
  // have to know that to get its data in. Only a transport failure is retried:
  // a reply that rejected the batch would reject it again.
  //
  // Safe because delivery is at-least-once and the server knows it. A transport
  // failure does not prove the batch was not committed — the reply may simply
  // have been lost — so the server treats a repeat of a batch whose data it
  // retained as the same submission and returns that batch's own outcome,
  // keyed on this checksum. Without that, a retry would be read as a 100%
  // duplicate upload and parked for review that nobody needs to do.
  let failure: TransmitResult | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await attemptTransmit(apiUrl, accessToken, batch);
    if (!result.transportFailure) return result;
    failure = result;
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
  return failure!;
}

async function attemptTransmit(
  apiUrl: string,
  accessToken: string,
  batch: BuiltBatch,
): Promise<TransmitResult> {
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/api/v1/ingestion/batches`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-amrss-checksum": batch.checksum,
        authorization: `Bearer ${accessToken}`,
      },
      body: new Uint8Array(batch.body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (error) {
    // The batch never left, or never arrived. Reported rather than thrown: a
    // thrown error here used to escape the send handler entirely, which left no
    // entry in the upload log, no message on screen, and a facility with no way
    // to tell a failed upload from one it had never attempted.
    return {
      ok: false,
      status: 0,
      message: describeTransportFailure(error, apiUrl),
      findings: [],
      transportFailure: true,
    };
  }

  const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;

  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      message:
        typeof parsed.detail === "string"
          ? parsed.detail
          : `Upload failed with status ${response.status}.`,
      findings: [],
    };
  }

  return {
    ok: true,
    status: response.status,
    batchId: parsed.batch_id as string | undefined,
    batchStatus: parsed.status as string | undefined,
    message: (parsed.message as string) ?? "Upload complete.",
    findings: (parsed.findings ?? []) as TransmitResult["findings"],
  };
}
