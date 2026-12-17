/**
 * The corner prompt.
 *
 * It appears when WHONET has been quiet for a few minutes and there are
 * results the programme has not seen. It states how many, and offers to send
 * them. That is nearly all it does, deliberately: a window in the corner of a
 * clinical workstation should answer one question and get out of the way.
 *
 * The one piece of judgement it carries is the sign-off. A facility that
 * requires data to be approved before it is sent is requiring somebody to look
 * at the figures, so the prompt shows the figures — records ready, anything
 * advisory, nothing blocking — and takes the approval against them. Where
 * something is blocking, or the session has expired, or the mapping is
 * incomplete, it says so and opens the screen that can resolve it.
 */

import { api, type PromptState } from "./api.js";

const host = document.getElementById("prompt")!;
let busy = false;

function text(tag: string, className: string, content: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = content;
  return node;
}

function tally(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}

function draw(state: PromptState): void {
  host.replaceChildren();

  const head = document.createElement("div");
  head.className = "prompt-head";
  head.append(
    text("span", "prompt-mark", "AMRSS"),
    text("span", "prompt-facility", state.facility ?? ""),
  );

  const dismiss = document.createElement("button");
  dismiss.className = "prompt-close";
  dismiss.type = "button";
  dismiss.setAttribute("aria-label", "Close");
  dismiss.textContent = "×";
  dismiss.addEventListener("click", () => void api.promptDismiss());
  head.append(dismiss);

  const title = text(
    "p",
    "prompt-title",
    state.waiting === 1
      ? "1 result is waiting to be sent"
      : `${state.waiting.toLocaleString()} results are waiting to be sent`,
  );

  host.append(head, title);

  // The figure is what the platform does not have. Say what part of it is
  // corrections and refreshes, so a bench that entered nothing new today is
  // not puzzled by a number.
  const parts = [
    state.amended > 0 ? `${tally(state.amended, "correction")} to results already sent` : null,
    state.regrouped > 0 ? `${tally(state.regrouped, "record")} refreshed to the platform's age groups` : null,
  ].filter((part): part is string => Boolean(part));
  if (parts.length > 0) host.append(text("p", "prompt-note", `Includes ${parts.join(" and ")}.`));

  const actions = document.createElement("div");
  actions.className = "prompt-actions";

  if (state.gate.allowed || state.canApproveHere) {
    if (state.canApproveHere) {
      host.append(
        text(
          "p",
          "prompt-note",
          `Approving confirms ${tally(state.recordsReady, "record")} with ` +
            `${state.advisory === 0 ? "no advisory findings" : tally(state.advisory, "advisory finding")} ` +
            "and nothing to fix.",
        ),
      );
    }
    actions.append(
      action(
        state.canApproveHere ? "Approve and send" : "Send now",
        "primary",
        async () => {
          const result = await api.promptUpload({ approve: state.canApproveHere });
          finish(result);
        },
      ),
      action("Not now", "ghost", () => void api.promptDismiss()),
    );
  } else {
    host.append(text("p", "prompt-note", state.gate.reason ?? "This batch cannot be sent yet."));
    if (resolvableInApp(state.gate.code)) {
      actions.append(
        action("Open the uploader", "primary", () =>
          void api.promptOpen({ route: routeFor(state.gate.code) }),
        ),
        action("Not now", "ghost", () => void api.promptDismiss()),
      );
    } else {
      // Offline is not something a screen can fix, so the prompt does not
      // pretend otherwise by offering one. The results stay waiting and the
      // reminder raises them again once the connection is back.
      actions.append(action("Close", "ghost", () => void api.promptDismiss()));
    }
  }

  host.append(actions);
}

/** Whether opening a screen could move this obstacle out of the way. */
function resolvableInApp(code: string): boolean {
  return code !== "offline" && code !== "nothing_to_send";
}

function routeFor(code: string): string {
  if (code === "blocking_findings" || code === "not_approved") return "validation";
  if (code === "not_signed_in" || code === "setup_incomplete" || code === "mapping_incomplete") {
    return "settings";
  }
  return "upload";
}

function action(label: string, tone: "primary" | "ghost", onClick: () => void): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `prompt-button ${tone}`;
  button.textContent = label;
  button.addEventListener("click", () => {
    if (busy) return;
    busy = true;
    button.disabled = true;
    button.textContent = tone === "primary" ? "Working…" : label;
    onClick();
  });
  return button;
}

function finish(result: {
  ok: boolean;
  message: string;
  openUploader?: boolean;
  route?: string;
}): void {
  busy = false;
  host.replaceChildren();

  const head = document.createElement("div");
  head.className = "prompt-head";
  head.append(text("span", "prompt-mark", "AMRSS"));
  host.append(head);

  host.append(
    text("p", "prompt-title", result.ok ? "Sent" : "Not sent"),
    text("p", "prompt-note", result.message),
  );

  const actions = document.createElement("div");
  actions.className = "prompt-actions";
  if (!result.ok && result.openUploader) {
    actions.append(
      action("Open the uploader", "primary", () =>
        void api.promptOpen({ route: result.route ?? "upload" }),
      ),
    );
  }
  actions.append(action("Close", "ghost", () => void api.promptDismiss()));
  host.append(actions);

  // A success closes itself: nobody needs to dismiss a window that is only
  // telling them the thing they asked for worked.
  if (result.ok) window.setTimeout(() => void api.promptDismiss(), 4000);
}

api.onPromptRefresh((state) => {
  if (!busy) draw(state);
});

void api.promptState().then(draw);
