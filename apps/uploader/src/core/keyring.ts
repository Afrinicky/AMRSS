/**
 * Linkage keys this facility has already derived, kept between runs.
 *
 * The reason this file exists is a measurement. Preparing a batch derives a
 * linkage key for every record in the laboratory's WHONET history — not only
 * the new ones, because the hash that identifies an already-sent record is
 * itself built from the key, so there is no way to recognise a record as sent
 * without deriving its patient's key first. The key function is memory-hard on
 * purpose and costs tens of milliseconds a call, and the cache that held the
 * answers lived only as long as the process. A laboratory with a few thousand
 * patients in its history was therefore paying several minutes of computation
 * every single time it pressed Prepare, and paying it again on every scheduled
 * run, with the cost growing for as long as the laboratory kept working.
 *
 * A key is a pure function of the identifier and the facility salt, and the
 * salt does not change. So the answer is worth keeping.
 *
 * **What is in the file, and what it is worth to someone who steals it.**
 * Entries are `sha256(sha256(salt) || normalised identifier)` → linkage key.
 * No identifier appears. The lookup side cannot be computed without the salt,
 * and the value side is what the platform already receives. So the file tells
 * an attacker without the salt nothing, and an attacker with the salt could
 * derive all of it anyway — the salt is the secret, and it is the salt that is
 * written owner-only and backed up. This file is never transmitted; it is
 * local working state, and deleting it costs time, not correctness.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { normaliseIdentifier } from "./deidentify";

/** Bumped if the derivation ever changes, so old answers are not reused for a
 * key that would now be computed differently. The methodology version records
 * the same thing for the platform's benefit; this records it for ours. */
const FORMAT = 1;

interface StoredKeyring {
  format: number;
  entries: Record<string, string>;
}

export class Keyring {
  private entries: Map<string, string>;
  private added = 0;
  private readonly saltDigest: string;

  private constructor(
    private readonly path: string,
    salt: Buffer,
    entries: Map<string, string>,
  ) {
    this.saltDigest = createHash("sha256").update(salt).digest("hex");
    this.entries = entries;
  }

  /**
   * Read the file, or start empty.
   *
   * Any problem — missing, truncated, written by a newer format, not JSON at
   * all — starts empty rather than failing. The file is an optimisation, and
   * an optimisation that can stop a laboratory uploading is a liability.
   */
  static open(path: string, salt: Buffer): Keyring {
    const entries = new Map<string, string>();
    if (existsSync(path)) {
      try {
        const stored = JSON.parse(readFileSync(path, "utf8")) as StoredKeyring;
        if (stored.format === FORMAT && stored.entries) {
          for (const [lookup, key] of Object.entries(stored.entries)) {
            if (typeof key === "string" && key.length === 64) entries.set(lookup, key);
          }
        }
      } catch {
        /* unreadable: derive afresh, which is correct and only slower */
      }
    }
    return new Keyring(path, salt, entries);
  }

  private lookup(normalised: string): string {
    return createHash("sha256").update(`${this.saltDigest}|${normalised}`).digest("hex");
  }

  /** What is already known, by normalised identifier, for the identifiers
   * asked about. Built per batch rather than held whole so the returned map is
   * the size of the batch, not of the laboratory's entire history. */
  known(identifiers: Iterable<string>): Map<string, string> {
    const found = new Map<string, string>();
    for (const raw of identifiers) {
      const normalised = normaliseIdentifier(raw);
      if (normalised === "" || found.has(normalised)) continue;
      const key = this.entries.get(this.lookup(normalised));
      if (key !== undefined) found.set(normalised, key);
    }
    return found;
  }

  /** Take in everything a derivation produced. Keys already held are not
   * rewritten: the same identifier under the same salt derives the same key,
   * so a difference would mean one of the two is wrong, and the stored one is
   * the one records were already submitted under. */
  remember(keys: ReadonlyMap<string, string>): void {
    for (const [normalised, key] of keys) {
      if (key === "") continue;
      const lookup = this.lookup(normalised);
      if (this.entries.has(lookup)) continue;
      this.entries.set(lookup, key);
      this.added += 1;
    }
  }

  get size(): number {
    return this.entries.size;
  }

  /** Written through a temporary file: a half-written keyring that happened to
   * parse would hand back truncated keys, and a key is not something to be
   * approximately right about. Failure is swallowed — the keys are still in
   * memory for this run, and the next run derives them again. */
  save(): void {
    if (this.added === 0) return;
    const stored: StoredKeyring = { format: FORMAT, entries: Object.fromEntries(this.entries) };
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const temporary = `${this.path}.writing`;
      writeFileSync(temporary, JSON.stringify(stored), { encoding: "utf8", mode: 0o600 });
      renameSync(temporary, this.path);
      this.added = 0;
    } catch {
      /* local cache only */
    }
  }
}
