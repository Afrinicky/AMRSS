/**
 * The mapping between WHONET, the uploader and the platform.
 *
 * - the default WHONET file maps completely, with no decision left over;
 * - a code the platform does not hold is a row that needs a decision, with
 *   a suggestion, never a silent loss;
 * - a renamed column is followed, and only when the answer is certain;
 * - the platform's dictionary replaces the shipped copy when it is synced.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { BUILTIN_SCHEME } from "../core/age";
import { isKnown, repairHeaders, suggestCode, suggestColumn, suggestSex } from "../core/automap";
import { emptyValueMaps, recordsAsCorrected, type CorrectionBook } from "../core/corrections";
import {
  applyPlatformDictionary,
  dictionaryState,
  lookupAntibiotic,
  lookupOrganism,
  ORGANISMS,
  retiredName,
  type PlatformDictionary,
} from "../core/dictionary";
import { detectMapping, shippedHeaders } from "../core/fields";
import { automaticCodeMappings, buildMappingOverview } from "../core/mapping-overview";
import { CANDIDATES, type AgentColumn, type WhonetRecord } from "../core/whonet";

/** The columns of the WHONET file the national team supplied as the default. */
const DEMO_COLUMNS = [
  "ROW_IDX", "PATIENT_ID", "SPEC_NUM", "SPEC_TYPE", "FIRST_NAME", "LAST_NAME", "DATE_BIRTH", "SEX",
  "AGE", "DIAGNOSIS", "SPEC_REAS", "DEPARTMENT", "SPEC_DATE", "SPEC_CODE", "DATE_DATA", "ORGANISM",
  "ORG_TYPE", "BETA_LACT", "ESBL", "COMMENT",
];

/** Two of the agents in that file the dictionaries used to lack. */
const DEMO_AGENTS = ["AMP_ND10", "AXS_ND", "GEH_ND120", "CIP_ND5"];

function agentColumns(): AgentColumn[] {
  return DEMO_AGENTS.map((column) => {
    const [code] = column.split("_");
    return {
      column,
      code: code!,
      canonicalCode: code!,
      methodCode: "ND",
      method: "disk",
      potency: null,
    } as unknown as AgentColumn;
  });
}

function record(overrides: Partial<WhonetRecord> = {}): WhonetRecord {
  return {
    key: "1",
    rowIndex: 1,
    patientIdentifier: "P1",
    specimenNumber: "S1",
    specimenDate: new Date(Date.UTC(2026, 6, 1)),
    specimenDateSource: "specimen",
    dateEntered: null,
    sex: "m",
    ageYears: 40,
    dateOfBirth: null,
    careSettingRaw: null,
    careSetting: "unknown",
    ward: null,
    department: null,
    institution: null,
    laboratory: null,
    patientType: null,
    organismCode: "eco",
    organismType: null,
    specimenTypeCode: "ur",
    specimenNumericCode: null,
    specimenReason: null,
    betaLactamase: null,
    esbl: null,
    comment: null,
    clinicalDetails: null,
    readings: [{ antibioticCode: "AMP", column: "AMP_ND10" } as unknown as WhonetRecord["readings"][number]],
    raw: {},
    ...overrides,
  };
}

function book(overrides: Partial<CorrectionBook> = {}): CorrectionBook {
  return {
    corrections: [],
    readingCorrections: [],
    exclusions: [],
    mappings: { organism: {}, specimen: {}, antibiotic: {} },
    valueMaps: emptyValueMaps(),
    origins: {},
    ...overrides,
  } as CorrectionBook;
}

function overview(records: WhonetRecord[], corrections = book()) {
  const headers = shippedHeaders(CANDIDATES);
  return buildMappingOverview({
    headers,
    mapping: detectMapping(headers, DEMO_COLUMNS),
    columns: DEMO_COLUMNS,
    agentColumns: agentColumns(),
    records,
    book: corrections,
    contract: null,
    scheme: BUILTIN_SCHEME,
    dictionaryFromPlatform: false,
    choices: { organism: [], specimen: [], antibiotic: [] },
  });
}

test("every agent in the default WHONET file is in the dictionary", () => {
  for (const code of ["AMP", "AXS", "GEH", "CIP"]) {
    assert.ok(lookupAntibiotic(code), `${code} is missing`);
  }
});

test("the default WHONET file maps completely, with nothing left to decide", () => {
  const result = overview([record()]);
  const headers = result.categories.find((category) => category.key === "headers")!;
  assert.equal(headers.needsDecision, 0, headers.rows.filter((row) => row.status === "needs_decision").map((row) => row.key).join(", "));
  assert.equal(result.needsDecision, 0);
});

test("identifying columns are listed as kept at the laboratory, never as unaccounted for", () => {
  const result = overview([record()]);
  const headers = result.categories.find((category) => category.key === "headers")!;
  const names = headers.rows.filter((row) => row.whonet.value === "FIRST_NAME" || row.whonet.value === "LAST_NAME");
  assert.equal(names.length, 2);
  for (const row of names) {
    assert.equal(row.status, "kept_local");
    assert.equal(row.editable, false);
  }
});

test("the categories are kept apart, in the order the platform groups them", () => {
  const keys = overview([record()]).categories.map((category) => category.key);
  assert.deepEqual(keys, ["headers", "organism", "specimen", "antibiotic", "sex", "careSetting", "ageGroups"]);
});

test("a code the platform does not hold needs a decision, and carries a suggestion", () => {
  const result = overview([record({ organismCode: "escherichia coli" })]);
  const organisms = result.categories.find((category) => category.key === "organism")!;
  const row = organisms.rows.find((entry) => entry.whonet.value === "escherichia coli")!;
  assert.equal(row.status, "needs_decision");
  assert.equal(row.online.state, "missing");
  assert.equal(row.suggestion?.code, "eco");
});

test("a mapping a person made reads as theirs; one the uploader made says so", () => {
  const corrections = book({
    mappings: { organism: { xyz: "eco" }, specimen: {}, antibiotic: {} },
    origins: { "organism:xyz": "auto" },
  });
  const organisms = overview([record({ organismCode: "xyz" })], corrections).categories.find(
    (category) => category.key === "organism",
  )!;
  const row = organisms.rows.find((entry) => entry.whonet.value === "xyz")!;
  assert.equal(row.status, "auto");
  assert.equal(row.uploader.value, "eco");
  assert.equal(row.online.state, "active");
});

test("the uploader maps on its own only what it is sure of", () => {
  const decisions = automaticCodeMappings({
    records: [record({ organismCode: "escherichia coli", sex: "Mal" }), record({ organismCode: "qqqq" })],
    agentColumns: agentColumns(),
    book: book(),
  });
  assert.ok(decisions.some((entry) => entry.kind === "organism" && entry.from === "escherichia coli" && entry.to === "eco"));
  assert.ok(!decisions.some((entry) => entry.from === "qqqq"));
});

test("suggestions name what they are and how sure they are", () => {
  assert.equal(suggestCode("organism", "Escherichia coli")?.confidence, "high");
  assert.equal(suggestCode("organism", "zzzzzz"), null);
  assert.equal(suggestSex("M"), null, "already read as male; nothing to suggest");
  assert.equal(suggestSex("man")?.code, "male");
  assert.equal(isKnown("antibiotic", "AXS"), true);
});

test("a renamed column is followed when the answer is certain", () => {
  const headers = shippedHeaders(CANDIDATES);
  const mapping = detectMapping(headers, DEMO_COLUMNS);
  const renamed = DEMO_COLUMNS.map((column) => (column === "SPEC_DATE" ? "DATE_SPEC" : column));
  // A header whose column vanished, with the programme's alias now in the file.
  const before = { ...mapping, specimenDate: "SPEC_DATE" };
  const { mapping: after, repairs } = repairHeaders(headers, before, renamed);
  const spec = headers.find((header) => header.key === "specimenDate")!;
  if (spec.aliases.some((alias) => alias.toUpperCase() === "DATE_SPEC")) {
    assert.equal(after.specimenDate, "DATE_SPEC");
    assert.ok(repairs.some((repair) => repair.key === "specimenDate"));
  } else {
    assert.equal(after.specimenDate, "SPEC_DATE", "no certain answer, so nothing changes");
  }
});

test("a header deliberately left unset is not answered for the laboratory", () => {
  const headers = shippedHeaders(CANDIDATES);
  const mapping = { ...detectMapping(headers, DEMO_COLUMNS), sex: null };
  const { mapping: after } = repairHeaders(headers, mapping, DEMO_COLUMNS, new Set(["sex"]));
  assert.equal(after.sex, null);
});

test("a column is suggested from the programme's alias first", () => {
  const headers = shippedHeaders(CANDIDATES);
  const organism = headers.find((header) => header.key === "organism")!;
  assert.equal(suggestColumn(organism, DEMO_COLUMNS, new Set())?.column, "ORGANISM");
});

test("the platform's dictionary replaces the shipped copy, and a retired entry keeps its name", () => {
  const dictionary: PlatformDictionary = {
    version: "v-test",
    can_edit: false,
    organisms: [
      {
        code: "eco",
        name: "Escherichia coli",
        kingdom: "bacteria",
        genus: "Escherichia",
        family: null,
        gram_stain: "negative",
        is_enterobacterales: true,
        special_importance: false,
        is_active: true,
      },
      {
        code: "zzz",
        name: "Retired organism",
        kingdom: "bacteria",
        genus: null,
        family: null,
        gram_stain: null,
        is_enterobacterales: false,
        special_importance: false,
        is_active: false,
      },
      {
        code: "new",
        name: "Added online",
        kingdom: "bacteria",
        genus: null,
        family: null,
        gram_stain: null,
        is_enterobacterales: false,
        special_importance: false,
        is_active: true,
      },
    ],
    antibiotics: [
      {
        code: "AMP",
        name: "Ampicillin",
        antimicrobial_class: "penicillin",
        target_kingdom: "bacteria",
        who_aware_category: "Access",
        clsi_agent_code: null,
        display_order: 1,
        is_active: true,
      },
    ],
    specimen_types: [{ code: "ur", name: "Urine", infection_site: "urinary", sterile_site: false, is_active: true }],
    aliases: {},
  };
  try {
    applyPlatformDictionary(dictionary);
    assert.equal(dictionaryState().source, "platform");
    assert.ok(lookupOrganism("new"));
    assert.equal(lookupOrganism("zzz"), null);
    assert.equal(retiredName("organism", "zzz"), "Retired organism");
    assert.equal(ORGANISMS.length, 2);
  } finally {
    applyPlatformDictionary(null);
  }
  assert.equal(dictionaryState().source, "shipped");
  assert.equal(lookupOrganism("new"), null);
});

test("a code whose every record has been corrected no longer asks for a decision", () => {
  const wrong = record({ key: "11", rowIndex: 11, organismCode: "xyz" });
  const before = overview([record(), wrong]);
  assert.equal(before.categories.find((category) => category.key === "organism")!.needsDecision, 1);

  const fixed = book({
    rows: {
      "11": {
        fields: {
          organismCode: {
            field: "organismCode",
            value: "eco",
            originalValue: "xyz",
            note: null,
            at: "2026-12-18T09:00:00Z",
            by: null,
          },
        },
      },
    },
  });
  const after = overview(recordsAsCorrected([record(), wrong], fixed), fixed);
  assert.equal(after.categories.find((category) => category.key === "organism")!.needsDecision, 0);
  assert.equal(after.needsDecision, 0);
});

test("a held-out record's codes are not counted either", () => {
  const wrong = record({ key: "97", rowIndex: 97, organismCode: "xyz" });
  const held = book({ rows: { "97": { fields: {}, excluded: { reason: "test row", at: "2026-12-18T09:00:00Z", by: null } } } });
  const result = overview(recordsAsCorrected([record(), wrong], held), held);
  assert.equal(result.needsDecision, 0);
});
