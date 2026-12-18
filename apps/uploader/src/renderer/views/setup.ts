/**
 * First run: the two things a laboratory has to do, and nothing else.
 *
 * Signing in already settled which laboratory this is — the platform says so
 * — so what remains is pointing the uploader at the WHONET file. Once that is
 * done everything else is automatic, and this screen says so and gets out of
 * the way. It used to be Settings, opened at its first tab, with the file
 * picker on the second: a person who had never seen the software had to find
 * it.
 */

import { api } from "../api.js";
import type { ViewContext } from "../app.js";
import { button, count, cultureMark, el, notice, toast } from "../ui.js";
import { setSettingsPanel } from "./settings.js";

let lastError: string | null = null;

export async function renderSetup(host: HTMLElement, context: ViewContext): Promise<void> {
  const status = context.status;
  const facilityKnown = Boolean(status.facility.code);
  const fileChosen = status.setupComplete || status.workspace.sources.length > 0;
  const minutes = status.schedule.quietMinutes ?? 2;

  const step = (
    state: "done" | "current" | "pending",
    number: number,
    title: string,
    detail: string,
    action?: HTMLElement | null,
  ): HTMLElement =>
    el("li", {
      className: `step ${state}`,
      children: [
        el("div", {
          className: "step-mark",
          text: state === "done" ? "✓" : String(number),
          attrs: { "aria-hidden": "true" },
        }),
        el("div", {
          className: "step-body",
          children: [
            el("div", { className: "step-title", text: title }),
            el("div", { className: "step-sub", text: detail }),
            action ? el("div", { className: "step-action", children: [action] }) : null,
          ],
        }),
      ],
    });

  const errorHost = el("div");
  if (lastError) errorHost.append(notice("bad", lastError));

  const choose = button(
    "Choose WHONET file",
    async () => {
      choose.disabled = true;
      choose.textContent = "Reading the file…";
      try {
        await chooseFile(context);
      } finally {
        choose.disabled = false;
        choose.textContent = "Choose WHONET file";
      }
    },
    "primary",
  );

  const steps = el("ol", {
    className: "steps",
    children: [
      step(
        facilityKnown ? "done" : "current",
        1,
        facilityKnown ? (status.facility.name ?? "Your laboratory") : "Your laboratory",
        facilityKnown
          ? `Facility ${status.facility.code}, from your account.`
          : "Your account is not linked to a laboratory yet. Ask your AMR administrator to link it, then sign in again.",
      ),
      step(
        fileChosen ? "done" : facilityKnown ? "current" : "pending",
        2,
        "WHONET data file",
        fileChosen
          ? `${status.workspace.sources.map((source) => source.label).join(", ") || "Connected"} · ${count(status.workspace.recordCount)} records`
          : "Choose the WHONET .sqlite file this laboratory enters results into.",
        fileChosen ? null : facilityKnown ? choose : null,
      ),
      step(
        status.setupComplete ? "done" : "pending",
        3,
        "Automatic upload",
        status.schedule.mode === "automatic"
          ? `Results upload ${minutes === 1 ? "a minute" : `${minutes} minutes`} after WHONET goes quiet.`
          : "Uploads are set to manual.",
      ),
    ],
  });

  host.replaceChildren(
    el("div", {
      className: "setup",
      children: [
        el("div", {
          className: "setup-head",
          children: [
            el("div", { className: "brand-mark", children: [cultureMark()] }),
            el("h2", { text: status.setupComplete ? "You're all set" : "Set up this computer" }),
            el("p", {
              text: status.setupComplete
                ? "AMRSS Uploader now runs in the background and uploads new results on its own."
                : "One file to choose. Everything after that is automatic.",
            }),
          ],
        }),
        errorHost,
        steps,
        status.setupComplete
          ? el("div", {
              className: "setup-foot",
              children: [
                button(
                  context.status.mappingAttention > 0 ? "Review code mapping" : "Go to Home",
                  () => {
                    if (context.status.mappingAttention > 0) {
                      setSettingsPanel("mapping");
                      context.navigate("settings");
                    } else context.navigate("dashboard");
                  },
                  "primary",
                ),
              ],
            })
          : null,
      ],
    }),
  );
}

/**
 * Choose the file and confirm the uploader's own reading of it.
 *
 * The columns and codes are detected and mapped automatically; anything the
 * uploader could not settle waits on the Code mapping screen and is counted
 * on Home. Only a file missing the columns a record cannot be read without —
 * patient, specimen date, specimen type, organism — needs the full mapping
 * screen in Settings before it can be used.
 */
async function chooseFile(context: ViewContext): Promise<void> {
  lastError = null;
  const chosen = await api.chooseWhonetFile();
  if (!chosen) return;

  if (!chosen.detection || !chosen.detection.table) {
    lastError = chosen.error
      ? `That file could not be opened: ${chosen.error}`
      : "That file has no WHONET isolates table. Choose the laboratory's WHONET data file.";
    await context.refresh();
    return;
  }

  const found = chosen.detection;
  const result = await api.confirmWhonetFile({
    path: chosen.path,
    paths: chosen.paths,
    mapping: found.mapping,
    table: found.table!,
    availableColumns: found.availableColumns,
  });

  if (!result.ok) {
    toast("Choose the patient, specimen date, specimen type and organism columns, then confirm.", "warn");
    setSettingsPanel("whonet");
    context.navigate("settings");
    return;
  }

  const now = await api.status();
  await context.refresh();
  toast(`WHONET file connected · ${count(now.workspace.recordCount)} records`);
}
