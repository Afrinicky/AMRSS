/**
 * The linkage keyring, and the derivation that fills it.
 *
 * The thing under test is an optimisation on the most consequential value the
 * uploader produces: get it wrong and a patient's isolates stop linking to
 * their own past isolates, silently, in the regional antibiogram. So the tests
 * here are mostly one assertion in different clothes — that a key coming out
 * of the cache is bit-for-bit the key the slow path would have produced.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";

import { computeLinkageKey, deriveLinkageKeys } from "../core/deidentify";
import { Keyring } from "../core/keyring";
import { LocalStore } from "../core/store";

const directories: string[] = [];

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "amrss-keyring-"));
  directories.push(directory);
  return directory;
}

after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

describe("deriveLinkageKeys", () => {
  it("produces exactly what the synchronous derivation produces", async () => {
    const salt = randomBytes(32);
    const keys = await deriveLinkageKeys(["PT-1", "PT-2"], salt);

    assert.equal(keys.get("PT-1"), computeLinkageKey("PT-1", salt));
    assert.equal(keys.get("PT-2"), computeLinkageKey("PT-2", salt));
  });

  it("derives one key per patient, not one per isolate", async () => {
    const salt = randomBytes(32);
    let derived = 0;
    const keys = await deriveLinkageKeys(
      ["PT-1", "pt-1", " PT-1 ", "PT-2", "PT-1"],
      salt,
      { onProgress: (done) => { derived = Math.max(derived, done); } },
    );

    assert.equal(keys.size, 2, "the five rows name two patients");
    assert.equal(derived, 2, "and cost two derivations");
  });

  it("skips what is already known", async () => {
    const salt = randomBytes(32);
    const known = new Map([["PT-1", computeLinkageKey("PT-1", salt)]]);

    let total = -1;
    const keys = await deriveLinkageKeys(["PT-1", "PT-2"], salt, {
      known,
      onProgress: (_done, count) => { total = count; },
    });

    assert.equal(total, 1, "only the unknown patient is derived");
    assert.equal(keys.get("PT-1"), known.get("PT-1"));
    assert.equal(keys.get("PT-2"), computeLinkageKey("PT-2", salt));
  });

  it("leaves the thread it was called on free to do other things", async () => {
    // The reason this function is asynchronous at all. On the uploader's main
    // process that thread is what draws the window and moves the pointer, and
    // the synchronous derivation it replaced held it for seconds at a time —
    // a laboratory saw the application stop responding every time it pressed
    // Prepare. Sixty patients is a small batch and the old path blocked for
    // well over a second on it; the bar here is loose enough not to be flaky
    // on a loaded machine and tight enough to catch a return to blocking.
    let worst = 0;
    let last = Date.now();
    const tick = setInterval(() => {
      const now = Date.now();
      worst = Math.max(worst, now - last - 20);
      last = now;
    }, 20);

    const identifiers = Array.from({ length: 60 }, (_, i) => `PT-${i}`);
    await deriveLinkageKeys(identifiers, randomBytes(32));
    worst = Math.max(worst, Date.now() - last - 20);
    clearInterval(tick);

    assert.ok(worst < 400, `the thread was blocked for ${worst} ms at once`);
  });

  it("ignores blank identifiers rather than deriving a key for nothing", async () => {
    const keys = await deriveLinkageKeys(["", "   ", "PT-1"], randomBytes(32));
    assert.deepEqual([...keys.keys()], ["PT-1"]);
  });
});

describe("Keyring", () => {
  it("hands back across a restart exactly what was derived", async () => {
    const path = join(scratch(), "linkage-keys.json");
    const salt = randomBytes(32);

    const first = Keyring.open(path, salt);
    const derived = await deriveLinkageKeys(["PT-1", "PT-2"], salt, {
      known: first.known(["PT-1", "PT-2"]),
    });
    first.remember(derived);
    first.save();

    const second = Keyring.open(path, salt);
    const known = second.known(["PT-1", "PT-2"]);
    assert.equal(known.get("PT-1"), computeLinkageKey("PT-1", salt));
    assert.equal(known.get("PT-2"), computeLinkageKey("PT-2", salt));
  });

  it("holds no patient identifier, and no key it was not given", async () => {
    const path = join(scratch(), "linkage-keys.json");
    const salt = randomBytes(32);
    const keyring = Keyring.open(path, salt);
    keyring.remember(await deriveLinkageKeys(["HOSP-NUMBER-4471"], salt));
    keyring.save();

    const written = readFileSync(path, "utf8");
    assert.ok(!written.includes("HOSP-NUMBER-4471"), "the identifier must not be in the file");
    assert.ok(!written.includes("hosp-number-4471"));
    // Nor the salt, which is the one secret that must stay in its own file.
    assert.ok(!written.includes(salt.toString("hex")));
  });

  it("knows nothing under a different salt", async () => {
    const path = join(scratch(), "linkage-keys.json");
    const salt = randomBytes(32);

    const original = Keyring.open(path, salt);
    original.remember(await deriveLinkageKeys(["PT-1"], salt));
    original.save();

    // A facility that re-keys must not be handed its old linkage keys: they
    // would no longer match what the platform would compute, and the error
    // would be invisible.
    const rekeyed = Keyring.open(path, randomBytes(32));
    assert.equal(rekeyed.known(["PT-1"]).size, 0);
  });

  it("starts empty when the file is corrupt rather than refusing to work", () => {
    const path = join(scratch(), "linkage-keys.json");
    writeFileSync(path, "{not json at all", "utf8");
    assert.equal(Keyring.open(path, randomBytes(32)).size, 0);
  });

  it("starts empty when the file was written by a later format", () => {
    const path = join(scratch(), "linkage-keys.json");
    writeFileSync(path, JSON.stringify({ format: 99, entries: { a: "b" } }), "utf8");
    assert.equal(Keyring.open(path, randomBytes(32)).size, 0);
  });

  it("keeps the key a record was submitted under when asked to overwrite it", async () => {
    const path = join(scratch(), "linkage-keys.json");
    const salt = randomBytes(32);
    const keyring = Keyring.open(path, salt);

    keyring.remember(await deriveLinkageKeys(["PT-1"], salt));
    keyring.remember(new Map([["PT-1", "0".repeat(64)]]));

    assert.equal(keyring.known(["PT-1"]).get("PT-1"), computeLinkageKey("PT-1", salt));
  });

  it("writes nothing when it learned nothing", async () => {
    const path = join(scratch(), "linkage-keys.json");
    const salt = randomBytes(32);

    const keyring = Keyring.open(path, salt);
    keyring.remember(await deriveLinkageKeys(["PT-1"], salt));
    keyring.save();
    const first = readFileSync(path, "utf8");

    Keyring.open(path, salt).save();
    assert.equal(readFileSync(path, "utf8"), first);
  });
});

describe("the store's keyring", () => {
  it("keeps the keys beside the salt they belong to, across restarts", async () => {
    const directory = scratch();
    const salt = new LocalStore(directory).loadOrCreateSalt();

    const first = new LocalStore(directory).openKeyring(salt);
    first.remember(await deriveLinkageKeys(["PT-1"], salt));
    first.save();

    const second = new LocalStore(directory).openKeyring(salt);
    assert.equal(second.known(["PT-1"]).get("PT-1"), computeLinkageKey("PT-1", salt));
  });
});

describe("the sent-record list", () => {
  it("hands back across a restart every hash it was given", () => {
    const directory = scratch();
    new LocalStore(directory).appendSentRecords([
      { hash: "a".repeat(64), date: "2025-03-01", content: "" },
      { hash: "b".repeat(64), date: "2025-03-02", content: "" },
    ]);
    new LocalStore(directory).appendSentRecords([{ hash: "c".repeat(64), date: "2025-04-01", content: "" }]);

    const sent = new LocalStore(directory).readSentRecords();
    assert.equal(sent.size, 3);
    assert.ok(sent.has("b".repeat(64)));
    assert.ok(sent.has("c".repeat(64)));
  });

  it("is empty, not broken, before anything has been sent", () => {
    assert.equal(new LocalStore(scratch()).readSentRecords().size, 0);
  });

  it("drops only what the history floor has put out of reach", () => {
    const directory = scratch();
    const store = new LocalStore(directory);
    store.appendSentRecords([
      { hash: "a".repeat(64), date: "2023-06-01", content: "" },
      { hash: "b".repeat(64), date: "2024-12-31", content: "" },
      { hash: "c".repeat(64), date: "2025-01-01", content: "" },
      { hash: "d".repeat(64), date: "2025-09-09", content: "" },
    ]);

    // This is the whole safety argument for the cap: a record dated before the
    // floor is skipped by buildBatch before the duplicate check runs, so its
    // hash can never be consulted again. Dropping a hash that COULD still be
    // consulted would re-send the record, which the platform counts as a
    // duplicate and parks the batch for review.
    assert.equal(store.pruneSentRecords("2025-01-01"), 2);

    const kept = new LocalStore(directory).readSentRecords();
    assert.deepEqual([...kept].sort(), ["c".repeat(64), "d".repeat(64)].sort());
  });

  it("keeps everything when there is no floor", () => {
    const directory = scratch();
    const store = new LocalStore(directory);
    store.appendSentRecords([{ hash: "a".repeat(64), date: "2019-01-01", content: "" }]);

    assert.equal(store.pruneSentRecords(null), 0);
    assert.equal(new LocalStore(directory).readSentRecords().size, 1);
  });

  it("never drops a hash whose date it does not know", () => {
    // Written by a version that kept hashes without dates. There is no way to
    // tell whether such a record is still within the facility's history, so it
    // stays — the cost is a line, and the alternative is a duplicate.
    const directory = scratch();
    writeFileSync(join(directory, "sent-records.txt"), `${"a".repeat(64)}\n`, "utf8");

    const store = new LocalStore(directory);
    assert.equal(store.pruneSentRecords("2030-01-01"), 0);
    assert.equal(store.readSentRecords().size, 1);
  });

  it("moves what an older version kept in the settings file, once", () => {
    const directory = scratch();
    writeFileSync(
      join(directory, "uploader-state.json"),
      JSON.stringify({ facilityCode: "TEST-001", sentRecordHashes: ["a".repeat(64), "b".repeat(64)] }),
      "utf8",
    );

    new LocalStore(directory).migrateSentRecords();
    assert.equal(new LocalStore(directory).readSentRecords().size, 2);

    // The settings file must not keep its copy: it is read on almost every
    // action the interface takes, and carrying the list there is what made a
    // laboratory with a long history slow to use.
    const state = JSON.parse(readFileSync(join(directory, "uploader-state.json"), "utf8"));
    assert.equal(state.sentRecordHashes, undefined);
    assert.equal(state.facilityCode, "TEST-001");

    // And a second run must not double the list.
    new LocalStore(directory).migrateSentRecords();
    assert.equal(new LocalStore(directory).readSentRecords().size, 2);
  });
});
