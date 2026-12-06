import assert from "node:assert/strict";
import { test } from "node:test";

import { describeTransportFailure, transmit } from "../core/payload";

/* ===========================================================================
   Sending, and failing to send
   ---------------------------------------------------------------------------
   A transport error used to be thrown out of `transmit`, past the send handler,
   and into an unhandled rejection in the renderer. The consequence was not a
   crash: it was silence. No entry in the upload log, no message on the Upload
   screen, the "Confirm and send" button left disabled, and "Last upload: never"
   — a facility whose data had never left the building and no way to find that
   out. These tests are what stop that from returning.
   ========================================================================= */

const batch = {
  body: Buffer.from("payload"),
  checksum: "abc123",
  recordHashes: [],
  summary: { isolateCount: 1 },
} as unknown as Parameters<typeof transmit>[2];

/** Swap the global fetch for the duration of one case. */
async function withFetch<T>(
  stub: typeof globalThis.fetch,
  run: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

function transportError(code: string): Error {
  const error = new TypeError("fetch failed");
  (error as { cause?: unknown }).cause = { code };
  return error;
}

test("a connection that cannot be made is reported, not thrown", async () => {
  let calls = 0;
  const result = await withFetch(
    async () => {
      calls += 1;
      throw transportError("ENOTFOUND");
    },
    () => transmit("https://amrss.example", "token", batch),
  );

  assert.equal(result.ok, false);
  assert.equal(result.transportFailure, true);
  assert.equal(result.status, 0);
  assert.match(result.message, /Could not look up https:\/\/amrss\.example/);
  // Retried once: a platform on an instance that sleeps when idle drops the
  // first request of the day while it wakes.
  assert.equal(calls, 2);
});

test("a transport failure that clears on the retry succeeds", async () => {
  let calls = 0;
  const result = await withFetch(
    async () => {
      calls += 1;
      if (calls === 1) throw transportError("ECONNRESET");
      return new Response(
        JSON.stringify({ batch_id: "b-1", status: "accepted", message: "Upload complete." }),
        { status: 202, headers: { "content-type": "application/json" } },
      );
    },
    () => transmit("https://amrss.example", "token", batch),
  );

  assert.equal(result.ok, true);
  assert.equal(result.batchId, "b-1");
  assert.equal(result.batchStatus, "accepted");
  assert.equal(calls, 2);
});

test("a batch the server rejected is not retried", async () => {
  let calls = 0;
  const result = await withFetch(
    async () => {
      calls += 1;
      return new Response(JSON.stringify({ detail: "Checksum mismatch." }), {
        status: 422,
        headers: { "content-type": "application/json" },
      });
    },
    () => transmit("https://amrss.example", "token", batch),
  );

  assert.equal(result.ok, false);
  assert.equal(result.transportFailure, undefined);
  assert.equal(result.message, "Checksum mismatch.");
  // Sending it again would be rejected again, so it is sent once.
  assert.equal(calls, 1);
});

test("each transport failure is named in words a laboratory can act on", () => {
  const url = "https://amrss.example";
  const cases: Array<[string, RegExp]> = [
    ["ECONNREFUSED", /refused the connection/],
    ["ECONNRESET", /cut off while the batch was being sent/],
    ["ETIMEDOUT", /connection timed out/],
    ["EAI_AGAIN", /Could not look up/],
    ["CERT_HAS_EXPIRED", /security certificate/],
  ];
  for (const [code, expected] of cases) {
    assert.match(describeTransportFailure(transportError(code), url), expected, code);
  }

  const timeout = new Error("timed out");
  timeout.name = "TimeoutError";
  assert.match(describeTransportFailure(timeout, url), /did not answer within two minutes/);

  // An unrecognised failure still says the address and carries the detail
  // through, rather than collapsing to "fetch failed".
  assert.match(
    describeTransportFailure(transportError("UND_ERR_WHATEVER"), url),
    /Could not send to https:\/\/amrss\.example.*UND_ERR_WHATEVER/,
  );
});
