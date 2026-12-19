import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { test } from "node:test";

import {
  assertNoDirectIdentifiers,
  deriveLinkageKeys,
  bandAge,
  computeLinkageKey,
  computeSourceRecordHash,
  deidentify,
  normaliseCareSetting,
  normaliseIdentifier,
  normaliseResult,
  normaliseSex,
  saltFingerprint,
  saltMatchesFingerprint,
  type SourceIsolate,
} from "../core/deidentify";
import { batchIdentifiers, buildBatch, countWaiting } from "../core/payload";

const SALT = Buffer.from("0".repeat(64), "hex");
const OTHER_SALT = Buffer.from("1".repeat(64), "hex");
const FUNGI = new Set(["cal", "cgl"]);

function source(overrides: Partial<SourceIsolate> = {}): SourceIsolate {
  return {
    patientIdentifier: "HOSP-00123",
    specimenDate: new Date(Date.UTC(2026, 6, 15)),
    sex: "F",
    ageYears: 34,
    dateOfBirth: new Date(Date.UTC(1992, 2, 3)),
    careSetting: "IPD",
    organismCode: "ECO",
    specimenTypeCode: "UR",
    specimenNumber: "LAB-9001",
    results: [
      {
        antibioticCode: "CIP",
        result: "R",
        micValue: null,
        micOperator: null,
        zoneDiameterMm: 12,
        testMethod: "disk",
      },
    ],
    ...overrides,
  };
}

const options = { salt: SALT, facilityCode: "TEST-001", fungalOrganismCodes: FUNGI };

test("the linkage key is stable for the same patient and salt", () => {
  assert.equal(computeLinkageKey("HOSP-1", SALT), computeLinkageKey("HOSP-1", SALT));
});

test("the linkage key is insensitive to case and surrounding whitespace", () => {
  assert.equal(computeLinkageKey("  hosp-1 ", SALT), computeLinkageKey("HOSP-1", SALT));
});

test("different salts produce unrelated keys for the same patient", () => {
  assert.notEqual(computeLinkageKey("HOSP-1", SALT), computeLinkageKey("HOSP-1", OTHER_SALT));
});

test("the linkage key does not contain the patient identifier", () => {
  const key = computeLinkageKey("HOSP-00123", SALT);
  assert.ok(!key.includes("00123"));
  assert.match(key, /^[0-9a-f]{64}$/);
});

test("an empty patient identifier is refused rather than hashed to a shared key", () => {
  // Hashing "" would give every unidentified isolate the same linkage key, and
  // deduplication would then collapse unrelated patients into one.
  assert.throws(() => computeLinkageKey("   ", SALT), /empty patient identifier/);
});

test("the source record hash is derived from the linkage key, not the raw identifier", () => {
  // The hash is transmitted. Building it from the identifier would ship a hash
  // of that identifier salted only by public information.
  const viaKey = computeSourceRecordHash(
    computeLinkageKey("HOSP-1", SALT),
    "LAB-1",
    new Date(Date.UTC(2026, 0, 1)),
    "eco",
  );
  const viaOtherSalt = computeSourceRecordHash(
    computeLinkageKey("HOSP-1", OTHER_SALT),
    "LAB-1",
    new Date(Date.UTC(2026, 0, 1)),
    "eco",
  );
  assert.notEqual(viaKey, viaOtherSalt);
});

test("age is banded, and exact age is omitted unless explicitly approved", () => {
  const record = deidentify(source({ ageYears: 34 }), options);
  assert.equal(record.age_band, "30-34");
  assert.equal("age_exact_years" in record, false);

  const withExact = deidentify(source({ ageYears: 34 }), { ...options, retainExactAge: true });
  assert.equal(withExact.age_exact_years, 34);
});

test("age bands cover the boundaries", () => {
  const on = new Date(Date.UTC(2026, 0, 1));
  assert.equal(bandAge(1, null, on), "1-4");
  assert.equal(bandAge(4, null, on), "1-4");
  assert.equal(bandAge(5, null, on), "5-9");
  assert.equal(bandAge(14, null, on), "10-14");
  assert.equal(bandAge(15, null, on), "15-19");
  assert.equal(bandAge(44, null, on), "40-44");
  assert.equal(bandAge(79, null, on), "75-79");
  assert.equal(bandAge(80, null, on), "80+");
  assert.equal(bandAge(104, null, on), "80+");
  assert.equal(bandAge(null, null, on), "unknown");
  assert.equal(bandAge(-1, null, on), "unknown");
  assert.equal(bandAge(200, null, on), "unknown");
});

test("an age of nought without a date of birth is under one, not a neonate", () => {
  // WHONET's AGE column holds whole years, so a 0 could be two days or eleven
  // months. The band says which precision the facility actually has.
  const on = new Date(Date.UTC(2026, 0, 1));
  assert.equal(bandAge(0, null, on), "<1y");
  assert.equal(deidentify(source({ ageYears: 0, dateOfBirth: null }), options).age_band, "<1y");
});

test("a date of birth separates the neonate from the infant", () => {
  const on = new Date(Date.UTC(2026, 6, 15));
  assert.equal(bandAge(null, new Date(Date.UTC(2026, 6, 14)), on), "<28d");
  assert.equal(bandAge(null, new Date(Date.UTC(2026, 5, 18)), on), "<28d");
  assert.equal(bandAge(null, new Date(Date.UTC(2026, 5, 16)), on), "1-11m");
  assert.equal(bandAge(null, new Date(Date.UTC(2025, 7, 1)), on), "1-11m");
  assert.equal(bandAge(null, new Date(Date.UTC(2025, 6, 15)), on), "1-4");
  // The date of birth is the finer fact, so it outranks a rounded age column.
  assert.equal(bandAge(0, new Date(Date.UTC(2026, 6, 1)), on), "<28d");
  assert.equal(bandAge(1, new Date(Date.UTC(2026, 6, 1)), on), "<28d");
});

test("an unusable date of birth falls back to the recorded age", () => {
  const on = new Date(Date.UTC(2026, 0, 1));
  // Born after the specimen was taken: a data-entry error, not a newborn.
  assert.equal(bandAge(37, new Date(Date.UTC(2027, 0, 1)), on), "35-39");
  assert.equal(bandAge(37, new Date(Number.NaN), on), "35-39");
  assert.equal(bandAge(null, new Date(Date.UTC(2027, 0, 1)), on), "unknown");
});

test("age is derived from date of birth when no age column exists", () => {
  const record = deidentify(
    source({ ageYears: null, dateOfBirth: new Date(Date.UTC(1960, 0, 1)) }),
    options,
  );
  assert.equal(record.age_band, "65-69");
});

test("the date of birth itself never appears in the output", () => {
  const record = deidentify(source(), options);
  assert.equal(JSON.stringify(record).includes("1992"), false);
});

test("the output carries no field outside the permitted set", () => {
  const record = deidentify(source(), options);
  assert.deepEqual(Object.keys(record).sort(), [
    "age_band",
    "ast_results",
    "care_setting",
    "content_hash",
    "organism_code",
    "organism_kingdom",
    "patient_linkage_key",
    "sex",
    "source_record_hash",
    "specimen_date",
    "specimen_type_code",
  ]);
});

test("an unexpected source field has nowhere to go", () => {
  // Construction is by allow-list, so extra input is inert rather than leaked.
  const contaminated = {
    ...source(),
    patientName: "Ama Mensah",
    ward: "Ward 3B",
    phone: "0244000000",
  } as SourceIsolate;

  const serialised = JSON.stringify(deidentify(contaminated, options));
  assert.equal(serialised.includes("Mensah"), false);
  assert.equal(serialised.includes("Ward"), false);
  assert.equal(serialised.includes("0244000000"), false);
});

test("fungal organisms are classified from the dictionary", () => {
  assert.equal(deidentify(source({ organismCode: "CAL" }), options).organism_kingdom, "fungi");
  assert.equal(deidentify(source({ organismCode: "ECO" }), options).organism_kingdom, "bacteria");
});

test("sex and care setting are normalised from common WHONET encodings", () => {
  assert.equal(normaliseSex("M"), "male");
  assert.equal(normaliseSex("female"), "female");
  assert.equal(normaliseSex("2"), "female");
  assert.equal(normaliseSex("unknown-value"), "unknown");
  assert.equal(normaliseSex(null), "unknown");

  assert.equal(normaliseCareSetting("in"), "IPD");
  assert.equal(normaliseCareSetting("OUTPATIENT"), "OPD");
  assert.equal(normaliseCareSetting("clinic"), "unknown");
});

test("an unrecognised result becomes not-interpretable rather than being dropped", () => {
  // Dropping it would shrink the denominator and make transmitted counts
  // irreconcilable with the laboratory's own records.
  assert.equal(normaliseResult("S"), "S");
  assert.equal(normaliseResult("resistant"), "R");
  assert.equal(normaliseResult("SDD"), "SDD");
  assert.equal(normaliseResult("*contaminated*"), "NI");
  assert.equal(normaliseResult(""), null);
  assert.equal(normaliseResult(null), null);
});

test("an agent that was never set up is absent, not not-interpretable", () => {
  const record = deidentify(
    source({
      results: [
        {
          antibioticCode: "CIP",
          result: null,
          micValue: null,
          micOperator: null,
          zoneDiameterMm: null,
          testMethod: null,
        },
      ],
    }),
    options,
  );
  assert.equal(record.ast_results.length, 0);
});

test("a repeated agent on one isolate is kept once", () => {
  const record = deidentify(
    source({
      results: [
        { antibioticCode: "CIP", result: "R", micValue: null, micOperator: null, zoneDiameterMm: null, testMethod: null },
        { antibioticCode: "cip", result: "S", micValue: null, micOperator: null, zoneDiameterMm: null, testMethod: null },
      ],
    }),
    options,
  );
  assert.equal(record.ast_results.length, 1);
});

test("the identifier guard catches a forbidden field anywhere in the payload", () => {
  assert.throws(
    () => assertNoDirectIdentifiers({ isolates: [{ ok: 1, patient_name: "X" }] }),
    /may identify a patient/,
  );
  assert.throws(
    () => assertNoDirectIdentifiers({ a: { b: [{ dateOfBirth: "1990-01-01" }] } }),
    /may identify a patient/,
  );
  assert.doesNotThrow(() => assertNoDirectIdentifiers({ isolates: [{ age_band: "25-29" }] }));
});

test("a built batch passes the identifier guard and compresses to a checksummed body", () => {
  const batch = buildBatch("TEST-001", [source(), source({ patientIdentifier: "HOSP-2" })], options);

  assert.equal(batch.summary.isolateCount, 2);
  assert.match(batch.checksum, /^[0-9a-f]{64}$/);
  assert.equal(batch.records.length, 2);
  assert.equal(batch.summary.coverageStart, "2026-07-15");
});

test("records already accepted are not resent", () => {
  const first = buildBatch("TEST-001", [source()], options);
  const again = () =>
    buildBatch("TEST-001", [source()], {
      ...options,
      alreadySent: new Set(first.records.map((record) => record.hash)),
    });

  assert.throws(again, /Nothing new to send/);
});

test("a salt fingerprint detects a replaced salt file", () => {
  const salt = randomBytes(32);
  assert.ok(saltMatchesFingerprint(salt, saltFingerprint(salt)));
  assert.equal(saltMatchesFingerprint(randomBytes(32), saltFingerprint(salt)), false);
});

/* --- The history a facility agreed to contribute -------------------------- */

test("a facility's history window holds back the years it did not agree to", () => {
  const old2024 = source({
    patientIdentifier: "HOSP-2024",
    specimenNumber: "LAB-2024",
    specimenDate: new Date(Date.UTC(2024, 10, 2)),
  });
  const first2025 = source({
    patientIdentifier: "HOSP-2025",
    specimenNumber: "LAB-2025",
    specimenDate: new Date(Date.UTC(2025, 0, 1)),
  });

  const batch = buildBatch("TEST-001", [old2024, first2025, source()], {
    ...options,
    earliestSpecimenDate: new Date(Date.UTC(2025, 0, 1)),
  });

  // The boundary date itself is contributed: "from 1 January 2025" includes
  // the first of January.
  assert.equal(batch.summary.isolateCount, 2);
  assert.equal(batch.summary.skippedBeforeHistoryStart, 1);
  assert.equal(batch.summary.coverageStart, "2025-01-01");
});

test("with no history window every year in the files is contributed", () => {
  const batch = buildBatch(
    "TEST-001",
    [source({ patientIdentifier: "A", specimenDate: new Date(Date.UTC(2025, 0, 2)) }), source()],
    options,
  );

  assert.equal(batch.summary.isolateCount, 2);
  assert.equal(batch.summary.skippedBeforeHistoryStart, 0);
});

test("a window that excludes everything says so, rather than reporting nothing new", () => {
  assert.throws(
    () =>
      buildBatch("TEST-001", [source()], {
        ...options,
        earliestSpecimenDate: new Date(Date.UTC(2027, 0, 1)),
      }),
    /dated before the start of the history/,
  );
});

/* ------------------------------------------------------------------ *
 * Supplying keys instead of deriving them inline.
 *
 * The whole point of the keyring is that it changes how long a batch takes
 * and nothing else. These are the tests that hold it to that.
 * ------------------------------------------------------------------ */

test("a batch built from supplied keys is identical to one that derived its own", async () => {
  const sources = [
    source(),
    source({ patientIdentifier: "HOSP-2", organismCode: "SAU" }),
    source({ patientIdentifier: "hosp-00123", specimenNumber: "LAB-9002" }),
  ];

  const derived = buildBatch("TEST-001", sources, options);
  const supplied = buildBatch("TEST-001", sources, {
    ...options,
    linkageKeys: await deriveLinkageKeys(batchIdentifiers(sources), SALT),
  });

  assert.deepEqual(supplied.records, derived.records);

  // Everything but the compressed size, which is not a function of the keys:
  // the payload carries the moment it was generated, and gzip turns a
  // different timestamp into a byte more or less.
  const { compressedBytes: _a, ...suppliedSummary } = supplied.summary;
  const { compressedBytes: _b, ...derivedSummary } = derived.summary;
  assert.deepEqual(suppliedSummary, derivedSummary);
});

test("a key supplied for the wrong salt is not quietly accepted as right", async () => {
  // Not a configuration this code can reach — the keyring is keyed on the salt
  // — but the consequence is severe enough to pin: keys travel, so a batch
  // built with the wrong ones links a patient to nobody and nothing says so.
  const sources = [source()];
  const wrong = await deriveLinkageKeys(batchIdentifiers(sources), OTHER_SALT);
  const batch = buildBatch("TEST-001", sources, { ...options, linkageKeys: wrong });

  assert.notDeepEqual(batch.records, buildBatch("TEST-001", sources, options).records);
});

test("batchIdentifiers names each patient once, and only those that would be sent", () => {
  const sources = [
    source({ patientIdentifier: "HOSP-1", specimenDate: new Date(Date.UTC(2024, 0, 10)) }),
    source({ patientIdentifier: "HOSP-2", specimenDate: new Date(Date.UTC(2026, 0, 10)) }),
    source({ patientIdentifier: " hosp-2 ", specimenDate: new Date(Date.UTC(2026, 5, 10)) }),
  ];

  assert.deepEqual([...batchIdentifiers(sources)].sort(), ["HOSP-1", "HOSP-2"]);
  // A patient whose only isolates predate the history the facility
  // contributes costs no derivation at all.
  assert.deepEqual([...batchIdentifiers(sources, new Date(Date.UTC(2025, 0, 1)))], ["HOSP-2"]);
});

/* ------------------------------------------------------------------ *
 * Programme-defined headers
 *
 * The registry lets a superadmin add a header. These are the tests that the
 * addition cannot quietly widen what leaves the building: a value travels
 * because its header was marked for transmission, and for no other reason.
 * ------------------------------------------------------------------ */

test("a mapped value is not transmitted unless its header was marked for it", () => {
  const record = deidentify(source({ customValues: { custom_volumeMl: "4" } }), options);
  assert.equal(record.custom_fields, undefined);
});

test("a header marked for transmission carries its value", () => {
  const record = deidentify(source({ customValues: { custom_volumeMl: "4" } }), {
    ...options,
    transmittedCustomFields: new Set(["custom_volumeMl"]),
  });
  assert.deepEqual(record.custom_fields, { custom_volumeMl: "4" });
});

test("only the marked headers travel, not every header the facility mapped", () => {
  const record = deidentify(
    source({ customValues: { custom_volumeMl: "4", custom_requestingDoctor: "Mensah" } }),
    { ...options, transmittedCustomFields: new Set(["custom_volumeMl"]) },
  );
  assert.deepEqual(record.custom_fields, { custom_volumeMl: "4" });
});

test("a marked header the facility did not map adds nothing", () => {
  const record = deidentify(source({ customValues: { custom_volumeMl: "4" } }), {
    ...options,
    transmittedCustomFields: new Set(["custom_volumeMl", "custom_volume"]),
  });
  assert.deepEqual(record.custom_fields, { custom_volumeMl: "4" });
});

test("a blank value is omitted rather than transmitted as an empty string", () => {
  const record = deidentify(source({ customValues: { custom_volumeMl: "   " } }), {
    ...options,
    transmittedCustomFields: new Set(["custom_volumeMl"]),
  });
  assert.equal(record.custom_fields, undefined);
});

test("a long value is capped at what the platform will store", () => {
  const record = deidentify(source({ customValues: { custom_note: "x".repeat(900) } }), {
    ...options,
    transmittedCustomFields: new Set(["custom_note"]),
  });
  assert.equal(record.custom_fields?.["custom_note"]?.length, 512);
});

test("a header naming a direct identifier is refused, not transmitted", () => {
  // The registry cannot stop somebody labelling a field "Patient name" and
  // marking it transmitted. What it cannot do is make the uploader send it:
  // SDD 3.1 is not a default a settings screen may override.
  assert.throws(
    () =>
      deidentify(source({ customValues: { custom_patientName: "Ama Mensah" } }), {
        ...options,
        transmittedCustomFields: new Set(["custom_patientName"]),
      }),
    /names a direct patient identifier/,
  );
});

test("the refusal covers the fields SDD 3.1 holds back, not only names", () => {
  for (const key of ["custom_ward", "custom_bed", "custom_doctor", "custom_dob"]) {
    assert.throws(
      () =>
        deidentify(source({ customValues: { [key]: "x" } }), {
          ...options,
          transmittedCustomFields: new Set([key]),
        }),
      /names a direct patient identifier/,
      key,
    );
  }
});

test("the payload assertion still catches such a key if one ever reached it", () => {
  assert.throws(
    () => assertNoDirectIdentifiers({ custom_fields: { custom_patientName: "Ama Mensah" } }),
    /may identify a patient/,
  );
});

test("the batch carries the marked headers through to the transmitted body", () => {
  const batch = buildBatch(
    "TEST-001",
    [source({ customValues: { custom_volumeMl: "4", custom_doctorNote: "seen" } })],
    { ...options, transmittedCustomFields: new Set(["custom_volumeMl"]) },
  );
  // Read from the compressed body, which is what actually crosses the network.
  const sent = JSON.parse(gunzipSync(batch.body).toString("utf8")) as {
    isolates: Array<{ custom_fields?: Record<string, string> }>;
  };
  assert.deepEqual(sent.isolates[0]!.custom_fields, { custom_volumeMl: "4" });
  assert.ok(!gunzipSync(batch.body).toString("utf8").includes("seen"));
});

/* ------------------------------------------------------------------ *
 * Counting what is waiting
 *
 * The tray and the popup both ask this on every file change, so it must be
 * exact without paying for a key derivation. The shortcut is that a patient
 * with no derived key can have sent nothing.
 * ------------------------------------------------------------------ */

test("with nothing sent and no keys derived, everything is waiting", () => {
  const sources = [source(), source({ patientIdentifier: "HOSP-2" })];
  assert.deepEqual(countWaiting(sources, { known: new Map(), sent: new Set() }), {
    total: 2,
    fresh: 2,
    amended: 0,
    regrouped: 0,
    alreadySent: 0,
    beforeHistoryStart: 0,
  });
});

test("a record already sent is not counted", () => {
  const sources = [source()];
  const batch = buildBatch("TEST-001", sources, options);
  const known = new Map([
    [normaliseIdentifier("HOSP-00123"), computeLinkageKey("HOSP-00123", SALT)],
  ]);

  assert.deepEqual(
    countWaiting(sources, { known, sent: new Set(batch.records.map((entry) => entry.hash)) }),
    { total: 0, fresh: 0, amended: 0, regrouped: 0, alreadySent: 1, beforeHistoryStart: 0 },
  );
});

test("a new record for a patient already known is counted", () => {
  const sent = source();
  const fresh = source({ specimenNumber: "LAB-9002" });
  const batch = buildBatch("TEST-001", [sent], options);
  const known = new Map([
    [normaliseIdentifier("HOSP-00123"), computeLinkageKey("HOSP-00123", SALT)],
  ]);

  assert.deepEqual(
    countWaiting([sent, fresh], {
      known,
      sent: new Set(batch.records.map((entry) => entry.hash)),
    }),
    { total: 1, fresh: 1, amended: 0, regrouped: 0, alreadySent: 1, beforeHistoryStart: 0 },
  );
});

test("the history floor is applied, as it is when the batch is built", () => {
  const old = source({ specimenDate: new Date(Date.UTC(2024, 0, 5)) });
  const recent = source({ specimenNumber: "LAB-9003" });

  assert.deepEqual(
    countWaiting([old, recent], {
      known: new Map(),
      sent: new Set(),
      earliestSpecimenDate: new Date(Date.UTC(2026, 0, 1)),
    }),
    { total: 1, fresh: 1, amended: 0, regrouped: 0, alreadySent: 0, beforeHistoryStart: 1 },
  );
});

test("the count agrees with what the batch actually carries", () => {
  // The property that matters: the cheap count and the expensive build must
  // not disagree, or the tray says two are waiting and the upload sends three.
  const sources = [
    source(),
    source({ patientIdentifier: "HOSP-2" }),
    source({ patientIdentifier: "HOSP-3" }),
  ];
  const first = buildBatch("TEST-001", [sources[0]!], options);
  const known = new Map([
    [normaliseIdentifier("HOSP-00123"), computeLinkageKey("HOSP-00123", SALT)],
  ]);
  const sent = new Set(first.records.map((entry) => entry.hash));

  const counted = countWaiting(sources, { known, sent });
  const built = buildBatch("TEST-001", sources, { ...options, alreadySent: sent });

  assert.equal(counted.total, built.summary.isolateCount);
});

/* ------------------------------------------------------------------ *
 * Corrections made at the bench
 *
 * A record is identified by its patient, specimen and organism; none of those
 * change when a laboratory fixes a susceptibility reading. Without a second
 * hash over what the record says, a correction is indistinguishable from a
 * retransmission and the platform keeps the wrong figure for good.
 * ------------------------------------------------------------------ */

test("the content hash ignores the order readings were read in", () => {
  const forwards = deidentify(
    source({
      results: [
        { antibioticCode: "CIP", result: "R", micValue: null, micOperator: null, zoneDiameterMm: 12, testMethod: "disk" },
        { antibioticCode: "AMP", result: "S", micValue: null, micOperator: null, zoneDiameterMm: 20, testMethod: "disk" },
      ],
    }),
    options,
  );
  const backwards = deidentify(
    source({
      results: [
        { antibioticCode: "AMP", result: "S", micValue: null, micOperator: null, zoneDiameterMm: 20, testMethod: "disk" },
        { antibioticCode: "CIP", result: "R", micValue: null, micOperator: null, zoneDiameterMm: 12, testMethod: "disk" },
      ],
    }),
    options,
  );

  assert.equal(forwards.content_hash, backwards.content_hash);
});

test("a corrected susceptibility changes the content hash but not the identity", () => {
  const before = deidentify(source(), options);
  const after = deidentify(
    source({
      results: [
        { antibioticCode: "CIP", result: "S", micValue: null, micOperator: null, zoneDiameterMm: 26, testMethod: "disk" },
      ],
    }),
    options,
  );

  assert.equal(before.source_record_hash, after.source_record_hash);
  assert.notEqual(before.content_hash, after.content_hash);
});

test("a corrected record is sent again, declared as an amendment", () => {
  const before = buildBatch("TEST-001", [source()], options);
  const corrected = source({
    results: [
      { antibioticCode: "CIP", result: "S", micValue: null, micOperator: null, zoneDiameterMm: 26, testMethod: "disk" },
    ],
  });

  const after = buildBatch("TEST-001", [corrected], {
    ...options,
    alreadySent: new Set(before.records.map((entry) => entry.hash)),
    sentContent: new Map(before.records.map((entry) => [entry.hash, entry.content])),
  });

  assert.equal(after.summary.isolateCount, 1);
  assert.equal(after.summary.amendedCount, 1);
  assert.equal(after.summary.skippedAsAlreadySent, 0);

  const sent = JSON.parse(gunzipSync(after.body).toString("utf8")) as {
    isolates: Array<{ amends_previous?: boolean; content_hash: string }>;
  };
  assert.equal(sent.isolates[0]!.amends_previous, true);
  assert.equal(sent.isolates[0]!.content_hash, after.records[0]!.content);
});

test("an untouched record is still skipped, not resent as an amendment", () => {
  const before = buildBatch("TEST-001", [source()], options);

  assert.throws(
    () =>
      buildBatch("TEST-001", [source()], {
        ...options,
        alreadySent: new Set(before.records.map((entry) => entry.hash)),
        sentContent: new Map(before.records.map((entry) => [entry.hash, entry.content])),
      }),
    /Nothing new to send/,
  );
});

test("a ledger line from before content hashes is refreshed once, as a regrouping", () => {
  // The line is `date hash`: sent before 0.5.5, so under the old five age
  // groups, which the platform has since re-banded by guess. It goes again,
  // once, as an amendment carrying the true group — never as a correction.
  const before = buildBatch("TEST-001", [source()], options);

  const again = buildBatch("TEST-001", [source()], {
    ...options,
    alreadySent: new Set(before.records.map((entry) => entry.hash)),
    sentContent: new Map(before.records.map((entry) => [entry.hash, ""])),
  });
  assert.equal(again.summary.isolateCount, 1);
  assert.equal(again.summary.regroupedCount, 1);
  assert.equal(again.summary.amendedCount, 0);
});

test("a pre-content ledger line for a record with no age is left alone", () => {
  // Its group was "unknown" then and is "unknown" now: nothing to repair.
  const ageless = source({ ageYears: null, dateOfBirth: null });
  const before = buildBatch("TEST-001", [ageless], options);

  assert.throws(
    () =>
      buildBatch("TEST-001", [ageless], {
        ...options,
        alreadySent: new Set(before.records.map((entry) => entry.hash)),
        sentContent: new Map(before.records.map((entry) => [entry.hash, ""])),
      }),
    /Nothing new to send/,
  );
});

test("the waiting count counts a pre-content ledger line as a regrouping too", () => {
  const before = buildBatch("TEST-001", [source()], options);
  const known = new Map([
    [normaliseIdentifier("HOSP-00123"), computeLinkageKey("HOSP-00123", SALT)],
  ]);

  assert.deepEqual(
    countWaiting([source()], {
      known,
      sent: new Set(before.records.map((entry) => entry.hash)),
      sentContent: new Map(before.records.map((entry) => [entry.hash, ""])),
      deidentification: options,
    }),
    { total: 1, fresh: 0, amended: 0, regrouped: 1, alreadySent: 0, beforeHistoryStart: 0 },
  );
});

test("a record whose previous content is unknown is left alone", () => {
  // A ledger line written before content hashes existed. Resending the whole
  // of a laboratory's history to discover what changed would reach the
  // platform as a duplicate storm, so an unknown previous content means "not
  // amended" rather than "compare and find out".
  const before = buildBatch("TEST-001", [source()], options);

  assert.throws(
    () =>
      buildBatch("TEST-001", [source({ organismCode: "ECO", ageYears: 99 })], {
        ...options,
        alreadySent: new Set(before.records.map((entry) => entry.hash)),
        sentContent: new Map(),
      }),
    /Nothing new to send/,
  );
});

test("the waiting count counts a correction, and says it is one", () => {
  const before = buildBatch("TEST-001", [source()], options);
  const corrected = source({
    results: [
      { antibioticCode: "CIP", result: "S", micValue: null, micOperator: null, zoneDiameterMm: 26, testMethod: "disk" },
    ],
  });
  const known = new Map([
    [normaliseIdentifier("HOSP-00123"), computeLinkageKey("HOSP-00123", SALT)],
  ]);

  const counted = countWaiting([corrected], {
    known,
    sent: new Set(before.records.map((entry) => entry.hash)),
    sentContent: new Map(before.records.map((entry) => [entry.hash, entry.content])),
    deidentification: options,
  });

  assert.deepEqual(counted, { total: 1, fresh: 0, amended: 1, regrouped: 0, alreadySent: 0, beforeHistoryStart: 0 });
});

test("the waiting count agrees with the batch when a record was corrected", () => {
  const before = buildBatch("TEST-001", [source(), source({ patientIdentifier: "HOSP-2" })], options);
  const sources = [
    source({
      results: [
        { antibioticCode: "CIP", result: "S", micValue: null, micOperator: null, zoneDiameterMm: 26, testMethod: "disk" },
      ],
    }),
    source({ patientIdentifier: "HOSP-2" }),
    source({ patientIdentifier: "HOSP-3" }),
  ];
  const known = new Map([
    [normaliseIdentifier("HOSP-00123"), computeLinkageKey("HOSP-00123", SALT)],
    [normaliseIdentifier("HOSP-2"), computeLinkageKey("HOSP-2", SALT)],
  ]);
  const alreadySent = new Set(before.records.map((entry) => entry.hash));
  const sentContent = new Map(before.records.map((entry) => [entry.hash, entry.content]));

  const counted = countWaiting(sources, {
    known,
    sent: alreadySent,
    sentContent,
    deidentification: options,
  });
  const built = buildBatch("TEST-001", sources, { ...options, alreadySent, sentContent });

  assert.equal(counted.total, built.summary.isolateCount);
  assert.equal(counted.amended, built.summary.amendedCount);
});
