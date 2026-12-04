import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { applyEnrollment, resolveConnection } from "../core/connection";
import {
  DEPLOYMENT_FALLBACK_FILE,
  DEPLOYMENT_FILE,
  readDeploymentDefaults,
} from "../core/deployment";
import { DISCOVERY_PATH, fetchDeployment, redeemEnrollmentCode } from "../core/discovery";
import { LocalStore, type UploaderState } from "../core/store";

/* ===========================================================================
   The address ladder
   ---------------------------------------------------------------------------
   Four layers, and which one wins is the whole of it. The published 0.4.1
   installer shipped `apiUrl: ""` and could not reach anything; these tests are
   what stop each layer from being quietly removed again.
   ========================================================================= */

function directory(): string {
  return mkdtempSync(join(tmpdir(), "amrss-connection-"));
}

function state(overrides: Partial<UploaderState> = {}): UploaderState {
  const store = new LocalStore(directory());
  return { ...store.read(), ...overrides };
}

// -- layer 1 and 2: files -----------------------------------------------------

test("the deployment file beside the application is read", () => {
  const home = directory();
  writeFileSync(
    join(home, DEPLOYMENT_FILE),
    JSON.stringify({ apiUrl: "https://api.example.org/", discoveryUrl: "https://amrss.example.org" }),
  );
  const defaults = readDeploymentDefaults([home]);
  // Trailing slashes are stripped here so no caller has to join against a
  // double slash.
  assert.equal(defaults.apiUrl, "https://api.example.org");
  assert.equal(defaults.discoveryUrl, "https://amrss.example.org");
});

test("a packaged build never falls back to the committed development default", () => {
  const home = directory();
  writeFileSync(
    join(home, DEPLOYMENT_FALLBACK_FILE),
    JSON.stringify({ apiUrl: "http://localhost:8000" }),
  );

  // A shipped installer that silently used localhost would reach a laboratory,
  // fail inside fetch, and present a button that looks broken — strictly worse
  // than the screen saying the machine has not been connected yet.
  assert.equal(readDeploymentDefaults([home], false).apiUrl, "");
  // A checkout, on the other hand, should just work against a local stack.
  assert.equal(readDeploymentDefaults([home], true).apiUrl, "http://localhost:8000");
});

test("a damaged deployment file is treated as absent rather than fatal", () => {
  const home = directory();
  writeFileSync(join(home, DEPLOYMENT_FILE), "{ apiUrl: not json at all ");
  assert.equal(readDeploymentDefaults([home]).apiUrl, "");
});

test("the deployment file fills a fresh installation's state", () => {
  const home = directory();
  writeFileSync(
    join(home, DEPLOYMENT_FILE),
    JSON.stringify({ apiUrl: "https://api.example.org", facilityCode: "AHA-001" }),
  );
  const store = new LocalStore(directory(), readDeploymentDefaults([home]));
  const fresh = store.read();
  assert.equal(fresh.apiUrl, "https://api.example.org");
  assert.equal(fresh.facilityCode, "AHA-001");
  assert.equal(fresh.connectionSource, "installer");
});

test("an address set on the computer survives a later build default", () => {
  const home = directory();
  writeFileSync(join(home, DEPLOYMENT_FILE), JSON.stringify({ apiUrl: "https://new.example.org" }));
  const stateDirectory = directory();
  const store = new LocalStore(stateDirectory, readDeploymentDefaults([home]));
  store.write({ ...store.read(), apiUrl: "https://chosen.example.org", connectionSource: "administrator" });

  const reopened = new LocalStore(stateDirectory, readDeploymentDefaults([home])).read();
  assert.equal(reopened.apiUrl, "https://chosen.example.org");
});

test("the discovery address, unlike the API address, is refreshed from the build", () => {
  // It is how the programme reaches an installation to redirect it, so a stale
  // copy in state would defeat the mechanism exactly when it was needed.
  const home = directory();
  writeFileSync(
    join(home, DEPLOYMENT_FILE),
    JSON.stringify({ discoveryUrl: "https://moved.example.org" }),
  );
  const stateDirectory = directory();
  const first = new LocalStore(stateDirectory);
  first.write({ ...first.read(), discoveryUrl: "https://old.example.org" });

  const reopened = new LocalStore(stateDirectory, readDeploymentDefaults([home])).read();
  assert.equal(reopened.discoveryUrl, "https://moved.example.org");
});

// -- layer 3: discovery, over a real socket -----------------------------------

const servers: { close: () => void }[] = [];
after(() => servers.forEach((server) => server.close()));

/** A throwaway HTTP server, because mocking `fetch` would prove only that the
 * mock was called. */
async function serve(
  handler: (url: string, body: string) => { status: number; body: unknown },
): Promise<string> {
  const { createServer } = await import("node:http");
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const result = handler(request.url ?? "", body);
      response.writeHead(result.status, { "content-type": "application/json" });
      response.end(JSON.stringify(result.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({ close: () => server.close() });
  const address = server.address();
  if (typeof address === "string" || address === null) throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
}

test("discovery reads the programme's document", async () => {
  const origin = await serve((url) =>
    url === DISCOVERY_PATH
      ? {
          status: 200,
          body: {
            api_url: "https://api.example.org",
            web_url: "https://amrss.example.org",
            support_contact: "amr@example.org",
            minimum_uploader_version: "0.4.0",
          },
        }
      : { status: 404, body: { detail: "no" } },
  );

  const result = await fetchDeployment(origin);
  assert.ok(result.ok);
  assert.equal(result.data.apiUrl, "https://api.example.org");
  assert.equal(result.data.supportContact, "amr@example.org");
  assert.equal(result.data.enrollmentCodesEnabled, true);
});

test("a fresh installation adopts the address discovery names", async () => {
  const origin = await serve(() => ({
    status: 200,
    body: { api_url: "https://api.example.org", web_url: "https://amrss.example.org" },
  }));

  const resolved = await resolveConnection(state({ discoveryUrl: origin }));
  assert.equal(resolved.outcome, "adopted-from-discovery");
  assert.equal(resolved.next?.apiUrl, "https://api.example.org");
  assert.equal(resolved.next?.webUrl, "https://amrss.example.org");
  assert.equal(resolved.next?.connectionSource, "discovery");
});

test("the programme can move an installation that followed it before", async () => {
  const origin = await serve(() => ({ status: 200, body: { api_url: "https://moved.example.org" } }));

  const resolved = await resolveConnection(
    state({ apiUrl: "https://old.example.org", discoveryUrl: origin, connectionSource: "installer" }),
  );
  assert.equal(resolved.outcome, "redirected-by-programme");
  assert.equal(resolved.next?.apiUrl, "https://moved.example.org");
});

test("the programme cannot move an address an administrator set", async () => {
  let asked = false;
  const origin = await serve(() => {
    asked = true;
    return { status: 200, body: { api_url: "https://moved.example.org" } };
  });

  const resolved = await resolveConnection(
    state({
      apiUrl: "https://chosen.example.org",
      discoveryUrl: origin,
      connectionSource: "administrator",
    }),
  );
  assert.equal(resolved.outcome, "administrator-address-kept");
  assert.equal(resolved.next, null);
  // And it does not even ask: a message telling an administrator they are wrong
  // about their own network is worse than silence.
  assert.equal(asked, false);
});

test("an unreachable discovery host leaves a working laboratory working", async () => {
  // Port 1 is reserved and nothing listens on it, so this exercises the real
  // failure rather than a simulated one.
  const resolved = await resolveConnection(
    state({ apiUrl: "https://known.example.org", discoveryUrl: "http://127.0.0.1:1" }),
  );
  assert.equal(resolved.outcome, "discovery-unreachable");
  assert.equal(resolved.next, null);
});

test("a reachable document naming no address cannot take a laboratory offline", async () => {
  const origin = await serve(() => ({ status: 200, body: { api_url: "" } }));
  const resolved = await resolveConnection(
    state({ apiUrl: "https://known.example.org", discoveryUrl: origin }),
  );
  assert.equal(resolved.outcome, "already-set");
  assert.equal(resolved.next, null);
});

test("with no address and no discovery, the answer is to ask for a code", async () => {
  const resolved = await resolveConnection(state());
  assert.equal(resolved.outcome, "needs-enrollment");
});

// -- layer 4: the enrollment code ---------------------------------------------

test("redeeming a code yields a facility and the current addresses", async () => {
  const origin = await serve((url, body) => {
    if (url !== "/api/v1/enrollment/redeem") return { status: 404, body: {} };
    assert.equal(JSON.parse(body).code, "amrss k7p3m 9wqrt 2nbvz");
    return {
      status: 200,
      body: {
        facility: { code: "AHA-001", name: "Demo Laboratory 01", district: "D", region: "R" },
        deployment: { api_url: "https://api.example.org", web_url: "https://amrss.example.org" },
      },
    };
  });

  const result = await redeemEnrollmentCode(origin, "amrss k7p3m 9wqrt 2nbvz");
  assert.ok(result.ok);
  assert.equal(result.data.facility.code, "AHA-001");

  const next = applyEnrollment(state({ discoveryUrl: origin }), result.data);
  assert.equal(next.facilityCode, "AHA-001");
  assert.equal(next.facilityName, "Demo Laboratory 01");
  assert.equal(next.apiUrl, "https://api.example.org");
  assert.equal(next.connectionSource, "enrollment-code");
});

test("a refused code is reported as the programme worded it, and as reachable", async () => {
  const origin = await serve(() => ({
    status: 400,
    body: { detail: "That code is not usable. Ask your regional or district AMR administrator." },
  }));

  const result = await redeemEnrollmentCode(origin, "AMRSS-00000-00000-00000");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, /not usable/);
  // `reachable` separates "wrong code" from "no network". Telling a laboratory
  // its code is wrong when the real trouble is a firewall sends them chasing
  // the wrong thing.
  assert.equal(result.reachable, true);
});

test("a code cannot be redeemed by an installation with nowhere to present it", async () => {
  const result = await redeemEnrollmentCode("", "AMRSS-K7P3M-9WQRT-2NBVZ");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reachable, false);
});
