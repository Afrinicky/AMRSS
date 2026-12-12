"use client";

import { useActionState, useEffect, useState } from "react";
import { useFormStatus } from "react-dom";
import { useRouter } from "next/navigation";

import type { PlatformFieldRow, PlatformFields } from "@/lib/api";

import { createHeader, removeHeader, updateHeader, type Outcome } from "./actions";

const FIELD = "mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink";
const LABEL = "block text-xs font-medium uppercase tracking-wide text-ink-muted";
const HELP = "mt-1.5 text-xs leading-relaxed text-ink-muted";
const CARD = "rounded-[--radius-card] border border-line bg-surface";

/** Declared here rather than beside the actions: a "use server" module may
 * export async functions and nothing else. */
const IDLE: Outcome = { ok: false, message: "", notes: [] };

/**
 * The registry, grouped as a technologist reads a record.
 *
 * One row expands at a time. A table of thirty headers each carrying its own
 * open form is a page nobody can scan, and scanning is what this page is for:
 * the question it answers most often is "which of these must a laboratory
 * map".
 */
export function Registry({ registry }: { registry: PlatformFields }) {
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const sections = registry.groups
    .map((group) => ({
      ...group,
      rows: registry.fields.filter((row) => row.group === group.value),
    }))
    .filter((section) => section.rows.length > 0);

  return (
    <div className="space-y-6">
      {sections.map((section) => (
        <section key={section.value} className={CARD}>
          <div className="flex items-baseline justify-between border-b border-line px-4 py-3">
            <h2 className="text-sm font-semibold text-ink">{section.label}</h2>
            <span className="text-xs text-ink-muted">
              {section.rows.filter((row) => row.is_required && row.is_active).length} compulsory of{" "}
              {section.rows.length}
            </span>
          </div>
          <ul className="divide-y divide-line">
            {section.rows.map((row) => (
              <li key={row.key}>
                <Row
                  row={row}
                  canEdit={registry.can_edit}
                  isOpen={open === row.key}
                  onToggle={() => setOpen(open === row.key ? null : row.key)}
                />
              </li>
            ))}
          </ul>
        </section>
      ))}

      {registry.can_edit ? (
        <section className={CARD}>
          <div className="flex items-baseline justify-between border-b border-line px-4 py-3">
            <h2 className="text-sm font-semibold text-ink">Add a header</h2>
            {adding ? null : (
              <button
                type="button"
                onClick={() => setAdding(true)}
                className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-muted"
              >
                Add
              </button>
            )}
          </div>
          {adding ? (
            <AddForm registry={registry} onDone={() => setAdding(false)} />
          ) : (
            <p className="px-4 py-4 text-xs leading-relaxed text-ink-muted">
              A header added here appears on every facility&rsquo;s mapping screen and is carried
              on the record. Its values stay at the laboratory unless it is marked for
              transmission.
            </p>
          )}
        </section>
      ) : null}
    </div>
  );
}

function Row({
  row,
  canEdit,
  isOpen,
  onToggle,
}: {
  row: PlatformFieldRow;
  canEdit: boolean;
  isOpen: boolean;
  onToggle: () => void;
}) {
  return (
    <div className={row.is_active ? "" : "opacity-60"}>
      <div className="grid gap-2 px-4 py-3 sm:grid-cols-[1fr_auto] sm:items-start">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-ink">{row.label}</span>
            <code className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[11px] text-ink-muted">
              {row.key}
            </code>
            {row.is_essential ? <Tag tone="brand">Essential</Tag> : null}
            {row.is_required && !row.is_essential ? <Tag tone="brand">Compulsory</Tag> : null}
            {row.transmission === "surveillance" ? <Tag tone="accent">Transmitted</Tag> : null}
            {row.is_builtin ? null : <Tag tone="plain">Added</Tag>}
            {row.is_active ? null : <Tag tone="plain">Retired</Tag>}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-ink-muted">
            {row.data_type_label}
            {row.aliases.length ? ` · ${row.aliases.join(", ")}` : " · no column names declared"}
          </p>
        </div>
        {canEdit ? (
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={isOpen}
            className="justify-self-start rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-muted sm:justify-self-end"
          >
            {isOpen ? "Close" : "Edit"}
          </button>
        ) : null}
      </div>
      {isOpen && canEdit ? <EditForm key={row.key} row={row} onDone={onToggle} /> : null}
    </div>
  );
}

function EditForm({ row, onDone }: { row: PlatformFieldRow; onDone: () => void }) {
  const router = useRouter();
  const [outcome, submit] = useActionState(updateHeader, IDLE);
  const [removal, remove] = useActionState(removeHeader, IDLE);

  useEffect(() => {
    if (outcome.ok || removal.ok) router.refresh();
  }, [outcome, removal, router]);

  useEffect(() => {
    if (removal.ok) onDone();
  }, [removal, onDone]);

  return (
    <div className="border-t border-line bg-surface-muted/40 px-4 py-4">
      <form action={submit} className="space-y-4">
        <input type="hidden" name="key" value={row.key} />
        <input type="hidden" name="is_builtin" value={String(row.is_builtin)} />

        <div className="grid gap-4 lg:grid-cols-2">
          <div>
            <label htmlFor={`label-${row.key}`} className={LABEL}>
              Name
            </label>
            <input
              id={`label-${row.key}`}
              name="label"
              defaultValue={row.label}
              maxLength={128}
              className={FIELD}
            />
          </div>
          <div>
            <label htmlFor={`aliases-${row.key}`} className={LABEL}>
              WHONET column names
            </label>
            <input
              id={`aliases-${row.key}`}
              name="aliases"
              defaultValue={row.aliases.join(", ")}
              className={FIELD}
              placeholder="SPEC_DATE, DATE_SPEC"
            />
            <p className={HELP}>
              Tried in this order when a facility&rsquo;s file is read. Separate with commas.
            </p>
          </div>
        </div>

        <div>
          <label htmlFor={`description-${row.key}`} className={LABEL}>
            Note on the mapping screen
          </label>
          <textarea
            id={`description-${row.key}`}
            name="description"
            defaultValue={row.description}
            rows={2}
            className={`${FIELD} resize-y`}
          />
        </div>

        <div className="flex flex-wrap gap-x-8 gap-y-3">
          <Check
            id={`required-${row.key}`}
            name="is_required"
            defaultChecked={row.is_required}
            disabled={row.is_essential}
            label="Compulsory to map"
            help={
              row.is_essential
                ? "No record can be read without it, so this cannot be relaxed."
                : "A facility cannot upload until a column is mapped onto it."
            }
          />
          <Check
            id={`active-${row.key}`}
            name="is_active"
            defaultChecked={row.is_active}
            disabled={row.is_essential}
            label="In use"
            help={
              row.is_essential
                ? "Cannot be retired."
                : "Retiring it stops the mapping screen asking for it. Stored mappings are kept."
            }
          />
          {row.is_builtin ? null : (
            <div>
              <label htmlFor={`transmission-${row.key}`} className={LABEL}>
                Values
              </label>
              <select
                id={`transmission-${row.key}`}
                name="transmission"
                defaultValue={row.transmission}
                className={FIELD}
              >
                <option value="local">Stay at the laboratory</option>
                <option value="surveillance">Transmitted to the platform</option>
              </select>
            </div>
          )}
        </div>

        {row.is_builtin ? (
          <p className="text-xs leading-relaxed text-ink-muted">
            Built-in header. Its key, section, type and whether its values are transmitted are
            fixed; its name, column names and note can be changed.
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
          <Submit idle="Save" busy="Saving…" />
          <button
            type="button"
            onClick={onDone}
            className="text-xs font-medium text-ink-muted hover:text-ink"
          >
            Cancel
          </button>
          {row.updated_by ? (
            <span className="text-xs text-ink-muted">Last changed by {row.updated_by}</span>
          ) : null}
        </div>

        <Result outcome={outcome} />
      </form>

      {row.is_builtin ? null : (
        <form action={remove} className="mt-4 border-t border-line pt-4">
          <input type="hidden" name="key" value={row.key} />
          <Submit idle="Remove this header" busy="Removing…" quiet />
          <Result outcome={removal} />
        </form>
      )}
    </div>
  );
}

function AddForm({ registry, onDone }: { registry: PlatformFields; onDone: () => void }) {
  const router = useRouter();
  const [outcome, submit] = useActionState(createHeader, IDLE);
  const [transmitted, setTransmitted] = useState(false);

  useEffect(() => {
    if (outcome.ok) router.refresh();
  }, [outcome, router]);

  return (
    <form action={submit} className="space-y-4 px-4 py-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <div>
          <label htmlFor="new-label" className={LABEL}>
            Name
          </label>
          <input id="new-label" name="label" maxLength={128} className={FIELD} required />
        </div>
        <div>
          <label htmlFor="new-aliases" className={LABEL}>
            WHONET column names
          </label>
          <input id="new-aliases" name="aliases" className={FIELD} placeholder="SPEC_VOL, VOLUME" />
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <div>
          <label htmlFor="new-group" className={LABEL}>
            Section
          </label>
          <select id="new-group" name="group" className={FIELD} defaultValue="specimen">
            {registry.groups.map((group) => (
              <option key={group.value} value={group.value}>
                {group.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="new-type" className={LABEL}>
            Type
          </label>
          <select id="new-type" name="data_type" className={FIELD} defaultValue="text">
            {registry.data_types.map((type) => (
              <option key={type.value} value={type.value}>
                {type.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="new-transmission" className={LABEL}>
            Values
          </label>
          <select
            id="new-transmission"
            name="transmission"
            className={FIELD}
            defaultValue="local"
            onChange={(event) => setTransmitted(event.target.value === "surveillance")}
          >
            <option value="local">Stay at the laboratory</option>
            <option value="surveillance">Transmitted to the platform</option>
          </select>
        </div>
      </div>

      <div>
        <label htmlFor="new-description" className={LABEL}>
          Note on the mapping screen
        </label>
        <textarea id="new-description" name="description" rows={2} className={`${FIELD} resize-y`} />
      </div>

      <Check
        id="new-required"
        name="is_required"
        label="Compulsory to map"
        help="Every facility must map a column onto it before its next upload."
      />

      {transmitted ? (
        <Notice>
          Values in this header will leave the laboratory. Do not map a column carrying a name, an
          address, a telephone number or a national identifier onto it: a header named for a direct
          identifier is refused by the uploader, whatever it is marked here.
        </Notice>
      ) : null}

      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
        <Submit idle="Add header" busy="Adding…" />
        <button
          type="button"
          onClick={onDone}
          className="text-xs font-medium text-ink-muted hover:text-ink"
        >
          Cancel
        </button>
      </div>

      <Result outcome={outcome} />
    </form>
  );
}

function Check({
  id,
  name,
  label,
  help,
  defaultChecked,
  disabled,
}: {
  id: string;
  name: string;
  label: string;
  help: string;
  defaultChecked?: boolean;
  disabled?: boolean;
}) {
  return (
    <div className="max-w-xs">
      <label htmlFor={id} className="flex items-center gap-2 text-sm text-ink">
        <input
          id={id}
          name={name}
          type="checkbox"
          defaultChecked={defaultChecked}
          disabled={disabled}
          className="size-4 rounded border-line accent-[--color-brand-600]"
        />
        {label}
      </label>
      <p className={HELP}>{help}</p>
    </div>
  );
}

function Submit({ idle, busy, quiet }: { idle: string; busy: string; quiet?: boolean }) {
  const { pending } = useFormStatus();
  const styles = quiet
    ? "border border-accent-strong/45 text-accent-strong hover:bg-accent/10"
    : "bg-brand-600 text-white hover:bg-brand-700";
  return (
    <button
      type="submit"
      disabled={pending}
      className={`rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-50 ${styles}`}
    >
      {pending ? busy : idle}
    </button>
  );
}

function Result({ outcome }: { outcome: Outcome }) {
  if (!outcome.message) return null;
  return (
    <div role="status" className="space-y-2">
      <p className={`text-sm ${outcome.ok ? "text-brand-700" : "text-accent-strong"}`}>
        {outcome.message}
      </p>
      {outcome.notes.map((note) => (
        <Notice key={note}>{note}</Notice>
      ))}
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-lg border border-accent-strong/45 bg-accent/10 px-3 py-2 text-xs leading-relaxed text-ink">
      {children}
    </p>
  );
}

function Tag({ tone, children }: { tone: "brand" | "accent" | "plain"; children: React.ReactNode }) {
  const styles =
    tone === "brand"
      ? "border-brand-600/40 bg-brand-600/10 text-brand-700"
      : tone === "accent"
        ? "border-accent-strong/45 bg-accent/10 text-accent-strong"
        : "border-line bg-surface-muted text-ink-muted";
  return (
    <span
      className={`rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${styles}`}
    >
      {children}
    </span>
  );
}
