/**
 * The laboratory's own entry in the register, and corrections to it.
 *
 * Two audiences, one screen, because they are two halves of one conversation.
 * A laboratory sees what the platform holds about it and proposes corrections;
 * an administrator sees what the laboratories it oversees have proposed and
 * rules on them. Which half is drawn follows the account, not a setting.
 *
 * The facility code is shown and never offered for editing. It is the identity
 * every batch carries, and the field a laboratory is most likely to "correct"
 * with something that is not a facility code at all — which is exactly how an
 * enrollment code came to sit there and refuse every upload for a fortnight.
 */

import { api, type FacilityChange, type Status } from "../api.js";
import type { ViewContext } from "../app.js";
import {
  badge,
  button,
  card,
  dateTime,
  definitionList,
  el,
  empty,
  field,
  modal,
  notice,
  table,
  textInput,
  toast,
} from "../ui.js";

/** What a laboratory may propose, with how to label and read each one. */
const PROPOSABLE = [
  { key: "name", label: "Facility name", hint: "" },
  { key: "contactName", label: "Contact person", hint: "" },
  { key: "contactEmail", label: "Contact email", hint: "" },
  { key: "contactPhone", label: "Contact telephone", hint: "" },
  { key: "latitude", label: "Latitude", hint: "Decimal degrees, e.g. 7.2150" },
  { key: "longitude", label: "Longitude", hint: "Decimal degrees, e.g. -2.2079" },
  { key: "whonetConfigVersion", label: "WHONET configuration version", hint: "" },
] as const;

const SNAKE: Record<string, string> = {
  name: "name",
  contactName: "contact_name",
  contactEmail: "contact_email",
  contactPhone: "contact_phone",
  latitude: "latitude",
  longitude: "longitude",
  whonetConfigVersion: "whonet_config_version",
};

const FIELD_LABEL: Record<string, string> = {
  name: "Facility name",
  contact_name: "Contact person",
  contact_email: "Contact email",
  contact_phone: "Contact telephone",
  latitude: "Latitude",
  longitude: "Longitude",
  whonet_config_version: "WHONET configuration version",
};

export async function renderFacility(host: HTMLElement, context: ViewContext): Promise<void> {
  const redraw = (): void => void renderFacility(host, context);
  const status = context.status;
  const permissions = status.session?.permissions ?? [];
  const mayApprove = permissions.includes("facility:approve_details");
  const mayPropose = permissions.includes("facility:propose_details");

  host.replaceChildren(
    el("div", {
      className: "page-head",
      children: [
        el("div", {
          children: [
            el("h2", { text: "Facility register" }),
            el("p", {
              text: mayApprove
                ? "What the platform holds about the laboratories you oversee, and the corrections they have proposed."
                : "What the platform holds about this laboratory. Corrections are sent for approval.",
            }),
          ],
        }),
      ],
    }),
  );

  // Only for an account that has a laboratory of its own. A regional or
  // national administrator signs in with no home facility, and a card reading
  // "Facility code —" would be a question they cannot answer rather than an
  // entry they can correct.
  if (status.facility.code) {
    host.append(
      card(
        "This laboratory",
        "Held by the platform. The uploader takes these from it at every sign-in.",
        definitionList([
          ["Facility code", status.facility.code],
          ["Facility name", status.facility.name],
        ]),
        notice(
          "info",
          "The facility code identifies this laboratory on every batch it has ever sent, so it "
            + "is issued by the programme and is not changed here. Everything else can be "
            + "corrected, with approval.",
        ),
        mayPropose || mayApprove
          ? button("Propose a correction", () => proposeDialog(status, redraw), "primary")
          : null,
      ),
    );
  }

  const reply = await api.facilityChanges({});
  if (!reply.ok) {
    host.append(notice("warn", reply.message));
    return;
  }

  const changes = reply.data ?? [];
  const pending = changes.filter((change) => change.status === "pending");
  const settled = changes.filter((change) => change.status !== "pending");

  host.append(
    card(
      mayApprove ? "Waiting on your decision" : "Waiting for approval",
      mayApprove
        ? "Corrections proposed by laboratories you oversee."
        : "Sent to your district, regional or national administrator.",
      pending.length === 0
        ? empty(
            mayApprove
              ? "No laboratory is waiting on a decision."
              : "Nothing is waiting for approval.",
          )
        : table<FacilityChange>(
            [
              ...(mayApprove
                ? [
                    {
                      label: "Laboratory",
                      value: (change: FacilityChange) => change.facilityName,
                    },
                  ]
                : []),
              { label: "Change", value: (change) => changeSummary(change) },
              { label: "Reason", value: (change) => change.reason },
              { label: "Proposed", value: (change) => dateTime(change.requestedAt) },
              { label: "By", value: (change) => change.requestedBy ?? "—" },
              {
                label: "",
                value: (change) =>
                  mayApprove
                    ? decisionButtons(change, redraw)
                    : button("Withdraw", async () => {
                        const result = await api.withdrawFacilityChange({ requestId: change.id });
                        toast(result.message, result.ok ? "ok" : "warn");
                        if (result.ok) redraw();
                      }, "ghost", { small: true }),
              },
            ],
            pending,
          ),
    ),
  );

  if (settled.length > 0) {
    host.append(
      card(
        "Decided",
        undefined,
        table<FacilityChange>(
          [
            ...(mayApprove
              ? [{ label: "Laboratory", value: (c: FacilityChange) => c.facilityName }]
              : []),
            { label: "Change", value: (change) => changeSummary(change) },
            { label: "Outcome", value: (change) => outcomeBadge(change) },
            { label: "Decided", value: (change) => dateTime(change.decidedAt) },
            { label: "By", value: (change) => change.decidedBy ?? "—" },
            { label: "Note", value: (change) => change.decisionReason ?? "—" },
          ],
          settled,
        ),
      ),
    );
  }
}

/** "Facility name: District Hospital → St. Elizabeth Catholic Hospital" */
function changeSummary(change: FacilityChange): HTMLElement {
  const lines = el("div");
  for (const [key, next] of Object.entries(change.proposed)) {
    lines.append(
      el("div", {
        text: `${FIELD_LABEL[key] ?? key}: ${display(change.previous[key])} → ${display(next)}`,
      }),
    );
  }
  if (change.stale) {
    lines.append(
      el("div", {
        className: "muted",
        text: "The register has changed since this was proposed — check it still applies.",
      }),
    );
  }
  return lines;
}

function display(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "not set";
  return String(value);
}

function outcomeBadge(change: FacilityChange): HTMLElement {
  if (change.status === "approved") return badge("ok", "Applied");
  if (change.status === "rejected") return badge("bad", "Rejected");
  return badge("", "Withdrawn");
}

function decisionButtons(change: FacilityChange, redraw: () => void): HTMLElement {
  const decide = (decision: "approve" | "reject") => (): void => {
    const approving = decision === "approve";
    const reason = textInput("", {
      placeholder: approving ? "Optional" : "Why it is being rejected",
    });
    const confirm = button(approving ? "Apply" : "Reject", async () => {
      if (!approving && reason.value.trim().length < 3) {
        toast("Say briefly why it is being rejected, so the laboratory can act on it.", "warn");
        return;
      }
      confirm.disabled = true;
      const result = await api.decideFacilityChange({
        requestId: change.id,
        decision,
        reason: reason.value.trim(),
      });
      toast(result.message, result.ok ? "ok" : "warn");
      if (result.ok) {
        close();
        redraw();
      } else {
        confirm.disabled = false;
      }
    }, approving ? "primary" : "danger");

    const close = modal(
      approving ? "Apply this correction?" : "Reject this correction?",
      el("div", {
        children: [
          el("p", {
            className: "small muted",
            text: `${change.facilityName} (${change.facilityCode})`,
          }),
          changeSummary(change),
          el("p", { className: "small muted", text: `Reason given: ${change.reason}` }),
          field("Note", reason, approving
            ? "Kept with the decision. The laboratory sees it."
            : "Kept with the decision, and shown to the laboratory."),
        ],
      }),
      [button("Cancel", () => close()), confirm],
    );
  };
  return el("div", {
    className: "row-actions",
    children: [
      button("Apply", decide("approve"), "primary", { small: true }),
      button("Reject", decide("reject"), "ghost", { small: true }),
    ],
  });
}

function proposeDialog(status: Status, redraw: () => void): void {
  const inputs = new Map<string, HTMLInputElement>();
  const current: Record<string, string> = {
    name: status.facility.name ?? "",
  };
  const children: Array<HTMLElement> = [
    notice(
      "info",
      `Facility code ${status.facility.code ?? "—"} is set by the programme and is not changed here. `
        + "Leave a box empty to leave that detail as it stands.",
    ),
  ];
  for (const entry of PROPOSABLE) {
    const input = textInput(current[entry.key] ?? "", { placeholder: entry.hint });
    inputs.set(entry.key, input);
    children.push(field(entry.label, input));
  }
  const reason = textInput("", { placeholder: "Why this correction is needed" });
  children.push(
    field("Reason", reason, "Read by whoever decides. Say what is wrong and how you know."),
  );

  const send = button("Send for approval", async () => {
    const payload: Record<string, unknown> = {};
    for (const [key, input] of inputs) {
      const raw = input.value.trim();
      if (raw === "") continue;
      const column = SNAKE[key]!;
      if (key === "latitude" || key === "longitude") {
        const parsed = Number(raw);
        if (!Number.isFinite(parsed)) {
          toast(`${FIELD_LABEL[column]} must be a number in decimal degrees.`, "warn");
          return;
        }
        payload[column] = parsed;
      } else {
        payload[column] = raw;
      }
    }
    if (Object.keys(payload).length === 0) {
      toast("Nothing was changed.", "warn");
      return;
    }
    if (reason.value.trim().length < 3) {
      toast("Say briefly why the correction is needed.", "warn");
      return;
    }
    payload.reason = reason.value.trim();
    send.disabled = true;
    const result = await api.proposeFacilityChange(payload);
    toast(result.message, result.ok ? "ok" : "warn");
    if (result.ok) {
      close();
      redraw();
    } else {
      send.disabled = false;
    }
  }, "primary");

  const close = modal(
    "Propose a correction",
    el("div", { children }),
    [button("Cancel", () => close()), send],
  );
}
