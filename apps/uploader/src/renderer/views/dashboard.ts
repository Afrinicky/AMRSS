/**
 * Home: is this laboratory's data going up, what needs a person, and what the
 * data says.
 *
 * The first answer is the reason the application exists, so it is the one
 * loud thing on the screen. Everything below it is computed on this machine
 * from the WHONET file as it stands — the same arithmetic the platform applies
 * to the same records, first isolate per patient per organism, percentages
 * over interpretable results only.
 */

import { api, type Status } from "../api.js";
import type { ViewContext } from "../app.js";
import { ICONS } from "../nav.js";
import {
  barList,
  button,
  card,
  count,
  donut,
  el,
  empty,
  icon,
  lineChart,
  notice,
  pageHead,
  percent,
  relativeTime,
  stat,
  statRow,
  table,
  tally,
  toast,
} from "../ui.js";
import { setSettingsPanel } from "./settings.js";

export async function renderDashboard(host: HTMLElement, context: ViewContext): Promise<void> {
  const status = context.status;
  host.replaceChildren(
    pageHead(
      "Home",
      button("Reload WHONET", async () => {
        await api.reload();
        await context.refresh();
        toast("Reloaded from WHONET.");
      }),
      button("Download analysis", async () => {
        const result = await api.exportAnalytics({});
        toast(result.message, result.ok ? "ok" : "warn");
      }),
    ),
  );

  if (!status.setupComplete) {
    context.navigate("setup");
    return;
  }

  host.append(hero(status, context));

  const todo = attention(status, context);
  if (todo) host.append(todo);

  if (status.workspace.problem) {
    host.append(notice("bad", status.workspace.problem));
    return;
  }

  const loading = el("div", { className: "empty", text: "Reading your data…" });
  host.append(loading);
  const overview = await api.overview({});
  loading.remove();
  const summary = overview.summary;

  host.append(
    el("h3", { className: "section-title", text: "Your laboratory" }),
    statRow(
      stat("Isolates", count(summary.isolates), `${count(summary.patients)} patients`),
      stat("Organisms", count(summary.organisms), `${count(summary.antibiotics)} antimicrobials tested`),
      stat("Resistant", percent(summary.resistantPercent), `of ${count(summary.interpretable)} results`),
      stat(
        "Period",
        summary.coverageStart ? `${shortDate(summary.coverageStart)} – ${shortDate(summary.coverageEnd)}` : "—",
      ),
    ),
  );

  host.append(
    el("div", {
      className: "grid-2",
      children: [
        card(
          "Most frequent organisms",
          undefined,
          barList(
            summary.topOrganisms.map((row) => ({ label: row.label, count: row.count, percent: row.percent })),
          ),
        ),
        card(
          "Sites of infection",
          undefined,
          donut(
            summary.topSites.slice(0, 6).map((row) => ({ label: row.label, value: row.count })),
            `${count(summary.isolates)}`,
          ),
        ),
      ],
    }),
    card(
      "Isolates by month",
      undefined,
      summary.monthlyVolume.length > 1
        ? lineChart(
            [
              {
                name: "Isolates",
                points: summary.monthlyVolume.map((point) => ({ label: point.bucket, value: point.isolates })),
              },
              {
                name: "Patients",
                points: summary.monthlyVolume.map((point) => ({ label: point.bucket, value: point.patients })),
                color: "var(--series-4)",
              },
            ],
            { height: 220 },
          )
        : empty("Two months of results are needed to draw this."),
    ),
    card(
      "Resistance markers",
      "Screening indicators. Confirm in the laboratory before reporting a phenotype.",
      table(
        [
          { label: "Marker", value: (row) => row.label },
          { label: "Isolates", value: (row) => count(row.isolates), numeric: true },
          { label: "Of tested", value: (row) => count(row.eligible), numeric: true },
          { label: "%", value: (row) => percent(row.percent), numeric: true },
        ],
        summary.phenotypes.filter((row) => row.eligible > 0),
        "No isolate was tested against the agents these markers need.",
      ),
    ),
  );
}

function shortDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

/**
 * The answer to "is my data going up?".
 *
 * One state, said in a few words, with the one action that state calls for.
 * The figures under it are the four a laboratory asks about: how many are
 * waiting, how many went today, when the last one went, and how many are in
 * WHONET altogether.
 */
function hero(status: Status, context: ViewContext): HTMLElement {
  const online = status.connectivity.online && status.session?.mode === "online";
  const waiting = status.pending?.total ?? 0;
  const automatic = status.schedule.mode === "automatic";
  const minutes = status.schedule.quietMinutes;
  const quiet = minutes === 1 ? "a minute" : `${minutes} minutes`;

  let tone: "ok" | "warn" | "bad" | "working" = "ok";
  let label: string;
  let title: string;
  let detail: string;

  if (!online) {
    tone = "bad";
    label = "Offline";
    title = "Working offline";
    detail = waiting > 0
      ? `${tally(waiting, "result")} will upload when the connection returns.`
      : "New results will upload when the connection returns.";
  } else if (status.automation.running) {
    tone = "working";
    label = "Uploading";
    title = "Uploading now";
    detail = `Sending ${tally(waiting, "result")} to the AMRSS platform.`;
  } else if (waiting === 0) {
    label = automatic ? "Automatic upload on" : "Up to date";
    title = "Everything is uploaded";
    detail = automatic
      ? `New results upload ${quiet} after WHONET goes quiet.`
      : "New results wait here until someone uploads them.";
  } else if (!status.gate.allowed && status.gate.code !== "nothing_to_send") {
    tone = "warn";
    label = "Waiting for you";
    title = `${tally(waiting, "result")} waiting`;
    detail = status.gate.reason ?? "Something needs attention before these can upload.";
  } else if (automatic) {
    tone = "working";
    label = "Automatic upload on";
    title = `${tally(waiting, "result")} waiting`;
    detail = `They upload ${quiet} after WHONET goes quiet.`;
  } else {
    tone = "warn";
    label = "Manual upload";
    title = `${tally(waiting, "result")} ready to upload`;
    detail = "Uploads are set to manual.";
  }

  const actions: HTMLElement[] = [];
  if (online && waiting > 0 && status.gate.allowed && !status.automation.running) {
    const upload = button(
      "Upload now",
      async () => {
        upload.disabled = true;
        upload.textContent = "Uploading…";
        try {
          const result = await api.sendUpload();
          toast(result.message, result.ok ? (result.batchStatus === "qc_hold" ? "warn" : "ok") : "bad");
        } finally {
          await context.refresh();
        }
      },
      "primary",
    );
    actions.push(upload);
  }
  actions.push(button("Live upload", () => void api.liveOpen()));

  // The platform's own count, the one the website shows: not what this
  // computer sent, which a batch held for review or a correction waiting
  // beside the figure it replaces would make a different number.
  const standing = status.platformStanding;
  const held = standing ? standing.heldNew + standing.heldCorrections : 0;
  const isolates = status.workspace.isolates;

  const figure = (labelText: string, value: string, hint?: string, text = false): HTMLElement =>
    el("div", {
      className: "hero-figure",
      children: [
        el("div", { className: "label", text: labelText }),
        el("div", { className: `value${text ? " text" : ""}`, text: value }),
        hint ? el("div", { className: "hint", text: hint }) : null,
      ],
    });

  return el("section", {
    className: "hero",
    attrs: { "aria-live": "polite" },
    children: [
      el("div", {
        className: "hero-top",
        children: [
          el("div", {
            children: [
              el("div", {
                className: `hero-state ${tone}`,
                children: [el("span", { className: "dot" }), el("span", { text: label })],
              }),
              el("h2", { text: title }),
              el("p", { className: "hero-detail", text: detail }),
            ],
          }),
          el("div", { className: "hero-actions", children: actions }),
        ],
      }),
      el("div", {
        className: "hero-figures",
        children: [
          figure("Waiting", count(waiting)),
          figure(
            "On the platform",
            standing ? count(standing.inFigures) : "—",
            standing
              ? held > 0
                ? `${count(held)} held for review`
                : `Read ${relativeTime(standing.readAt)}`
              : online
                ? "Not read yet"
                : "Offline",
          ),
          figure("Last upload", status.lastSyncAt ? relativeTime(status.lastSyncAt) : "Not yet", undefined, true),
          figure(
            "In WHONET",
            count(isolates?.isolates ?? status.workspace.recordCount),
            isolates && isolates.repeatedRows > 0
              ? `${tally(isolates.repeatedRows, "repeated row")} counted once`
              : (status.facility.code ?? undefined),
          ),
        ],
      }),
    ],
  });
}

/**
 * What needs a person, and only that.
 *
 * Each line says what is wrong in a few words and offers the one button that
 * fixes it. A laboratory with nothing here has nothing to do.
 */
function attention(status: Status, context: ViewContext): HTMLElement | null {
  const items: HTMLElement[] = [];
  const item = (
    tone: "bad" | "warn",
    glyph: string,
    title: string,
    sub: string,
    action: string,
    go: () => void,
  ): void => {
    items.push(
      el("div", {
        className: "todo-item",
        children: [
          el("div", { className: `todo-icon ${tone}`, children: [icon(ICONS[glyph]!, 20)] }),
          el("div", {
            className: "todo-text",
            children: [el("div", { className: "todo-title", text: title }), el("div", { className: "todo-sub", text: sub })],
          }),
          button(action, go),
        ],
      }),
    );
  };

  const blocked = status.workspace.validation?.blockedRowKeys.length ?? 0;
  if (blocked > 0) {
    item(
      "bad",
      "alert",
      `${tally(blocked, "record")} ${blocked === 1 ? "needs" : "need"} fixing`,
      "Kept on this computer until fixed. Everything else uploads.",
      "Fix records",
      () => context.navigate("validation"),
    );
  }
  const standing = status.platformStanding;
  const held = standing ? standing.heldNew + standing.heldCorrections : 0;
  const reviewer = status.session?.permissions.includes("batch:review") ?? false;
  if (held > 0) {
    item(
      "warn",
      "seal",
      `${tally(held, "result")} held for review on the platform`,
      "Not in the platform's figures until a Regional AMR administrator accepts them.",
      reviewer ? "Open Submissions" : "Open Uploads",
      () => context.navigate(reviewer ? "submissions" : "upload"),
    );
  }
  const conflicting = status.workspace.isolates?.conflicting ?? 0;
  if (conflicting > 0) {
    item(
      "warn",
      "rows",
      `${tally(conflicting, "isolate")} in WHONET twice, with different results`,
      "One copy is uploaded. Correct or delete the other in WHONET.",
      "Show them",
      () => context.navigate("validation"),
    );
  }
  if (!status.mapping.complete) {
    item(
      "bad",
      "file",
      "A required WHONET column is not mapped",
      status.mapping.problems.map((problem) => problem.label).join(", "),
      "Map columns",
      () => {
        setSettingsPanel("mapping");
        context.navigate("settings");
      },
    );
  }
  if (status.mappingAttention > 0) {
    item(
      "warn",
      "link",
      `${tally(status.mappingAttention, "code")} to map`,
      "Results using them wait until each is matched.",
      "Map codes",
      () => {
        setSettingsPanel("mapping");
        context.navigate("settings");
      },
    );
  }
  const attempt = status.automation.lastAttempt;
  if (attempt && !attempt.ok && attempt.code !== "nothing_to_send" && attempt.code !== "offline") {
    item(
      "warn",
      "upload",
      "The last automatic upload was held back",
      attempt.message,
      "Open Uploads",
      () => context.navigate("upload"),
    );
  }
  if (!status.workspace.breakpoints.loaded) {
    item(
      "warn",
      "table",
      "No breakpoint table",
      "Results cannot be read as S, I or R until one is loaded.",
      "Open Breakpoints",
      () => context.navigate("breakpoints"),
    );
  }
  if (!status.logIntegrity.valid) {
    item(
      "bad",
      "seal",
      "The upload log has been altered",
      `Entry ${status.logIntegrity.firstBrokenIndex + 1} does not match. Report this to your AMR administrator.`,
      "Open Uploads",
      () => context.navigate("upload"),
    );
  }

  if (items.length === 0) return null;
  return el("section", {
    className: "todo",
    children: [el("div", { className: "todo-head", text: "Needs your attention" }), ...items],
  });
}
