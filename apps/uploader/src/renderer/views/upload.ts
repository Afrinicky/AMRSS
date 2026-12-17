/**
 * Upload — the one screen where data leaves the building.
 *
 * Two things are stated plainly here every time, because they are what a
 * facility is agreeing to. First, what is in the batch: counts, coverage,
 * checksum, nothing else. Second, what is *not* in it: no name, no hospital
 * number, no date of birth, no ward. The record that travels is assembled field
 * by field from an allow-list, so an identifier has nowhere to go — and pressing
 * send is the facility's consent to contribute what is listed.
 */

import { api, type UploadLogEntry } from "../api.js";
import type { ViewContext } from "../app.js";
import {
  badge,
  button,
  bytes,
  card,
  count,
  dateTime,
  definitionList,
  el,
  notice,
  relativeTime,
  table,
  toast,
} from "../ui.js";

/**
 * The outcome of the last send, kept outside the render.
 *
 * Sending ends with a refresh, and a refresh redraws the screen — which threw
 * the result away the instant it appeared. A laboratory saw a message flash and
 * vanish, and the one time that matters most is when the message was the reason
 * the upload was refused.
 */
let lastOutcome: { tone: "ok" | "warn" | "bad"; message: string; findings: string[] } | null = null;

/**
 * How the first prepare on a long history reports itself.
 *
 * A linkage key is memory-hard by design, and a laboratory with years of
 * records has thousands of patients to derive one for. That work happens off
 * the thread that draws this window, so nothing freezes — but minutes of a
 * screen saying only "Preparing…" is its own kind of broken. Showing the count
 * makes the wait a wait rather than a fault. It is shown once in a
 * laboratory's life: the keys are kept, so later batches derive only the
 * patients they have newly seen.
 *
 * Subscribed at module level, like the outcome above, because a subscription
 * taken out per render would leave one behind on every visit to this screen.
 */
let liveProgressHost: HTMLElement | null = null;
let progress: { done: number; total: number } | null = null;

function drawProgress(): void {
  const host = liveProgressHost;
  if (!host) return;
  if (!progress || progress.total === 0 || progress.done >= progress.total) {
    host.replaceChildren();
    return;
  }
  host.replaceChildren(
    notice(
      "info",
      `Deriving linkage keys for patients not seen before: ${count(progress.done)} of `
        + `${count(progress.total)}. Each one is kept, so the next batch will be quick.`,
    ),
  );
}

api.onPrepareProgress((next) => {
  progress = next;
  drawProgress();
});

export async function renderUpload(host: HTMLElement, context: ViewContext): Promise<void> {
  const status = context.status;

  host.replaceChildren(
    el("div", {
      className: "page-head",
      children: [
        el("div", {
          children: [
            el("h2", { text: "Upload" }),
            el("p", {
              text: "Prepare a batch, review exactly what it contains, and send it to the surveillance platform.",
            }),
          ],
        }),
        el("div", {
          className: "page-actions",
          children: [
            button("Open web console", async () => {
              const result = await api.openWebConsole();
              toast(result.message, result.ok ? "ok" : "warn");
            }),
          ],
        }),
      ],
    }),
  );

  const gate = status.gate;
  host.append(
    card(
      "Status",
      undefined,
      definitionList([
        ["Facility", status.facility.code ?? "not set"],
        ["Server", status.apiUrl || "not set"],
        [
          "Connection",
          status.connectivity.online
            ? `online${status.connectivity.latencyMs ? ` · ${status.connectivity.latencyMs} ms` : ""}`
            : `offline — ${status.connectivity.detail}`,
        ],
        [
          "Signed in",
          status.session
            ? `${status.session.fullName} (${status.session.mode})`
            : "no",
        ],
        ["Schedule", status.schedule.description],
        [
          "Next automatic run",
          status.schedule.frequency === "on_entry" && status.schedule.mode === "automatic"
            ? "as soon as results are entered"
            : status.schedule.nextRunAt
              ? new Date(status.schedule.nextRunAt).toLocaleString()
              : "not scheduled",
        ],
        ["Last upload", relativeTime(status.lastSyncAt)],
        ["Waiting to upload", count(status.pending?.total ?? null)],
        ["Already on the platform", count(status.pending?.alreadySent ?? null)],
      ]),
      gate.allowed
        ? notice("ok", "Everything needed to send is in place.")
        : notice("warn", gate.reason ?? "Not ready to send."),
      gateAction(gate, context),
    ),
  );

  const summaryHost = el("div");
  const resultHost = el("div");
  const progressHost = el("div");
  const prepareButton = button("Prepare batch", () => refreshSummary(), "primary");
  liveProgressHost = progressHost;
  drawProgress();

  const drawOutcome = (): void => {
    if (!lastOutcome) {
      resultHost.replaceChildren();
      return;
    }
    resultHost.replaceChildren(notice(lastOutcome.tone, lastOutcome.message));
    if (lastOutcome.findings.length > 0) {
      const list = el("ul");
      for (const line of lastOutcome.findings) list.append(el("li", { text: line }));
      resultHost.append(list);
    }
  };

  const sendButton = button(
    "Confirm and send",
    async () => {
      sendButton.disabled = true;
      resultHost.replaceChildren(
        el("div", { className: "empty", text: "Sending. This can take a minute…" }),
      );

      try {
        const result = await api.sendUpload();
        lastOutcome = {
          tone: result.ok ? (result.batchStatus === "qc_hold" ? "warn" : "ok") : "bad",
          message: result.message,
          findings: (result.findings ?? []).map(
            (finding) => `${finding.severity.toUpperCase()} · ${finding.code}: ${finding.message}`,
          ),
        };
      } catch (error) {
        // The send screen is the last thing a facility sees before it assumes
        // the data is in. It must never fall silent here.
        lastOutcome = {
          tone: "bad",
          message: `The upload could not be completed: ${
            error instanceof Error ? error.message : String(error)
          }. Nothing was sent. Try again, and if it keeps failing report this message.`,
          findings: [],
        };
      } finally {
        // In a finally block because a dead button with no message was exactly
        // the symptom that made a failed upload look like a stuck application.
        sendButton.disabled = false;
        drawOutcome();
        await context.refresh();
      }
    },
    "primary",
    {
      disabled: true,
      title: "Press “Prepare batch” first, so you can see exactly what will be sent.",
    },
  );

  /**
   * Build the batch and show what is in it.
   *
   * Run on arrival, not only when a button is pressed. Preparing is local work —
   * nothing is transmitted by it — and leaving it until a button is pressed left
   * "Confirm and send" disabled underneath a card that said everything needed to
   * send was in place. A dead button with no stated reason is the one thing this
   * screen cannot afford.
   */
  const refreshSummary = async (): Promise<void> => {
    prepareButton.disabled = true;
    summaryHost.replaceChildren(el("div", { className: "empty", text: "Preparing…" }));
    let prepared;
    try {
      prepared = await api.prepareUpload();
    } finally {
      prepareButton.disabled = false;
    }

    if (!prepared.ok || !prepared.summary) {
      summaryHost.replaceChildren(
        notice("warn", prepared.message ?? "There is nothing new to send."),
      );
      sendButton.disabled = true;
      return;
    }

    const summary = prepared.summary;
    summaryHost.replaceChildren(
      definitionList([
        ["Isolates to send", count(summary.isolateCount)],
        // Shown only when there are some: an amendment replaces a figure the
        // platform has already published, which is a different act from
        // adding one, and a line reading "0" on every upload is a line
        // nobody reads.
        ...(summary.amendedCount > 0
          ? ([
              ["Of those, corrections to results already sent", count(summary.amendedCount)],
            ] as Array<[string, string]>)
          : []),
        ["Already accepted, skipped", count(summary.skippedAsAlreadySent)],
        // Only shown when it held something back. A line reading "0" on every
        // upload trains people to stop reading the list.
        ...(summary.skippedBeforeHistoryStart > 0
          ? ([
              [
                "Before your history start, not sent",
                count(summary.skippedBeforeHistoryStart),
              ],
            ] as Array<[string, string]>)
          : []),
        ["Coverage period", `${summary.coverageStart} – ${summary.coverageEnd}`],
        ["Distinct organisms", count(summary.organismCount)],
        ["Susceptibility results", count(summary.resultCount)],
        ["QC attestation", summary.qcStatus],
        ["Compressed size", bytes(summary.compressedBytes)],
        ["Checksum", prepared.checksum ?? "—"],
      ]),
      ...(summary.amendedCount > 0
        ? [
            notice(
              "warn",
              `${summary.amendedCount.toLocaleString()} of these results have changed since this ` +
                "facility sent them. Sending replaces what the platform holds; the version it " +
                "replaces is retained there and the correction is recorded against this batch.",
            ),
          ]
        : []),
      notice(
        "info",
        "This batch contains no patient names, hospital numbers, dates of birth, wards or free-text comments. Each isolate carries an irreversible linkage key derived from a salt that never leaves this computer, so repeat isolates from one patient can be recognised without the patient being identifiable. Sending confirms your facility's agreement to contribute this de-identified data.",
      ),
    );

    sendButton.disabled = !prepared.gate.allowed;
    sendButton.title = prepared.gate.allowed ? "" : (prepared.gate.reason ?? "");
    if (!prepared.gate.allowed) {
      summaryHost.append(
        notice("warn", prepared.gate.reason ?? "Not ready to send."),
        gateAction(prepared.gate, context) ?? el("span"),
      );
    }
  };

  host.append(
    card(
      "Prepare and review",
      "Only records that are not yet accepted and that passed validation are included. Nothing is transmitted until you confirm.",
      prepareButton,
      progressHost,
      summaryHost,
      sendButton,
      resultHost,
    ),
  );

  drawOutcome();

  // Deliberately not prepared on arrival. The derivation no longer blocks the
  // window, but on a laboratory's first prepare it is still real work, and
  // spending it because somebody opened a screen to read it is not a trade
  // worth making. The button above says plainly that it comes first.

  await appendRecentAttempts(host, context);

  if (!status.logIntegrity.valid) {
    host.append(
      notice(
        "bad",
        `The local upload log has been altered at entry ${status.logIntegrity.firstBrokenIndex + 1}. Report this to your regional Platform Administrator.`,
      ),
    );
  }
}

/**
 * The last few attempts, successful or not.
 *
 * A facility that presses send and sees nothing happen has no way to tell a
 * failed upload from one that never left, and "Last upload: never" is true of
 * both. Every attempt is recorded locally, so the record is shown here — on the
 * screen that made it — and not only in Upload history.
 */
async function appendRecentAttempts(host: HTMLElement, context: ViewContext): Promise<void> {
  const settings = await api.settings();
  const recent = [...settings.log].reverse().slice(0, 5);
  if (recent.length === 0) return;

  host.append(
    card(
      "Recent attempts",
      "What this computer has sent, and what the platform said.",
      table<UploadLogEntry>(
        [
          { label: "When", value: (entry) => dateTime(entry.timestamp) },
          { label: "Records", value: (entry) => count(entry.recordCount), numeric: true },
          { label: "Outcome", value: (entry) => outcomeBadge(entry.status) },
          { label: "Detail", value: (entry) => entry.message },
        ],
        recent,
      ),
      recent.some((entry) => entry.status === "failed")
        ? button("Open upload history", () => context.navigate("history"))
        : null,
    ),
  );
}

function outcomeBadge(status: string): HTMLElement {
  if (status === "failed") return badge("bad", "Not sent");
  if (status === "qc_hold") return badge("warn", "Held for review");
  if (status === "rejected") return badge("bad", "Rejected");
  return badge("ok", status === "accepted" ? "Accepted" : status);
}

/**
 * The way out of a refusal.
 *
 * Both reasons this screen refuses most often are dealt with on one other
 * screen, and a message that names a screen without offering to open it leaves
 * the reader hunting through a menu for it.
 */
function gateAction(
  gate: { allowed: boolean; code: string },
  context: ViewContext,
): HTMLElement | null {
  if (gate.allowed) return null;
  if (gate.code !== "blocking_findings" && gate.code !== "not_approved") return null;
  return button(
    gate.code === "blocking_findings" ? "Open Validation and fix them" : "Open Validation and approve",
    () => context.navigate("validation"),
    "primary",
  );
}
