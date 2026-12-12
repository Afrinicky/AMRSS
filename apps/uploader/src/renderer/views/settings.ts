/**
 * Settings — and, on a new installation, setup.
 *
 * Setup is deliberately short and happens once: name the facility, name the
 * server, point at the WHONET file. After that, uploading is a button, because
 * the file never moves and the software follows it.
 *
 * The panels below are in the order a facility meets them: what this laboratory
 * is, where its data comes from, when it sends, how it behaves, and what it
 * interprets against.
 */

import { api, type BreakpointTableRow, type Settings, type WhonetSource } from "../api.js";
import type { ViewContext } from "../app.js";
import { mappingScreen } from "./mapping.js";
import {
  badge,
  button,
  card,
  checkbox,
  count,
  definitionList,
  el,
  modal,
  notice,
  relativeTime,
  select,
  subtabs,
  table,
  tally,
  textInput,
  toast,
} from "../ui.js";

let panel = "facility";

export async function renderSettings(host: HTMLElement, context: ViewContext): Promise<void> {
  const settings = await api.settings();

  host.replaceChildren(
    el("div", {
      className: "page-head",
      children: [
        el("div", {
          children: [
            el("h2", { text: "Settings" }),
            el("p", {
              text: "Everything this uploader needs to know about your laboratory, in one place.",
            }),
          ],
        }),
        el("div", {
          className: "page-actions",
          children: [
            button("Open data folder", async () => {
              const result = await api.openStateFolder();
              toast(result.message, result.ok ? "ok" : "warn");
            }),
          ],
        }),
      ],
    }),
  );

  if (!context.status.setupComplete) {
    host.append(
      notice(
        "info",
        "Setup is not finished. Enter your facility code, then choose your WHONET database — those two steps are the whole setup, and you only do them once.",
      ),
    );
  }

  const body = el("div");
  host.append(
    subtabs(
      [
        { value: "facility", label: "Facility" },
        { value: "whonet", label: "WHONET data" },
        { value: "schedule", label: "Upload schedule" },
        { value: "behaviour", label: "Alerts & analysis" },
        { value: "breakpoints", label: "Breakpoints" },
        { value: "mapping", label: "Code mapping" },
        { value: "connection", label: "Connection (IT)" },
        { value: "about", label: "About" },
      ],
      panel,
      (value) => {
        panel = value;
        void renderSettings(host, context);
      },
    ),
    body,
  );

  const panels: Record<string, () => Promise<HTMLElement> | HTMLElement> = {
    facility: () => facilityPanel(settings, context),
    whonet: () =>
      el("div", {
        children: [whonetPanel(settings, context), historyPanel(settings, context)],
      }),
    schedule: () => schedulePanel(settings, context),
    behaviour: () =>
      el("div", {
        children: [behaviourPanel(settings, context), backgroundPanel(settings, context)],
      }),
    breakpoints: () => breakpointsPanel(settings, context),
    mapping: () => mappingPanel(context),
    connection: () => connectionPanel(settings, context),
    about: () => aboutPanel(settings, context),
  };

  body.append(await (panels[panel] ?? panels.facility)!());
}

/**
 * Who this laboratory is, and who gets to say so.
 *
 * Once an account scoped to a facility has signed in, both of these come from
 * the platform and neither is typed here. That is not tidiness: a free text box
 * for the facility code is how an enrollment code
 * (`AMRSS-XXXXX-XXXXX-XXXXX`) came to sit in it, and every batch this computer
 * sent was then refused, because the code on the batch was not the code the
 * account is scoped to. The platform now sends its own answer at every sign-in
 * and the uploader takes it, so the box has nothing left to do.
 *
 * The name is corrected through the Facility register, where it is proposed and
 * an administrator rules on it — a laboratory's name is shared with the map,
 * the regional tables and every report, so one laboratory renaming itself at a
 * keyboard is not the right shape for it.
 *
 * Before that first sign-in the boxes are still typed in, because a machine
 * being installed has no platform answer to take yet.
 */
function facilityPanel(settings: Settings, context: ViewContext): HTMLElement {
  const enrolled = context.status.session?.facilityId != null;

  if (enrolled) {
    return card(
      "Your facility",
      "Held by the platform, and taken from it at every sign-in.",
      definitionList([
        ["Facility code", settings.facilityCode ?? "—"],
        ["Facility name", settings.facilityName ?? "—"],
      ]),
      el("p", {
        className: "small muted",
        text: "The facility code identifies this laboratory on every batch it has ever sent, so "
          + "it is issued by the programme and is not typed here. The name and the contact details "
          + "are corrected through the Facility register, where an administrator approves the "
          + "change before it takes effect.",
      }),
      button("Open Facility register", () => context.navigate("facility")),
      el("p", {
        className: "small muted",
        text: "Server addresses live under Connection (IT) — they are set once when this computer "
          + "is installed and do not need changing here.",
      }),
    );
  }

  const code = textInput(settings.facilityCode, { placeholder: "e.g. SECH-01" });
  const name = textInput(settings.facilityName, {
    placeholder: "e.g. Suntreso Government Hospital",
  });

  return card(
    "Your facility",
    "How this laboratory is identified on the surveillance platform. Your regional administrator "
      + "issues the code when the facility is enrolled; a batch declaring a different one is "
      + "refused. Both are replaced by the platform's own answer at the first sign-in.",
    el("div", {
      className: "inline-fields",
      children: [
        el("div", { className: "field", children: [el("label", { text: "Facility code" }), code] }),
        el("div", { className: "field", children: [el("label", { text: "Facility name" }), name] }),
      ],
    }),
    notice(
      "info",
      "Not the enrollment code. The enrollment code is the long one with dashes that points this "
        + "computer at the right server; the facility code is the short one the programme issues, "
        + "and it is what every batch carries.",
    ),
    button(
      "Save",
      async () => {
        await api.saveSettings({
          facilityCode: code.value.trim() || null,
          facilityName: name.value.trim() || null,
        });
        await context.refresh();
        toast("Saved.");
      },
      "primary",
    ),
    el("p", {
      className: "small muted",
      text: "Server addresses live under Connection (IT) — they are set once when this computer "
        + "is installed and do not need changing here.",
    }),
  );
}

/**
 * The files this laboratory contributes from, and what each one holds.
 *
 * A year that opened shows its isolate count and the dates it covers, so a
 * laboratory can see at a glance that its 2025 file is contributing 2025 and
 * not, say, a copy of 2026. A year that did not open says why, in the same
 * list, rather than disappearing — a file silently contributing nothing is the
 * failure this whole screen exists to make impossible.
 */
function whonetFileTable(sources: WhonetSource[], context: ViewContext): HTMLElement {
  if (sources.length === 0) {
    return notice(
      "info",
      "No WHONET file has been chosen yet. Choose one file, or select several at once if this laboratory keeps a file per year.",
    );
  }

  // The first file is the primary: the column mapping was read from it, and it
  // is the one every correction is keyed against. It cannot be dropped without
  // re-keying the rest, so it has no Remove.
  const primary = sources[0]?.path;

  return table<WhonetSource>(
    [
      {
        label: "File",
        value: (source) =>
          el("div", {
            children: [
              el("div", { text: source.label }),
              el("div", { className: "small muted", text: source.path }),
            ],
          }),
      },
      {
        label: "Covers",
        value: (source) =>
          source.earliest && source.latest
            ? `${source.earliest} – ${source.latest}`
            : source.problem
              ? "—"
              : "no dated isolates",
      },
      { label: "Isolates", numeric: true, value: (source) => (source.problem ? "—" : count(source.recordCount)) },
      {
        label: "",
        value: (source) =>
          source.problem
            ? notice("bad", source.problem)
            : source.path === primary && sources.length > 1
              ? badge("", "primary")
              : button("Remove", async () => {
                  const outcome = await api.removeWhonetFile({ path: source.path });
                  if (!outcome.ok) {
                    toast(outcome.message ?? "That file could not be removed.", "warn");
                    return;
                  }
                  await context.refresh();
                  toast(`${source.label} is no longer contributed.`);
                }),
      },
    ],
    sources,
  );
}

/**
 * How far back this facility contributes.
 *
 * The default is everything the files hold, and that is the right default: a
 * laboratory enrolling with three years of WHONET gives surveillance a
 * baseline it can never buy later, and the first upload is the only cheap
 * moment to establish one. But it is the facility's data, so the facility can
 * name a date instead — because the programme began then, or because it will
 * not stand behind what was recorded before.
 *
 * This governs only what leaves the building. Every isolate in the files stays
 * visible in the grid, the validation queue and this laboratory's own
 * analysis.
 */
function historyPanel(settings: Settings, context: ViewContext): HTMLElement {
  const from = textInput(settings.history.from, { type: "date" });

  return card(
    "History contributed",
    "How much of your WHONET history this laboratory sends. Your own screens always show everything in your files; this is only what is contributed to surveillance.",
    el("div", {
      className: "field",
      children: [
        select(
          [
            { value: "all", label: "Everything in the files" },
            { value: "from", label: "Only specimens on or after a date" },
          ],
          settings.history.mode,
          async (mode) => {
            await api.saveSettings({
              history: {
                mode: mode as "all" | "from",
                from: mode === "from" ? from.value || null : null,
              },
            });
            await context.refresh();
            toast("Saved.");
          },
        ),
        el("div", {
          className: "help",
          text: "Chosen once, when this laboratory enrols. The first upload then carries everything agreed, however many years back it reaches.",
        }),
      ],
    }),
    settings.history.mode === "from"
      ? el("div", {
          className: "field",
          children: [
            el("label", { text: "Contribute specimens dated on or after" }),
            from,
            button(
              "Save date",
              async () => {
                if (!from.value) {
                  toast("Choose a date, or switch back to everything in the files.", "warn");
                  return;
                }
                await api.saveSettings({ history: { mode: "from", from: from.value } });
                await context.refresh();
                toast("Saved.");
              },
              "primary",
            ),
          ],
        })
      : null,
  );
}

function whonetPanel(settings: Settings, context: ViewContext): HTMLElement {
  const status = context.status;
  const detection = el("div");

  const configVersion = textInput(settings.whonetConfigVersion, {
    placeholder: "e.g. GLASS-GH-2026",
  });
  const standard = textInput(settings.astBreakpointStandard, { placeholder: "e.g. CLSI M100 Ed35" });

  const chosenAlready = settings.whonetDatabasePaths.length > 0;

  return card(
    "WHONET data",
    "Point this at your WHONET data once. It stays pointed there: every time WHONET records a result, this software sees it. WHONET usually keeps a data file for each year — add every year this laboratory should contribute, and they are read together as one body of data.",
    // A header the programme has made compulsory since this laboratory last
    // mapped its columns stops uploads, so it is said here rather than left
    // to be discovered as a refusal.
    status.mapping.complete
      ? null
      : notice(
          "bad",
          `Uploads are held until the mapping is completed: ${status.mapping.problems
            .map((problem) => problem.label)
            .join(", ")}. Review the mapping below.`,
        ),
    whonetFileTable(status.workspace.sources, context),
    definitionList([
      ["Last read", relativeTime(status.workspace.readAt)],
      ["Isolates loaded", count(status.workspace.recordCount)],
      [
        "Rows held out",
        `${count(status.workspace.excludedCount)} (no organism isolated, no susceptibility results, or held out by you)`,
      ],
    ]),
    detection,
    el("div", {
      className: "toolbar",
      children: [
        button(
          chosenAlready ? "Add another year" : "Choose WHONET file",
          async () => {
            const chosen = await api.chooseWhonetFile();
            if (!chosen) return;

            if (!chosen.detection || !chosen.detection.table) {
              detection.replaceChildren(
                notice(
                  "bad",
                  chosen.error
                    ? `That file could not be opened: ${chosen.error}`
                    : "No table of isolates could be found in this file. Contact your Regional AMR administrator rather than proceeding with a partial mapping.",
                ),
              );
              return;
            }

            const found = chosen.detection;
            const registry = await api.dataHeaders({ refresh: true });
            // The headers may have moved since the file was opened; the
            // programme's list is the one the screen is drawn from.
            if (registry.headers.length > 0) found.headers = registry.headers;

            const confirm = button(
              chosen.paths.length > 1
                ? `Use these ${chosen.paths.length} files`
                : chosenAlready
                  ? "Add this file"
                  : "Use this file",
              async () => {
                const result = await api.confirmWhonetFile({
                  path: chosen.path,
                  paths: chosen.paths,
                  mapping: screen.mapping(),
                  table: found.table!,
                  availableColumns: found.availableColumns,
                  // Adding rather than replacing keeps the file already in
                  // use first, and the corrections attached to its rows.
                  add: chosenAlready,
                });
                if (!result.ok) {
                  toast(result.message, "bad");
                  return;
                }
                detection.replaceChildren();
                await context.refresh();
                toast(
                  chosen.paths.length > 1
                    ? `${chosen.paths.length} WHONET files confirmed. The uploader now reads them together.`
                    : "WHONET file confirmed. The uploader now follows it.",
                );
              },
              "primary",
            );

            const screen = mappingScreen(found, {
              source: registry.source,
              onValidity: (problems) => {
                const blocking = problems.filter((problem) => problem.reason !== "duplicate");
                confirm.disabled = blocking.length > 0;
              },
            });

            const parts: Array<Node | null> = [
              notice(
                "ok",
                `Read ${tally(found.recordCount, "row")} and ${tally(
                  found.agentColumns.length,
                  "antimicrobial column",
                )} from table "${found.table}".`,
              ),
              definitionList([
                [chosen.paths.length > 1 ? "Files" : "File", chosen.paths.join("\n")],
                ["Columns in this file", String(found.availableColumns.length)],
              ]),
              el("p", {
                className: "small muted",
                text: "Check each row. A compulsory header must carry one of your columns before this file can be used.",
              }),
              screen.node,
              found.identifyingColumnsPresent.length > 0
                ? notice(
                    "info",
                    `This file contains identifying columns (${found.identifyingColumnsPresent.join(", ")}). They are read on this computer to compute the patient linkage key and to show you your own grid. They are never transmitted.`,
                  )
                : null,
              confirm,
            ];
            detection.replaceChildren(...parts.filter((part): part is Node => part !== null));
          },
        ),
        chosenAlready
          ? button("Review mapping", async () => {
              const review = await api.reviewMapping();
              if (!review.detection?.table) {
                detection.replaceChildren(
                  notice(
                    "bad",
                    review.error
                      ? `That file could not be opened: ${review.error}`
                      : "The file in use could not be read.",
                  ),
                );
                return;
              }
              const found = review.detection;
              const registry = await api.dataHeaders({ refresh: true });
              if (registry.headers.length > 0) found.headers = registry.headers;

              const save = button(
                "Save mapping",
                async () => {
                  const result = await api.confirmWhonetFile({
                    path: review.path!,
                    paths: status.workspace.sources.map((source) => source.path),
                    mapping: screen.mapping(),
                    table: found.table!,
                    availableColumns: found.availableColumns,
                  });
                  if (!result.ok) {
                    toast(result.message, "bad");
                    return;
                  }
                  detection.replaceChildren();
                  await context.refresh();
                  toast("Mapping saved.");
                },
                "primary",
              );

              const screen = mappingScreen(found, {
                source: registry.source,
                onValidity: (problems) => {
                  save.disabled = problems.some((problem) => problem.reason !== "duplicate");
                },
              });

              detection.replaceChildren(
                el("p", {
                  className: "small muted",
                  text: `Mapping ${found.availableColumns.length} columns in "${found.table}" onto the platform's headers.`,
                }),
                screen.node,
                save,
              );
            })
          : null,
        button("Reload now", async () => {
          await api.reload();
          await context.refresh();
          toast("Reloaded.");
        }),
      ],
    }),
    el("div", {
      className: "inline-fields",
      children: [
        el("div", {
          className: "field",
          children: [
            el("label", { text: "WHONET configuration version" }),
            configVersion,
            el("div", {
              className: "help",
              text: "Recorded with every batch so the platform knows which configuration produced it.",
            }),
          ],
        }),
        el("div", {
          className: "field",
          children: [
            el("label", { text: "AST breakpoint standard in use at the bench" }),
            standard,
          ],
        }),
      ],
    }),
    checkbox(
      "Include isolates that name an organism but have no susceptibility results",
      settings.includeUntestedIsolates,
      async (checked) => {
        await api.saveSettings({ includeUntestedIsolates: checked });
        await context.refresh();
        toast(
          checked
            ? "Untested isolates are now included."
            : "Untested isolates are held out, as are cultures with no organism.",
        );
      },
    ),
    button(
      "Save",
      async () => {
        await api.saveSettings({
          whonetConfigVersion: configVersion.value.trim() || null,
          astBreakpointStandard: standard.value.trim() || null,
        });
        await context.refresh();
        toast("Saved.");
      },
      "primary",
    ),
  );
}

function schedulePanel(settings: Settings, context: ViewContext): HTMLElement {
  const schedule = settings.schedule;
  const fields = el("div", { className: "inline-fields" });

  const frequency = select(
    [
      { value: "hourly", label: "Every hour" },
      { value: "interval", label: "Every N hours" },
      { value: "daily", label: "Daily" },
      { value: "weekly", label: "Weekly" },
      { value: "monthly", label: "Monthly" },
    ],
    schedule.frequency,
    () => undefined,
  );
  const timeOfDay = textInput(schedule.timeOfDay, { type: "time" });
  const dayOfWeek = select(
    ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map(
      (label, index) => ({ value: String(index), label }),
    ),
    String(schedule.dayOfWeek),
    () => undefined,
  );
  const dayOfMonth = textInput(String(schedule.dayOfMonth), { type: "number" });
  const intervalHours = textInput(String(schedule.intervalHours), { type: "number" });
  const retryMinutes = textInput(String(schedule.retryMinutes), { type: "number" });

  fields.append(
    el("div", { className: "field", children: [el("label", { text: "How often" }), frequency] }),
    el("div", { className: "field", children: [el("label", { text: "Time of day" }), timeOfDay] }),
    el("div", { className: "field", children: [el("label", { text: "Day of week" }), dayOfWeek] }),
    el("div", {
      className: "field",
      children: [el("label", { text: "Day of month (1–28)" }), dayOfMonth],
    }),
    el("div", {
      className: "field",
      children: [el("label", { text: "Interval, hours" }), intervalHours],
    }),
    el("div", {
      className: "field",
      children: [
        el("label", { text: "Retry after, minutes" }),
        retryMinutes,
        el("div", {
          className: "help",
          text: "How long to wait before trying again when a scheduled run is held back.",
        }),
      ],
    }),
  );

  const mode = el("div");
  const requireValidation = checkbox(
    "Never send while any record has a must-fix finding",
    schedule.requireValidation,
    () => undefined,
  );
  const requireSignOff = checkbox(
    "Never send data nobody has approved since it last changed",
    schedule.requireValidatedSignOff,
    () => undefined,
  );

  mode.append(
    el("div", {
      className: "toolbar",
      children: [
        button(
          "Manual",
          async () => {
            await api.saveSettings({ schedule: { ...schedule, mode: "manual" } });
            await context.refresh();
            toast("Uploads are manual. Nothing is sent until you send it.");
          },
          schedule.mode === "manual" ? "primary" : "default",
        ),
        button(
          "Automatic",
          async () => {
            await api.saveSettings({ schedule: { ...schedule, mode: "automatic" } });
            await context.refresh();
            toast("Automatic uploads enabled.");
          },
          schedule.mode === "automatic" ? "primary" : "default",
        ),
      ],
    }),
    notice(
      schedule.mode === "automatic" ? "ok" : "info",
      // Both of these are computed by the main process and reported on the
      // status, not stored on the schedule — reading them off the saved
      // settings is what printed "undefined" here.
      `${context.status.schedule.description}${
        context.status.schedule.nextRunAt
          ? ` Next run ${new Date(context.status.schedule.nextRunAt).toLocaleString()}.`
          : ""
      }`,
    ),
  );

  return card(
    "Upload schedule",
    "Automatic uploads send on their own, but they never skip the checks: an automatic run refuses the same batch the send button would refuse, and says why.",
    mode,
    fields,
    el("div", {
      children: [
        // These two govern the send button as much as the schedule, and they
        // sit here only because this is where the rest of the upload policy
        // lives. Saying so is the difference between a facility that can
        // release its clean records and one that cannot work out why it
        // cannot.
        el("p", {
          className: "small muted",
          text: "These two apply to every upload, automatic or sent by hand. With the first off, records carrying a must-fix finding stay at the laboratory and the rest are sent.",
        }),
        requireValidation,
        requireSignOff,
      ],
    }),
    button(
      "Save schedule",
      async () => {
        await api.saveSettings({
          schedule: {
            ...schedule,
            frequency: frequency.value as typeof schedule.frequency,
            timeOfDay: timeOfDay.value || "18:00",
            dayOfWeek: Number(dayOfWeek.value),
            dayOfMonth: Math.min(28, Math.max(1, Number(dayOfMonth.value) || 1)),
            intervalHours: Math.max(1, Number(intervalHours.value) || 6),
            retryMinutes: Math.max(5, Number(retryMinutes.value) || 30),
            requireValidation: (requireValidation.querySelector("input") as HTMLInputElement).checked,
            requireValidatedSignOff: (requireSignOff.querySelector("input") as HTMLInputElement)
              .checked,
          },
        });
        await context.refresh();
        toast("Schedule saved.");
      },
      "primary",
    ),
  );
}

/**
 * Where the reporting threshold came from.
 *
 * It is the programme's decision, not this laboratory's, so the screen states
 * it rather than offering it. A laboratory working to its own number would read
 * its own data differently from the way the platform reads the same data, which
 * is the one thing a surveillance client must not do.
 */
function thresholdSource(context: ViewContext): string {
  const threshold = context.status.reportingThreshold;
  if (threshold.source === "shipped") {
    return (
      "Set nationally. This computer has not read it from the platform yet, so the " +
      "installer's figure is standing in; it is replaced at the next sign-in."
    );
  }
  const version = threshold.version ? ` (${threshold.version})` : "";
  const from = threshold.effectiveFrom ? `, in force from ${threshold.effectiveFrom}` : "";
  return (
    `Set nationally${version}${from}. Read ${relativeTime(threshold.readAt)}. Cells below it ` +
    "are shown here but marked, so you can see your own small numbers without publishing them."
  );
}

function behaviourPanel(settings: Settings, context: ViewContext): HTMLElement {
  const threshold = context.status.reportingThreshold;
  const pollSeconds = textInput(String(settings.realtime.pollSeconds), { type: "number" });
  const alertSeconds = textInput(String(settings.connectivity.alertIntervalSeconds), {
    type: "number",
  });
  const realtimeEnabled = checkbox(
    "Follow the WHONET file and reload as results are entered",
    settings.realtime.enabled,
    () => undefined,
  );
  const audible = checkbox(
    "Sound an alert while the connection is down",
    settings.connectivity.audibleAlert,
    () => undefined,
  );
  const firstIsolate = checkbox(
    "Count one isolate per patient per organism in analyses",
    settings.analysis.firstIsolateOnly,
    () => undefined,
  );

  return card(
    "Alerts and analysis",
    "How closely the uploader follows the file, how loudly it says it is offline, and the counting rules behind every percentage it shows.",
    el("div", {
      className: "inline-fields",
      children: [
        el("div", {
          className: "field",
          children: [
            el("label", { text: "Check the WHONET file every (seconds)" }),
            pollSeconds,
            el("div", {
              className: "help",
              text: "A file watcher catches most changes immediately; this is the backstop for network drives.",
            }),
          ],
        }),
        el("div", {
          className: "field",
          children: [el("label", { text: "Repeat the offline alert every (seconds)" }), alertSeconds],
        }),
        el("div", {
          className: "field",
          children: [
            el("label", { text: "Withhold percentages below (isolates)" }),
            el("div", { className: "static-value", text: String(threshold.minimumIsolates) }),
            el("div", { className: "help", text: thresholdSource(context) }),
          ],
        }),
      ],
    }),
    el("div", { children: [realtimeEnabled, audible, firstIsolate] }),
    button(
      "Save",
      async () => {
        await api.saveSettings({
          realtime: {
            enabled: (realtimeEnabled.querySelector("input") as HTMLInputElement).checked,
            pollSeconds: Math.max(5, Number(pollSeconds.value) || 30),
          },
          connectivity: {
            ...settings.connectivity,
            audibleAlert: (audible.querySelector("input") as HTMLInputElement).checked,
            alertIntervalSeconds: Math.max(15, Number(alertSeconds.value) || 60),
          },
          analysis: {
            firstIsolateOnly: (firstIsolate.querySelector("input") as HTMLInputElement).checked,
          },
        });
        await context.refresh();
        toast("Saved.");
      },
      "primary",
    ),
  );
}

/**
 * Running when nobody is looking.
 *
 * The uploader's whole purpose is that a result entered at the bench reaches
 * the programme without anybody remembering to open anything, which it cannot
 * do while it is closed. So it stays in the notification area and starts with
 * the computer, and both can be turned off by a laboratory that would rather
 * open it by hand.
 */
function backgroundPanel(settings: Settings, context: ViewContext): HTMLElement {
  const background = context.status.background;

  const runInTray = checkbox(
    "Keep running in the notification area when the window is closed",
    settings.background.runInTray,
    () => undefined,
  );
  const startAtLogin = checkbox(
    "Start with this computer, hidden",
    settings.background.startAtLogin,
    () => undefined,
  );

  const children: HTMLElement[] = [runInTray, startAtLogin];
  if (!background.supported) {
    children.push(
      el("p", {
        className: "small muted",
        text: "This desktop manages start-up entries itself, so the second setting is recorded but not applied. Add the uploader to your desktop's start-up applications to have it start with the computer.",
      }),
    );
  }

  const promptEnabled = checkbox(
    "Offer to send when new results have been entered",
    settings.prompt.enabled,
    () => undefined,
  );
  const settleMinutes = textInput(String(settings.prompt.settleMinutes), { type: "number" });
  const remindMinutes = textInput(String(settings.prompt.remindMinutes), { type: "number" });

  return card(
    "Running in the background",
    "Closing the window puts the uploader in the notification area, where it keeps watching for new WHONET results and offers to send them once entry has stopped. Open it, see what is waiting, or quit it from the icon there.",
    el("div", { children }),
    el("div", { children: [promptEnabled] }),
    el("div", {
      className: "inline-fields",
      children: [
        el("div", {
          className: "field",
          children: [
            el("label", { text: "Wait until entry has stopped for (minutes)" }),
            settleMinutes,
            el("div", {
              className: "help",
              text: "The prompt appears once the WHONET file has been quiet for this long, so a bench entering twenty results is asked once rather than twenty times.",
            }),
          ],
        }),
        el("div", {
          className: "field",
          children: [
            el("label", { text: "Remind about waiting results every (minutes)" }),
            remindMinutes,
            el("div", { className: "help", text: "Zero asks once and does not come back." }),
          ],
        }),
      ],
    }),
    button(
      "Save",
      async () => {
        await api.saveSettings({
          background: {
            runInTray: (runInTray.querySelector("input") as HTMLInputElement).checked,
            startAtLogin: (startAtLogin.querySelector("input") as HTMLInputElement).checked,
          },
          prompt: {
            enabled: (promptEnabled.querySelector("input") as HTMLInputElement).checked,
            settleMinutes: Math.max(1, Number(settleMinutes.value) || 5),
            remindMinutes: Math.max(0, Number(remindMinutes.value) || 0),
          },
        });
        await context.refresh();
        toast("Saved.");
      },
      "primary",
    ),
  );
}

/**
 * Connection — for whoever installs and supports this computer.
 *
 * Everything here was decided by the programme, not by the laboratory: where
 * data goes, how often the connection is checked, and how long a machine may
 * keep working without seeing the server. It is one click away from daily work
 * on purpose, and labelled so nobody at the bench feels they should be reading
 * it.
 */
function connectionPanel(settings: Settings, context: ViewContext): HTMLElement {
  const serviceAddress = textInput(settings.apiUrl, {
    placeholder: "https://amrss-api.example.org",
  });
  const websiteAddress = textInput(settings.webUrl, { placeholder: "https://amrss.example.org" });
  const connectivitySeconds = textInput(String(settings.connectivity.pollSeconds), {
    type: "number",
  });
  const graceDays = textInput(String(settings.offlineGraceDays), { type: "number" });
  const testResult = el("div");

  return card(
    "Connection",
    "Set once, when this computer is installed. Laboratory staff never need these.",
    el("div", {
      className: "inline-fields",
      children: [
        el("div", {
          className: "field",
          children: [
            el("label", { text: "AMRSS service address" }),
            serviceAddress,
            el("div", {
              className: "help",
              text: "Where surveillance data is submitted, and where sign-in is checked. This is the API service — not the website staff open in a browser. On the website's own deployment it is the AMRSS_API_URL setting.",
            }),
          ],
        }),
        el("div", {
          className: "field",
          children: [
            el("label", { text: "AMRSS website address" }),
            websiteAddress,
            el("div", {
              className: "help",
              text: "Optional. Used by “Open the AMRSS website”, which opens the dashboard already signed in as the same person.",
            }),
          ],
        }),
        el("div", {
          className: "field",
          children: [
            el("label", { text: "Check the connection every (seconds)" }),
            connectivitySeconds,
          ],
        }),
        el("div", {
          className: "field",
          children: [
            el("label", { text: "Allow working offline for (days)" }),
            graceDays,
            el("div", {
              className: "help",
              text: "After this long without reaching the service, signing in needs a connection — so an account closed centrally cannot keep working here indefinitely.",
            }),
          ],
        }),
      ],
    }),
    el("div", {
      className: "toolbar",
      children: [
        button("Test connection", async () => {
          testResult.replaceChildren(notice("info", "Testing…"));
          const test = await api.testConnection(serviceAddress.value.trim());
          testResult.replaceChildren(notice(test.ok ? "ok" : "bad", test.message));
          if (!test.ok && typeof test.detail === "string") {
            testResult.append(el("p", { className: "small muted", text: test.detail }));
          }
        }),
        button(
          "Save",
          async () => {
            await api.saveSettings({
              apiUrl: serviceAddress.value.trim(),
              webUrl: websiteAddress.value.trim(),
              connectivity: {
                ...settings.connectivity,
                pollSeconds: Math.max(10, Number(connectivitySeconds.value) || 30),
              },
              offlineGraceDays: Math.max(1, Number(graceDays.value) || 30),
            });
            await context.refresh();
            toast("Connection settings saved.");
          },
          "primary",
        ),
      ],
    }),
    testResult,
  );
}

/* ------------------------------------------------------------------ *
 * Breakpoints.
 * ------------------------------------------------------------------ */

/** Which slice of the table is on screen. Kept outside the render so a search
 * survives the redraw that follows every edit. */
let breakpointSearch = "";
let breakpointMethod = "";
let breakpointOffset = 0;

const PAGE_SIZE = 60;

/**
 * Breakpoints, as configuration.
 *
 * Only what is genuinely a setting lives here: which method this laboratory
 * tests with, and where its table came from. The table itself is a module of
 * its own — it is reference material read while working, not something
 * configured once — and this panel points at it rather than reproducing it.
 */
async function breakpointsPanel(settings: Settings, context: ViewContext): Promise<HTMLElement> {
  const breakpoints = context.status.workspace.breakpoints;
  const coverage = context.status.workspace.coverage;
  const preference = settings.testingMethod ?? "both";
  const supplied = await api.suppliedBreakpoints();

  const panel = el("div");

  panel.append(
    card(
      "What this laboratory tests with",
      "Disk diffusion reads a zone in millimetres; an MIC reads a concentration. Choosing here decides which half of the breakpoint table opens first, what an import keeps, and what the coverage figure below is measured against — a laboratory on an automated MIC panel should not be shown a table of zone diameters.",
      el("div", {
        className: "field",
        children: [
          el("label", { text: "Susceptibility testing method" }),
          select(
            [
              { value: "both", label: "Both — disks routinely, MICs where needed" },
              { value: "disk", label: "Disk diffusion — zone diameters in mm" },
              { value: "mic", label: "MIC — concentrations in µg/mL" },
            ],
            preference,
            (value) => {
              void api.saveSettings({ testingMethod: value }).then(async () => {
                toast("Testing method saved.", "ok");
                await context.refresh();
              });
            },
          ),
        ],
      }),
    ),
  );

  panel.append(
    card(
      "The table in use",
      "Nothing here is a fixed threshold: this table is data, and it is what every S, I and R on this computer is decided by.",
      definitionList([
        ["Loaded", breakpoints.loaded ? "yes" : "no"],
        ["Edition", breakpoints.label ?? breakpoints.version ?? "—"],
        ["Criteria", count(breakpoints.criteria)],
        [
          "Source",
          breakpoints.source === "platform" ? "synced from the platform" : breakpoints.source,
        ],
        ["Last synced", relativeTime(breakpoints.syncedAt)],
        [
          "Interpretation coverage",
          coverage
            ? `${coverage.interpreted + coverage.laboratoryReported} of ${coverage.measurements} results (${coverage.coveragePercent.toFixed(0)}%)`
            : "—",
        ],
      ]),
      coverage && coverage.conflicts > 0
        ? notice(
            "warn",
            `${tally(coverage.conflicts, "result")} ${
              coverage.conflicts === 1 ? "carries" : "carry"
            } a category that differs from what this table gives for the same measurement. The laboratory's own category is kept and the disagreement is listed in Validation.`,
          )
        : null,
      el("div", {
        className: "toolbar",
        children: [
          button(
            breakpoints.loaded ? "Open the breakpoint table" : "Set up the breakpoint table",
            () => context.navigate("breakpoints"),
            "primary",
          ),
          supplied.available && !breakpoints.loaded
            ? button(
                "Load the supplied CLSI table",
                async () => {
                  const result = await api.loadSuppliedBreakpoints();
                  toast(result.message, result.ok ? "ok" : "warn");
                  await context.refresh();
                },
                "default",
                { title: supplied.label },
              )
            : null,
        ],
      }),
    ),
  );

  if (coverage && coverage.uncovered.length > 0) {
    panel.append(
      card(
        "Combinations this table does not cover",
        "Most frequent first — worth working through by impact rather than alphabetically. A result with no criterion reads as PI, pending interpretation: measured, counted as tested, and left out of the susceptibility rates until a criterion covers it.",
        table(
          [
            { label: "Organism / agent / method", value: (row) => row.combination },
            { label: "Results", value: (row) => count(row.measurements), numeric: true },
          ],
          coverage.uncovered.slice(0, 25),
        ),
      ),
    );
  }

  return panel;
}

/* ------------------------------------------------------------------ *
 * Code mapping.
 * ------------------------------------------------------------------ */

async function mappingPanel(context: ViewContext): Promise<HTMLElement> {
  const mappings = await api.mappings();

  const rows: Array<{ entity: string; kind: string; from: string; to: string }> = [
    ...Object.entries(mappings.organism).map(([from, to]) => ({
      entity: "organism",
      kind: "Organism",
      from,
      to,
    })),
    ...Object.entries(mappings.specimen).map(([from, to]) => ({
      entity: "specimen",
      kind: "Specimen type",
      from,
      to,
    })),
    ...Object.entries(mappings.antibiotic).map(([from, to]) => ({
      entity: "antibiotic",
      kind: "Antimicrobial",
      from,
      to,
    })),
  ];

  const kind = select(
    [
      { value: "organism", label: "Organism" },
      { value: "specimen", label: "Specimen type" },
      { value: "antibiotic", label: "Antimicrobial" },
    ],
    "organism",
    () => undefined,
  );
  const from = textInput("", { placeholder: "your local code, e.g. bx" });
  const to = textInput("", { placeholder: "AMRSS dictionary code, e.g. ti" });

  const single = el("div", {
    children: [
      el("div", {
        className: "inline-fields",
        children: [
          el("div", { className: "field", children: [el("label", { text: "Kind" }), kind] }),
          el("div", { className: "field", children: [el("label", { text: "Local code" }), from] }),
          el("div", { className: "field", children: [el("label", { text: "AMRSS code" }), to] }),
        ],
      }),
      button(
        "Add mapping",
        async () => {
          if (!from.value.trim() || !to.value.trim()) {
            toast("Enter both codes.", "warn");
            return;
          }
          const result = await api.mapCode({
            entity: kind.value,
            from: from.value.trim(),
            to: to.value.trim(),
          });
          toast(result.message, result.ok ? "ok" : "warn");
          from.value = "";
          to.value = "";
          await context.refresh();
        },
        "primary",
      ),
    ],
  });

  const workbook = card(
    "The whole code book, in one workbook",
    "Export writes every code AMRSS understands — organisms, specimen types and antimicrobials, each on its own sheet, the way WHONET keeps them — along with the codes your own file used that AMRSS could not name, waiting with a blank column beside them. Fill that column in, in Excel or with your microbiologist, and import the workbook back.",
    el("div", {
      className: "toolbar",
      children: [
        button(
          "Export the code book",
          async () => {
            const result = await api.exportMappings();
            toast(result.message, result.ok ? "ok" : "warn");
          },
          "primary",
        ),
        button("Import a completed workbook…", async () => {
          const result = await api.importMappings();
          if (result.problems && result.problems.length > 0) {
            const close = modal(
              "Rows that were not applied",
              el("div", {
                children: [
                  el("p", { text: result.message }),
                  el("ul", {
                    className: "problem-list",
                    children: result.problems.map((problem) => el("li", { text: problem })),
                  }),
                ],
              }),
              [button("Close", () => close(), "primary")],
            );
          } else {
            toast(result.message, result.ok ? "ok" : "warn");
          }
          await context.refresh();
        }),
      ],
    }),
    el("p", {
      className: "small muted",
      text: "Importing replaces the mappings for the categories the workbook covers, so deleting a row in Excel removes that mapping. A row naming a code AMRSS does not hold is reported back rather than stored — a mapping onto a code that does not exist would fail silently on every row that used it.",
    }),
  );

  return el("div", {
    children: [
      workbook,
      card(
        "Code mapping",
        "When your WHONET configuration uses a code the AMRSS dictionary does not hold, map it here once. The mapping applies to every row in the file, and to everything entered afterwards — it is a statement about your configuration, not about one specimen.",
        single,
        table(
          [
            { label: "Kind", value: (row) => row.kind },
            { label: "Local code", value: (row) => row.from },
            { label: "AMRSS code", value: (row) => row.to },
            {
              label: "",
              value: (row) =>
                button(
                  "Remove",
                  async () => {
                    await api.unmapCode({ entity: row.entity, from: row.from });
                    await context.refresh();
                    toast("Mapping removed.");
                  },
                  "ghost",
                  { small: true },
                ),
            },
          ],
          rows,
          "No local codes are mapped. Validation will tell you if any are needed.",
        ),
      ),
    ],
  });
}

function aboutPanel(settings: Settings, context: ViewContext): HTMLElement {
  return card(
    "About this installation",
    undefined,
    definitionList([
      ["Uploader version", context.status.uploaderVersion],
      ["Data folder", settings.stateDirectory],
      [
        "Facility salt",
        settings.hasSalt
          ? "present — back it up; without it, patient linkage across uploads cannot be reproduced"
          : "not created yet (it is created on the first upload)",
      ],
      ["Signed in as", context.status.session?.fullName ?? "—"],
      ["Role", context.status.session?.roleLabel ?? "—"],
      ["Session", context.status.session?.mode ?? "—"],
      ["Batches sent from this computer", count(context.status.uploadCount)],
    ]),
    notice(
      "info",
      "The facility salt is the one file here that cannot be regenerated. If it is lost, repeat isolates from a patient stop linking to the ones already submitted and start counting as separate people. Back up the data folder as part of the laboratory's routine backup.",
    ),
  );
}
