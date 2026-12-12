/**
 * Mapping a facility's columns onto the platform's headers.
 *
 * The failure these guard against is the quiet one: a header the programme
 * requires left unanswered, an upload that succeeds, and a field that turns
 * out months later to have never been collected. Every rule here exists
 * because the alternative is silence.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import Database from "better-sqlite3";

import {
  detectMapping,
  mappingProblems,
  shippedHeaders,
  type DataHeader,
} from "../core/fields";
import { evaluateUploadGate } from "../core/schedule";
import {
  CANDIDATES,
  detectProfile,
  mappingFromProfile,
  profileFromMapping,
} from "../core/whonet";

const workspace = mkdtempSync(join(tmpdir(), "amrss-mapping-"));
after(() => rmSync(workspace, { recursive: true, force: true }));

function header(key: string, overrides: Partial<DataHeader> = {}): DataHeader {
  return {
    key,
    label: key,
    description: "",
    group: "specimen",
    groupLabel: "Specimen",
    dataType: "text",
    dataTypeLabel: "Text",
    isRequired: false,
    isBuiltin: true,
    isEssential: false,
    transmission: "local",
    aliases: [],
    displayOrder: 1,
    isActive: true,
    ...overrides,
  };
}

/** A file whose columns are named as a French-configured WHONET names them. */
function makeFile(name: string, columns: string[]): string {
  const path = join(workspace, name);
  const db = new Database(path);
  db.exec(`CREATE TABLE isolates (${columns.map((column) => `"${column}" TEXT`).join(", ")})`);
  db.close();
  return path;
}

/* ------------------------------------------------------------------ *
 * What ships
 * ------------------------------------------------------------------ */

test("the shipped list covers every field the reader knows how to use", () => {
  const shipped = shippedHeaders(CANDIDATES);
  for (const key of Object.keys(CANDIDATES)) {
    assert.ok(
      shipped.some((entry) => entry.key === key),
      `${key} is read by the reader but absent from the shipped headers`,
    );
  }
});

test("the shipped list marks the four the reader cannot work without", () => {
  const essential = shippedHeaders(CANDIDATES)
    .filter((entry) => entry.isEssential)
    .map((entry) => entry.key)
    .sort();
  assert.deepEqual(essential, ["organism", "patientIdentifier", "specimenDate", "specimenType"]);
});

test("no shipped header is transmitted unless it is one of the six", () => {
  const transmitted = shippedHeaders(CANDIDATES)
    .filter((entry) => entry.transmission === "surveillance")
    .map((entry) => entry.key)
    .sort();
  assert.deepEqual(transmitted, [
    "ageYears",
    "careSetting",
    "organism",
    "sex",
    "specimenDate",
    "specimenType",
  ]);
});

/* ------------------------------------------------------------------ *
 * Detection against the programme's own alias list
 * ------------------------------------------------------------------ */

test("detection uses the programme's column names, not the installer's", () => {
  // The point of the registry: a national configuration that calls the
  // specimen date DATE_PRELEVEMENT is taught once, centrally, rather than
  // waiting for a release.
  const path = makeFile("french.sqlite", [
    "NO_DOSSIER",
    "DATE_PRELEVEMENT",
    "TYPE_PRELEVEMENT",
    "GERME",
  ]);

  const registry = [
    header("patientIdentifier", { isRequired: true, isEssential: true, aliases: ["NO_DOSSIER"] }),
    header("specimenDate", { isRequired: true, isEssential: true, aliases: ["DATE_PRELEVEMENT"] }),
    header("specimenType", { isRequired: true, isEssential: true, aliases: ["TYPE_PRELEVEMENT"] }),
    header("organism", { isRequired: true, isEssential: true, aliases: ["GERME"] }),
  ];

  const detection = detectProfile(path, registry);
  assert.deepEqual(detection.unmappedRequired, []);
  assert.equal(detection.profile?.specimenDate, "DATE_PRELEVEMENT");
  assert.equal(detection.profile?.organism, "GERME");
});

test("the same file is unreadable against the shipped list, which is the point", () => {
  const path = makeFile("french-2.sqlite", [
    "NO_DOSSIER",
    "DATE_PRELEVEMENT",
    "TYPE_PRELEVEMENT",
    "GERME",
  ]);
  const detection = detectProfile(path);
  assert.equal(detection.profile, null);
  assert.ok(detection.unmappedRequired.length > 0);
  // And it still offers a screen to map it by hand, rather than a dead end.
  assert.deepEqual(detection.availableColumns, [
    "NO_DOSSIER",
    "DATE_PRELEVEMENT",
    "TYPE_PRELEVEMENT",
    "GERME",
  ]);
  assert.equal(detection.headers.length > 0, true);
});

test("detection proposes a mapping rather than deciding one", () => {
  const mapping = detectMapping(
    [header("specimenDate", { aliases: ["SPEC_DATE", "DATE_SPEC"] }), header("ward", { aliases: ["WARD"] })],
    ["DATE_SPEC", "ORGANISM"],
  );
  assert.equal(mapping.specimenDate, "DATE_SPEC");
  assert.equal(mapping.ward, null);
});

test("a column name is matched whatever case the configuration typed it in", () => {
  const mapping = detectMapping([header("organism", { aliases: ["ORGANISM"] })], ["Organism"]);
  assert.equal(mapping.organism, "Organism");
});

/* ------------------------------------------------------------------ *
 * What the screen refuses
 * ------------------------------------------------------------------ */

test("a compulsory header with no column is refused", () => {
  const problems = mappingProblems(
    [header("careSetting", { label: "Care setting", isRequired: true })],
    { careSetting: null },
    ["WARD_TYPE"],
  );
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.reason, "unmapped");
});

test("an optional header left unmapped is a decision, not a fault", () => {
  const problems = mappingProblems([header("esbl")], { esbl: null }, ["ESBL"]);
  assert.deepEqual(problems, []);
});

test("a header pointed at a column the file does not have is refused", () => {
  // The profile carried over from a file whose columns have since changed.
  const problems = mappingProblems([header("ward")], { ward: "WARD_NAME" }, ["WARD"]);
  assert.equal(problems[0]?.reason, "absent");
});

test("two headers on one column are reported", () => {
  const problems = mappingProblems(
    [header("ward", { label: "Ward" }), header("department", { label: "Department" })],
    { ward: "LOCATION", department: "LOCATION" },
    ["LOCATION"],
  );
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.reason, "duplicate");
  assert.match(problems[0]?.detail ?? "", /Ward and Department/);
});

test("a retired header is not asked for", () => {
  const problems = mappingProblems(
    [header("esbl", { isRequired: true, isActive: false })],
    { esbl: null },
    ["ESBL"],
  );
  assert.deepEqual(problems, []);
});

/* ------------------------------------------------------------------ *
 * From mapping to profile
 * ------------------------------------------------------------------ */

const COMPLETE = {
  patientIdentifier: "PATIENT_ID",
  specimenDate: "SPEC_DATE",
  specimenType: "SPEC_TYPE",
  organism: "ORGANISM",
};

test("a confirmed mapping becomes the profile the reader uses", () => {
  const profile = profileFromMapping(
    { ...COMPLETE, careSetting: "WARD_TYPE", ward: null },
    { table: "isolates" },
  );
  assert.equal(profile?.table, "isolates");
  assert.equal(profile?.careSetting, "WARD_TYPE");
  assert.equal(profile?.ward, null);
  assert.equal(profile?.resultLayout, "wide");
});

test("no profile is built without the four the reader cannot work without", () => {
  assert.equal(profileFromMapping({ ...COMPLETE, organism: null }, { table: "isolates" }), null);
});

test("a programme-defined header is kept apart from the reader's own fields", () => {
  const profile = profileFromMapping(
    { ...COMPLETE, custom_specimenVolume: "SPEC_VOL" },
    { table: "isolates" },
  );
  assert.deepEqual(profile?.customColumns, { custom_specimenVolume: "SPEC_VOL" });
  assert.equal("custom_specimenVolume" in (profile ?? {}), false);
});

test("clinical details are the reader's own field, so they cannot be transmitted", () => {
  // Free text the bench wrote about why the specimen was taken. It is read, it
  // is shown on the bench record, and it is kept on this machine: a header the
  // reader owns has no route into `customColumns`, which is the only thing a
  // programme can mark for transmission.
  const profile = profileFromMapping(
    { ...COMPLETE, clinicalDetails: "CLINICAL_DETAILS" },
    { table: "isolates" },
  );
  assert.equal(profile?.clinicalDetails, "CLINICAL_DETAILS");
  assert.equal(profile?.customColumns, undefined);
});

test("a stored profile reads back as the mapping that produced it", () => {
  const mapping = { ...COMPLETE, careSetting: "WARD_TYPE", custom_volume: "SPEC_VOL" };
  const profile = profileFromMapping(mapping, { table: "isolates" });
  const read = mappingFromProfile(profile!);
  for (const [key, value] of Object.entries(mapping)) {
    assert.equal(read[key], value, `${key} did not survive the round trip`);
  }
  // And the profile's own machinery is not mistaken for a mapped column.
  assert.equal("table" in read, false);
  assert.equal("resultLayout" in read, false);
});

/* ------------------------------------------------------------------ *
 * What an incomplete mapping stops
 * ------------------------------------------------------------------ */

const GATE = {
  signedIn: true,
  online: true,
  setupComplete: true,
  blockingFindings: 0,
  recordsReady: 12,
  requireValidation: true,
  requireSignOff: false,
  approvalCurrent: true,
};

test("an incomplete mapping holds the upload", () => {
  const gate = evaluateUploadGate({ ...GATE, mappingComplete: false });
  assert.equal(gate.allowed, false);
  assert.equal(gate.code, "mapping_incomplete");
});

test("a complete mapping does not hold it", () => {
  assert.equal(evaluateUploadGate({ ...GATE, mappingComplete: true }).allowed, true);
});

test("an uploader from before the mapping screen is not held", () => {
  // `mappingComplete` absent means a caller that does not know about the
  // registry. Treating silence as a failure would stop every upload on the
  // day this shipped.
  assert.equal(evaluateUploadGate(GATE).allowed, true);
});
