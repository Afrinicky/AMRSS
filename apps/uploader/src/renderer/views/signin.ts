/**
 * Sign-in.
 *
 * Two boxes: the username and password the person already has for AMRSS. That
 * is the whole screen, deliberately.
 *
 * An earlier version asked for the server address here as well, and a
 * laboratory scientist — who did not choose that address, cannot verify it, and
 * has a specimen waiting — pasted the address of the dashboard they open every
 * day and was told "the server answered 404". The address is not their
 * decision. It is set when the software is installed, and it lives behind
 * "Connection settings", which is written for whoever installs it.
 *
 * The other rule here: every failure says what to do next, in a sentence a
 * bench scientist can act on. The technical wording still exists — a 404 is
 * genuinely useful to the person who can fix it — but it is one click away
 * under "Details for IT support", not in the way.
 */

import { api, type Status } from "../api.js";
import { culturePlate } from "../culture-plate.js";
import { button, cultureMark, el, linkLabel, modal, notice, textInput, toast } from "../ui.js";

export function renderSignIn(host: HTMLElement, onSignedIn: () => Promise<void>): void {
  host.replaceChildren();

  const brand = el("aside", {
    className: "signin-brand",
    children: [
      el("div", {
        className: "signin-brand-head",
        children: [
          el("div", {
            className: "signin-logo",
            children: [
              el("span", { className: "brand-mark", children: [cultureMark()] }),
              el("h1", {
                children: [
                  document.createTextNode("AMR"),
                  el("span", { className: "accent", text: "SS" }),
                ],
              }),
            ],
          }),
          el("p", { text: "Antimicrobial Resistance Surveillance System" }),
        ],
      }),
      // The disk-diffusion plate: what this software measures, shown rather
      // than listed. Decorative and marked so — it asserts no figure.
      el("div", { className: "signin-plate", children: [culturePlate()] }),
      el("p", {
        className: "small",
        text: "Access is limited to authorised institutional users. All sign-in attempts are recorded.",
      }),
    ],
  });

  const form = el("form");
  const feedback = el("div");

  const identifier = textInput(null);
  identifier.autocomplete = "username";
  identifier.autocapitalize = "none";
  identifier.spellcheck = false;

  const password = textInput(null, { type: "password" });
  password.autocomplete = "current-password";
  const reveal = el("button", { className: "password-reveal", text: "Show" });
  reveal.type = "button";
  reveal.setAttribute("aria-label", "Show password");
  reveal.addEventListener("click", () => {
    const hidden = password.type === "password";
    password.type = hidden ? "text" : "password";
    reveal.textContent = hidden ? "Hide" : "Show";
    reveal.setAttribute("aria-label", hidden ? "Hide password" : "Show password");
    password.focus();
  });
  const identifierLabel = el("label", { text: "Username or email" });
  const passwordLabel = el("label", { text: "Password" });
  linkLabel(identifierLabel, identifier);
  linkLabel(passwordLabel, password);

  const submit = el("button", { className: "primary", text: "Sign in" });
  submit.type = "submit";
  submit.style.width = "100%";

  // Whether this computer has been set up at all. Asked once, on the way in,
  // so an unconfigured installation says so plainly instead of failing at the
  // first sign-in attempt.
  void api.status().then((status) => {
    if (status.apiUrl) {
      identifier.focus();
      return;
    }
    // Nothing to sign in against yet. Which of the two things to say depends
    // entirely on whether there is anywhere to redeem a code: offering a code
    // box to a machine with no discovery address would be a dead end dressed
    // up as a form, and sending a scientist to IT when they are holding a
    // code that would work in four seconds is just as wrong.
    if (status.connection?.needsEnrollment) {
      feedback.replaceChildren(enrollmentPrompt(onSignedIn));
    } else {
      feedback.replaceChildren(
        notice(
          "info",
          "This computer is not connected to AMRSS yet. Ask your IT support to open Connection settings below.",
        ),
      );
    }
    identifier.focus();
  });

  form.className = "signin-card";
  form.append(
    el("div", {
      className: "signin-title",
      children: [
        el("h2", { text: "Sign in" }),
        el("p", { text: "Use your AMRSS website account." }),
      ],
    }),
    el("div", {
      className: "field",
      children: [identifierLabel, identifier],
    }),
    el("div", {
      className: "field",
      children: [
        passwordLabel,
        el("div", { className: "password-wrap", children: [password, reveal] }),
      ],
    }),
    submit,
    feedback,
  );
  const footer = el("div", {
    className: "signin-footer",
    children: [
      el("span", { text: "Works offline. Uploads resume when you reconnect." }),
      button("Connection settings", () => openConnectionSettings(), "ghost", {
        small: true,
        title: "For IT support",
      }),
    ],
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    feedback.replaceChildren();

    if (!identifier.value.trim() || !password.value) {
      feedback.replaceChildren(notice("warn", "Enter your username and password."));
      return;
    }

    submit.disabled = true;
    submit.textContent = "Signing in…";

    const result = await api.signIn({
      identifier: identifier.value.trim(),
      password: password.value,
    });

    submit.disabled = false;
    submit.textContent = "Sign in";
    password.value = "";

    if (!result.ok) {
      feedback.replaceChildren(
        notice(result.code === "bad_credentials" ? "warn" : "bad", result.message),
      );
      if (result.detail) feedback.append(technicalDetail(result.detail));
      if (result.code === "no_api_url" || result.code === "no_api_here") {
        feedback.append(
          button("Open connection settings", () => openConnectionSettings(), "default", {
            small: true,
          }),
        );
      }
      return;
    }

    if (result.status.session?.mode === "offline") {
      feedback.replaceChildren(notice("warn", result.message));
      // Offline is a working state, not a failure: the person is signed in and
      // the shell should open, with the message carried across as a toast.
      window.setTimeout(() => void onSignedIn(), 1400);
      return;
    }

    await onSignedIn();
  });

  host.append(
    el("div", {
      className: "signin",
      children: [brand, el("div", { className: "signin-form", children: [form, footer] })],
    }),
  );
}

/** The technical sentence, folded away. Present for the person who can act on
 * it, absent for the person who cannot. */
function technicalDetail(detail: string): HTMLElement {
  const block = document.createElement("details");
  block.className = "detail";
  const summary = document.createElement("summary");
  summary.textContent = "Details for IT support";
  block.append(summary, el("p", { className: "small muted", text: detail }));
  return block;
}

/** Where the address in force came from, and the button to ask again. */
function connectionProvenance(status: Status): HTMLElement {
  const refreshed = el("div");
  const children: HTMLElement[] = [
    el("div", {
      className: "provenance-row",
      children: [
        el("span", { className: "provenance-label", text: "Address source" }),
        el("span", { className: "provenance-value", text: status.connection.sourceLabel }),
      ],
    }),
  ];

  if (status.connection.discoveryUrl) {
    children.push(
      el("div", {
        className: "provenance-row",
        children: [
          el("span", { className: "provenance-label", text: "Asks for updates at" }),
          el("span", { className: "provenance-value", text: status.connection.discoveryUrl }),
        ],
      }),
    );
  }

  if (status.connection.note) {
    children.push(el("p", { className: "small muted", text: status.connection.note }));
  }

  children.push(
    el("div", {
      children: [
        button(
          "Ask the programme again",
          async () => {
            refreshed.replaceChildren(notice("info", "Asking…"));
            const outcome = await api.refreshConnection();
            refreshed.replaceChildren(notice(outcome.ok ? "ok" : "warn", outcome.message));
          },
          "ghost",
          {
            small: true,
            title: "Re-read the address the programme publishes for this installation",
          },
        ),
      ],
    }),
    refreshed,
  );

  return el("div", { className: "provenance", children });
}

/**
 * Where the addresses live.
 *
 * Behind a click, labelled for the person it is meant for, and with a test
 * button — so whoever sets this up finds out here whether it works, rather than
 * a laboratory finding out at sign-in.
 */
export async function openConnectionSettings(onSaved?: () => void): Promise<void> {
  const status = await api.status();
  const body = el("div");

  const serviceAddress = textInput(status.apiUrl, {
    placeholder: "https://amrss-api.example.org",
  });
  const websiteAddress = textInput(status.webUrl, { placeholder: "https://amrss.example.org" });
  const result = el("div");

  body.append(
    el("p", {
      className: "small muted",
      text: "For IT support. Laboratory staff never need these — they are set once, when the software is installed on a computer, and stay set.",
    }),
    // Which of the four layers supplied the address in force. A laboratory
    // ringing IT about a connection problem cannot be helped until this is
    // known: a machine somebody pointed somewhere by hand and a machine
    // following the programme's discovery document fail in different ways and
    // are fixed in different places.
    connectionProvenance(status),
    el("div", {
      className: "field",
      children: [
        el("label", { text: "AMRSS service address" }),
        serviceAddress,
        el("div", {
          className: "help",
          text: "Where surveillance data is submitted. This is the API service, not the website staff open in a browser; on the website's deployment it is the AMRSS_API_URL setting.",
        }),
      ],
    }),
    el("div", {
      className: "field",
      children: [
        el("label", { text: "AMRSS website address (optional)" }),
        websiteAddress,
        el("div", {
          className: "help",
          text: "Used by “Open the AMRSS website”, which signs the user in without a second password.",
        }),
      ],
    }),
    result,
  );

  const close = modal("Connection settings", body, [
    button("Test connection", async () => {
      result.replaceChildren(notice("info", "Testing…"));
      const test = await api.testConnection(serviceAddress.value.trim());
      result.replaceChildren(notice(test.ok ? "ok" : "bad", test.message));
      if (!test.ok && typeof test.detail === "string") {
        result.append(technicalDetail(test.detail));
      }
    }),
    button("Close", () => close()),
    button(
      "Save",
      async () => {
        await api.saveSettings({
          apiUrl: serviceAddress.value.trim(),
          webUrl: websiteAddress.value.trim(),
        });
        close();
        toast("Connection settings saved.");
        onSaved?.();
      },
      "primary",
    ),
  ]);
}


/**
 * First launch: the one question a laboratory scientist is asked.
 *
 * Not a server address — they did not choose it and cannot verify it. A code
 * their administrator sent with the installer, which names this laboratory and
 * carries nothing else. Redeeming it tells the machine which facility it is and
 * where the programme lives; it signs nobody in, so the ordinary username and
 * password box above stays exactly where it was.
 *
 * The input accepts the code however it arrives — with or without the AMRSS
 * prefix, in any case, with spaces or hyphens or neither — because the server
 * folds all of that before looking it up, and a form stricter than the thing it
 * posts to is a form that rejects correct answers.
 */
function enrollmentPrompt(onSignedIn: () => Promise<void>): HTMLElement {
  const code = textInput(null, { placeholder: "AMRSS-XXXXX-XXXXX-XXXXX" });
  code.autocapitalize = "characters";
  code.spellcheck = false;
  code.setAttribute("aria-label", "Enrollment code");

  const connect = button("Connect", () => void submit(), "primary", { small: true });
  const result = el("div");

  async function submit(): Promise<void> {
    const typed = code.value.trim();
    if (!typed) {
      result.replaceChildren(notice("warn", "Enter the code your administrator sent you."));
      return;
    }
    connect.disabled = true;
    connect.textContent = "Connecting…";
    const outcome = await api.redeemEnrollmentCode({ code: typed });
    connect.disabled = false;
    connect.textContent = "Connect";

    if (!outcome.ok) {
      // "Wrong code" and "no network" are different problems with different
      // remedies, and telling a laboratory the first when it is the second
      // sends them chasing their administrator over a firewall rule.
      result.replaceChildren(
        notice(
          outcome.reachable === false ? "warn" : "bad",
          outcome.reachable === false
            ? `${outcome.message} Check this computer's internet connection and try again.`
            : outcome.message,
        ),
      );
      return;
    }

    const where = outcome.facility ? `${outcome.facility.name} (${outcome.facility.code})` : "";
    result.replaceChildren(
      notice("ok", `Connected${where ? ` as ${where}` : ""}. Sign in with your AMRSS account.`),
    );
    code.disabled = true;
    connect.disabled = true;
    await onSignedIn();
  }

  code.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void submit();
    }
  });

  return el("div", {
    className: "enrollment-prompt",
    children: [
      el("p", {
        className: "small",
        text: "This computer has not been connected yet. Enter the code your AMR administrator sent with the installer.",
      }),
      el("div", { className: "enrollment-row", children: [code, connect] }),
      result,
    ],
  });
}
