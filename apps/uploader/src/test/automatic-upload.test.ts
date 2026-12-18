/**
 * The pieces that make the uploader upload on its own, and upload what the
 * platform will take.
 *
 * - age groups follow the platform's contract, and a batch the platform would
 *   refuse is caught before it leaves;
 * - an on-entry schedule sends once WHONET has been quiet, and backs off
 *   after a refusal;
 * - installations already in the field are moved onto automatic upload once;
 * - a sign-in saved by one run resumes in the next, and only while the
 *   platform still honours it.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  activeAgeScheme,
  bandAgeWith,
  BUILTIN_SCHEME,
  LEGACY_SCHEME,
  setAgeScheme,
} from "../core/age";
import { meetsMinimum, parseContract, preflight, schemeFromContract } from "../core/contract";
import { DEFAULT_SCHEDULE, isDue, nextRunAt, onEntryDue, type SyncSchedule } from "../core/schedule";
import {
  CredentialStore,
  DEFAULT_BREAKPOINT_STANDING,
  SessionManager,
  type TokenVault,
} from "../core/session";
import { LocalStore } from "../core/store";

/* --- Age groups and the contract ---------------------------------------- */

const CONTRACT = {
  version: "2026-12",
  payload_versions: ["1.0"],
  minimum_uploader_version: "0.6.0",
  age_bands: BUILTIN_SCHEME.bands.map((band) => ({
    value: band.value,
    label: band.label,
    min_days: band.minDays,
    max_days: band.maxDays,
    min_years: band.minYears,
    max_years: band.maxYears,
    precision: band.precision,
    fallback: band.fallback,
  })),
  legacy_age_bands: ["<5", "5-14", "15-44", "45-64", "65+"],
  sexes: [
    { value: "male", label: "Male" },
    { value: "female", label: "Female" },
    { value: "unknown", label: "Unknown" },
  ],
  care_settings: [
    { value: "IPD", label: "Inpatient" },
    { value: "OPD", label: "Outpatient" },
    { value: "unknown", label: "Unknown" },
  ],
  results: [
    { value: "S", label: "S" },
    { value: "I", label: "I" },
    { value: "R", label: "R" },
  ],
  organism_kingdoms: ["bacteria", "fungi"],
};

test("the platform's age groups are read and put in force", () => {
  const contract = parseContract(CONTRACT);
  assert.ok(contract);
  const scheme = schemeFromContract(contract);
  assert.ok(scheme);
  assert.equal(scheme.source, "platform");
  assert.equal(setAgeScheme(scheme), true);
  assert.equal(activeAgeScheme().source, "platform");
  setAgeScheme(null);
  assert.equal(activeAgeScheme().source, "builtin");
});

test("a contract that cannot group every age is not put in force", () => {
  const partial = parseContract({ ...CONTRACT, age_bands: CONTRACT.age_bands.slice(0, 3) });
  assert.equal(schemeFromContract(partial), null);
  assert.equal(parseContract({ version: "x" }), null);
  assert.equal(parseContract(null), null);
});

test("ages group the way the platform groups them, and exact age never travels", () => {
  const on = new Date(Date.UTC(2026, 6, 15));
  assert.equal(bandAgeWith(BUILTIN_SCHEME, 34, null, on), "30-34");
  assert.equal(bandAgeWith(BUILTIN_SCHEME, 80, null, on), "80+");
  assert.equal(bandAgeWith(BUILTIN_SCHEME, null, new Date(Date.UTC(2026, 6, 1)), on), "<28d");
  assert.equal(bandAgeWith(BUILTIN_SCHEME, null, null, on), "unknown");
  // What the old uploaders sent, still recognisable when a record is refreshed.
  assert.equal(bandAgeWith(LEGACY_SCHEME, 34, null, on), "15-44");
});

test("a batch the platform would refuse is named before it is sent", () => {
  const contract = parseContract(CONTRACT)!;
  const isolate = {
    age_band: "15-44",
    sex: "male",
    care_setting: "IPD",
    ast_results: [{ result: "R" }],
  } as unknown as Parameters<typeof preflight>[0][number];
  const problems = preflight([isolate, isolate], contract, "0.6.0");
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /15-44/);
  assert.match(problems[0]!, /2 records/);

  assert.deepEqual(preflight([{ ...isolate, age_band: "30-34" }], contract, "0.6.0"), []);
  assert.match(preflight([], contract, "0.5.4").join(" "), /0\.6\.0/);
});

test("version comparison is numeric, not alphabetical", () => {
  assert.equal(meetsMinimum("0.10.0", "0.6.0"), true);
  assert.equal(meetsMinimum("0.5.9", "0.6.0"), false);
  assert.equal(meetsMinimum("0.6.0", "0.6.0"), true);
});

/* --- Sending as results are entered -------------------------------------- */

const ON_ENTRY: SyncSchedule = { ...DEFAULT_SCHEDULE };

test("by default the uploader sends on its own, as results are entered, with no sign-off", () => {
  assert.equal(DEFAULT_SCHEDULE.mode, "automatic");
  assert.equal(DEFAULT_SCHEDULE.frequency, "on_entry");
  assert.equal(DEFAULT_SCHEDULE.requireValidatedSignOff, false);
  assert.equal(DEFAULT_SCHEDULE.requireValidation, false);
});

test("an on-entry upload waits for WHONET to go quiet, then sends", () => {
  const now = Date.UTC(2026, 11, 17, 10, 0);
  const due = (lastChangeAt: number, waiting = 3): boolean =>
    onEntryDue({ schedule: ON_ENTRY, waiting, lastChangeAt, retryAfter: null, now });

  assert.equal(due(now - 30_000), false, "still typing");
  assert.equal(due(now - 3 * 60_000), true, "quiet for longer than the quiet period");
  assert.equal(due(now - 3 * 60_000, 0), false, "nothing waiting");
});

test("an on-entry upload backs off after a refusal", () => {
  const now = Date.UTC(2026, 11, 17, 10, 0);
  assert.equal(
    onEntryDue({ schedule: ON_ENTRY, waiting: 2, lastChangeAt: 0, retryAfter: now + 60_000, now }),
    false,
  );
  assert.equal(
    onEntryDue({ schedule: ON_ENTRY, waiting: 2, lastChangeAt: 0, retryAfter: now - 1, now }),
    true,
  );
});

test("an on-entry schedule is never due by the clock, and has no next run", () => {
  assert.equal(nextRunAt(ON_ENTRY, null), null);
  assert.equal(isDue(ON_ENTRY, null), false);
  assert.equal(
    onEntryDue({
      schedule: { ...ON_ENTRY, mode: "manual" },
      waiting: 5,
      lastChangeAt: 0,
      retryAfter: null,
      now: Date.now(),
    }),
    false,
  );
});

test("an installation in the field is moved onto automatic upload once, and stays in the tray", () => {
  const directory = mkdtempSync(join(tmpdir(), "amrss-migrate-"));
  try {
    // What 0.5.4 left behind: hourly, signed off, tray optional.
    writeFileSync(
      join(directory, "uploader-state.json"),
      JSON.stringify({
        schedule: {
          mode: "automatic",
          frequency: "hourly",
          requireValidation: true,
          requireValidatedSignOff: true,
        },
        background: { runInTray: false, startAtLogin: false },
      }),
    );
    const store = new LocalStore(directory);
    const state = store.read();
    assert.equal(state.schedule.frequency, "on_entry");
    assert.equal(state.schedule.requireValidatedSignOff, false);
    assert.equal(state.schedule.requireValidation, false);
    assert.equal(state.background.runInTray, true);
    assert.equal(state.background.startAtLogin, true);
    assert.equal(state.background.autostartDecided, false);

    // A choice made after the upgrade is kept.
    store.write({ ...state, schedule: { ...state.schedule, frequency: "daily" } });
    assert.equal(store.read().schedule.frequency, "daily");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/* --- Staying signed in across a restart ------------------------------------ */

function memoryVault(initial: string | null = null): TokenVault & { value: string | null } {
  return {
    value: initial,
    save(token) {
      this.value = token;
    },
    load() {
      return this.value;
    },
    clear() {
      this.value = null;
    },
  };
}

const PROFILE = {
  email: "lab@example.org",
  username: "lab",
  full_name: "Lab Scientist",
  role: "facility_user",
  facility_id: "f-1",
  regional_block_id: null,
  permissions: ["batch:submit"],
  must_change_password: false,
};

async function withFetch(
  stub: (url: string, init?: RequestInit) => Response,
  run: () => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    stub(String(input), init)) as typeof globalThis.fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

function signedInBefore(directory: string): CredentialStore {
  const credentials = new CredentialStore(directory);
  credentials.write({
    identifier: "lab",
    kdfSalt: "00",
    verifier: "00",
    profile: {
      email: PROFILE.email,
      username: PROFILE.username,
      fullName: PROFILE.full_name,
      role: PROFILE.role,
      facilityId: PROFILE.facility_id,
      regionalBlockId: null,
      permissions: PROFILE.permissions,
      mustChangePassword: false,
      breakpoints: DEFAULT_BREAKPOINT_STANDING,
      facility: null,
    },
    lastOnlineAt: new Date().toISOString(),
    apiUrl: "https://amrss.example.org",
  });
  return credentials;
}

test("a saved sign-in resumes with nobody at the keyboard, and the renewal is kept", async () => {
  const directory = mkdtempSync(join(tmpdir(), "amrss-restore-"));
  try {
    const vault = memoryVault("refresh-1");
    const session = new SessionManager(signedInBefore(directory), vault);
    assert.equal(session.hasSavedSignIn, true);

    await withFetch(
      (url) =>
        url.endsWith("/auth/refresh")
          ? Response.json({ access_token: "access-2", refresh_token: "refresh-2" })
          : Response.json(PROFILE),
      async () => {
        assert.equal(await session.restore("https://amrss.example.org"), "restored");
      },
    );
    assert.equal(session.isOnline, true);
    assert.equal(session.current?.profile.fullName, "Lab Scientist");
    // The token it spent is replaced by the one it was given.
    assert.equal(vault.value, "refresh-2");

    session.signOut();
    assert.equal(vault.value, null, "signing out stops this computer acting for that person");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a saved sign-in the platform refuses is dropped; one it cannot reach is kept", async () => {
  const directory = mkdtempSync(join(tmpdir(), "amrss-restore-"));
  try {
    const credentials = signedInBefore(directory);

    const refused = memoryVault("refresh-old");
    await withFetch(
      () => new Response("{}", { status: 401 }),
      async () => {
        assert.equal(
          await new SessionManager(credentials, refused).restore("https://amrss.example.org"),
          "expired",
        );
      },
    );
    assert.equal(refused.value, null);

    const offline = memoryVault("refresh-old");
    await withFetch(
      () => {
        throw new TypeError("fetch failed");
      },
      async () => {
        assert.equal(
          await new SessionManager(credentials, offline).restore("https://amrss.example.org"),
          "unreachable",
        );
      },
    );
    assert.equal(offline.value, "refresh-old");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("with nothing saved there is nothing to resume", async () => {
  const directory = mkdtempSync(join(tmpdir(), "amrss-restore-"));
  try {
    const session = new SessionManager(new CredentialStore(directory), memoryVault());
    assert.equal(session.hasSavedSignIn, false);
    assert.equal(await session.restore("https://amrss.example.org"), "none");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
