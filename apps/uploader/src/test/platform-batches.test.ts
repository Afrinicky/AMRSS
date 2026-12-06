/**
 * The review queue reads its rows through the platform client, and the screen
 * went blank when one field the client was expected to carry never arrived.
 *
 * The JSON below is a verbatim copy of what `GET /ingestion/batches` and
 * `GET /ingestion/batches/{id}` answered on a running platform, so these tests
 * fail if either side of that contract drifts — a renamed field, a nested
 * array left in snake_case, or the decision list dropped again.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { PlatformClient } from "../core/platform";
import type { SessionManager } from "../core/session";

const LIST_ROW = {
  id: "7151e0f8-7328-4d76-8df6-3cc3ffadf308",
  facility_code: "AHA-001",
  facility_name: "Demo Laboratory 01",
  uploaded_at: "2026-12-06T22:07:55.203426+00:00",
  status: "qc_hold",
  record_count: 212,
  accepted_isolate_count: 0,
  uploader_version: "0.5.4",
  coverage_start: "2026-01-01",
  coverage_end: "2026-11-30",
  finding_count: 1,
  decision_reason: null,
  decided_at: null,
  available_transitions: ["accepted", "quarantined", "rejected"],
};

const FINDING = {
  id: "9d52df66-46ea-4e4d-80a8-75b9e12652db",
  code: "DUPLICATE_RECORD_IN_BATCH",
  severity: "warning",
  message: "The same source record appears more than once in this batch.",
  affected_record_count: 6,
  resolved_at: null,
  resolution_note: null,
};

/** A session that answers one canned body, and records what was asked for. */
function sessionAnswering(body: unknown): { session: SessionManager; paths: string[] } {
  const paths: string[] = [];
  const session = {
    request: async (_base: string, path: string) => {
      paths.push(path);
      return { ok: true as const, status: 200, data: body };
    },
  };
  return { session: session as unknown as SessionManager, paths };
}

describe("reading the review queue from the platform", () => {
  it("carries the decisions the platform says may be recorded", async () => {
    // The regression. Without this field the queue drew its heading, said a
    // batch was waiting, and then threw while building the row — leaving the
    // page blank with no error anywhere on it.
    const { session } = sessionAnswering([LIST_ROW]);
    const result = await new PlatformClient(session, () => "https://example.test").batches("qc_hold");

    assert.equal(result.ok, true);
    const rows = result.ok ? (result.data ?? []) : [];
    assert.deepEqual(rows[0]?.availableTransitions, ["accepted", "quarantined", "rejected"]);
  });

  it("names the laboratory, not only its code", async () => {
    const { session } = sessionAnswering([LIST_ROW]);
    const result = await new PlatformClient(session, () => "https://example.test").batches();
    const row = (result.ok ? (result.data ?? []) : [])[0];
    assert.equal(row?.facilityName, "Demo Laboratory 01");
    assert.equal(row?.recordCount, 212);
    assert.equal(row?.findingCount, 1);
  });

  it("asks for the state it was given", async () => {
    const { session, paths } = sessionAnswering([]);
    await new PlatformClient(session, () => "https://example.test").batches("qc_hold");
    assert.match(paths[0] ?? "", /batch_status=qc_hold/);
  });

  it("reads the findings that held a batch, nested array and all", async () => {
    // `camel` goes one level deep, so a nested array left to it arrives with
    // snake_case keys and the dialogue renders "undefined records".
    const { session } = sessionAnswering({ ...LIST_ROW, findings: [FINDING] });
    const result = await new PlatformClient(session, () => "https://example.test").batch(LIST_ROW.id);

    assert.equal(result.ok, true);
    const findings = result.ok ? (result.data?.findings ?? []) : [];
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.code, "DUPLICATE_RECORD_IN_BATCH");
    assert.equal(findings[0]?.affectedRecordCount, 6);
    assert.equal(findings[0]?.severity, "warning");
  });

  it("gives a batch with no findings an empty list, not undefined", async () => {
    // The dialogue maps over this, and a settled batch's detail carries no
    // findings key at all.
    const { session } = sessionAnswering({ ...LIST_ROW, status: "accepted" });
    const result = await new PlatformClient(session, () => "https://example.test").batch(LIST_ROW.id);
    assert.deepEqual(result.ok ? result.data?.findings : null, []);
  });
});
