import { notFound } from "next/navigation";

import { EmptyState, ScrollTable } from "@/components/admin";
import { Modal } from "@/components/modal";
import { BannerFigure, PageHeading, Shell } from "@/components/shell";
import { api } from "@/lib/api";
import { requireProfile } from "@/lib/session";
import type { AccessCatalogue, PermissionInfo, RoleInfo } from "@/lib/api";

import {
  createRole,
  deleteRole,
  editRole,
  restoreTier,
  setRoleActive,
  setTierPermissions,
} from "./actions";

export const metadata = { title: "Roles" };

const FIELD = "mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink";
const LABEL = "block text-xs font-medium uppercase tracking-wide text-ink-muted";

const TIER_LABEL: Record<string, string> = {
  clinician: "Clinician",
  laboratory_staff: "Laboratory scientist",
  facility_administrator: "Facility administrator",
  district_amr_administrator: "District AMR administrator",
  regional_amr_administrator: "Regional AMR administrator",
  superadmin: "Superadmin",
};

const SCOPE_LABEL: Record<string, string> = {
  facility: "Own laboratory",
  district: "Own district",
  regional: "Whole region",
  national: "Whole country",
};

/**
 * Roles.
 *
 * A role here is a *permission set attached to a built-in tier*, never a new
 * rung on the authority ladder. The tier decides rank and geography — who
 * outranks whom, which block or district bounds the account — so every scope
 * rule in the API keeps working unchanged, and a role defined at runtime cannot
 * be used to outrank the person who defined it. What the role decides is which
 * of that tier's permissions its holders actually get.
 *
 * Which is why the checklist on each form is drawn from the tier's own
 * permissions and nothing wider: offering a box the API would refuse is the
 * failure this page exists to avoid.
 *
 * A built-in tier can be opened here too, and its permissions tuned, because
 * the programme needs to adjust one without waiting for a release. The shipped
 * set stays in source, so the panel shows what was added and what was taken
 * away and offers to put it back in one action. The superadmin tier is the
 * exception: it is fixed, which is what guarantees there is always an account
 * able to undo a change made on this screen.
 *
 * The page itself is national authority only, and answers 404 to anybody else
 * rather than showing a screen whose every control is refused — the same rule
 * the API applies, for the same reason: what you cannot do, you cannot see.
 */
export default async function RolesPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; ok?: string }>;
}) {
  const profile = await requireProfile();
  const params = await searchParams;
  const catalogue = await api.accessCatalogue();
  if (!catalogue.may_define_roles) notFound();

  const builtins = catalogue.roles.filter((role) => role.is_builtin);
  const custom = catalogue.roles.filter((role) => !role.is_builtin);
  const changedTiers = builtins.filter((role) => role.is_overridden).length;

  // The tiers this caller may build a role on, each carrying the permissions
  // that tier holds — the ceiling for anything defined on it.
  const tiers = builtins.map((role) => ({
    value: role.base_role,
    label: TIER_LABEL[role.base_role] ?? role.base_role,
    permissions: role.permissions,
  }));

  return (
    <Shell profile={profile} current="/console/admin">
      <PageHeading
        title="Roles"
        description="Every role is a set of permissions on one of the six tiers. The tier fixes rank and geography; the role decides what its holders may do within it."
        aside={
          <>
            <BannerFigure
              label="Tiers"
              value={builtins.length}
              detail={
                changedTiers === 0
                  ? "Built in, as the release shipped them"
                  : `${changedTiers} changed from the release`
              }
            />
            <BannerFigure label="Custom roles" value={custom.length} detail="Defined here" />
          </>
        }
      />

      <div className="space-y-6">
        {params.error ? <Notice tone="warn">{params.error}</Notice> : null}
        {params.ok ? <Notice tone="ok">{params.ok}</Notice> : null}

        <section className="space-y-3">
          <h2 className="text-sm font-medium text-ink">Custom roles</h2>
          {custom.length === 0 ? (
            <EmptyState>
              No custom role has been defined. The six built-in tiers cover the programme as
              designed; define a role when a group of people needs a narrower or wider set of one
              tier&rsquo;s permissions than the tier itself gives.
            </EmptyState>
          ) : (
            <ScrollTable>
              <caption className="sr-only">Custom roles</caption>
              <thead>
                <tr className="border-b border-line text-left">
                  <th scope="col" className="px-3 py-2 font-medium">Role</th>
                  <th scope="col" className="px-3 py-2 font-medium">Built on</th>
                  <th scope="col" className="px-3 py-2 font-medium">Reads</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Permissions</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Accounts</th>
                  <th scope="col" className="px-3 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {custom.map((role) => (
                  <tr key={role.key} className="border-b border-line last:border-0">
                    <th scope="row" className="px-3 py-2 text-left font-medium text-ink">
                      {role.editable ? (
                        <RoleModal role={role} catalogue={catalogue} />
                      ) : (
                        role.name
                      )}
                    </th>
                    <td className="px-3 py-2 text-ink-muted">
                      {TIER_LABEL[role.base_role] ?? role.base_role}
                    </td>
                    <td className="px-3 py-2 text-ink-muted">
                      {SCOPE_LABEL[role.default_view_scope] ?? role.default_view_scope}
                    </td>
                    <td className="tabular px-3 py-2 text-right">{role.permissions.length}</td>
                    <td className="tabular px-3 py-2 text-right">{role.account_count}</td>
                    <td className="px-3 py-2 text-ink-muted">
                      {role.is_active ? "Active" : "Inactive"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </ScrollTable>
          )}
        </section>

        {tiers.length > 0 ? (
          <section className="rounded-[--radius-card] border border-line bg-surface p-4">
            <h2 className="text-sm font-medium text-ink">Define a role</h2>
            <p className="measure-wide mt-1 text-xs text-ink-muted">
              Choose the tier it is built on, then the permissions it carries. A role can never
              carry more than its tier does, so each tier has its own list below — fill in the one
              you want and leave the rest alone.
            </p>
            <div className="mt-4 space-y-3">
              {tiers.map((tier) => (
                <details key={tier.value} className="rounded-lg border border-line bg-surface-tint">
                  <summary className="cursor-pointer px-3 py-2 text-sm font-medium text-ink">
                    {tier.label} tier
                    <span className="ml-2 font-normal text-ink-muted">
                      {tier.permissions.length} permissions available
                    </span>
                  </summary>
                  <form action={createRole} className="space-y-4 border-t border-line p-3">
                    <input type="hidden" name="base_role" value={tier.value} />
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <label htmlFor={`name-${tier.value}`} className={LABEL}>
                          Name
                        </label>
                        <input
                          id={`name-${tier.value}`}
                          name="name"
                          required
                          minLength={2}
                          maxLength={128}
                          className={FIELD}
                        />
                      </div>
                      <div>
                        <label htmlFor={`scope-${tier.value}`} className={LABEL}>
                          How far it reads by default
                        </label>
                        <select
                          id={`scope-${tier.value}`}
                          name="default_view_scope"
                          defaultValue=""
                          className={FIELD}
                        >
                          <option value="">Same as the tier</option>
                          {catalogue.scopes.map((scope) => (
                            <option
                              key={scope.value}
                              value={scope.value}
                              disabled={!scope.grantable}
                            >
                              {scope.label}
                              {scope.grantable ? "" : " — above your own"}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div>
                      <label htmlFor={`desc-${tier.value}`} className={LABEL}>
                        What it is for
                      </label>
                      <input
                        id={`desc-${tier.value}`}
                        name="description"
                        maxLength={1024}
                        className={FIELD}
                      />
                    </div>
                    <PermissionChecklist
                      catalogue={catalogue}
                      available={tier.permissions}
                      chosen={[]}
                      idPrefix={`new-${tier.value}`}
                    />
                    <button
                      type="submit"
                      className="rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-700"
                    >
                      Define role
                    </button>
                  </form>
                </details>
              ))}
            </div>
          </section>
        ) : null}

        <section className="space-y-3">
          <h2 className="text-sm font-medium text-ink">Built-in tiers</h2>
          <p className="measure-wide text-xs text-ink-muted">
            These are what the programme&rsquo;s authority is built out of. Open one to add or
            remove permissions for every account on it; the set the release shipped is kept, so a
            change can always be put back. The superadmin tier is fixed, so that there is always an
            account able to undo a change made here. To give one person more or less than their
            tier, change that account&rsquo;s permissions on the Accounts page instead.
          </p>
          <ul className="space-y-3">
            {builtins.map((role) => (
              <li
                key={role.key}
                className="rounded-[--radius-card] border border-line bg-surface p-4"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="text-sm font-medium text-ink">
                    {role.editable ? (
                      <TierModal role={role} catalogue={catalogue} />
                    ) : (
                      TIER_LABEL[role.base_role] ?? role.name
                    )}
                    {role.is_overridden ? (
                      <span className="ml-2 rounded-full border border-accent-strong/45 bg-accent/10 px-2 py-0.5 text-[0.6875rem] font-normal text-ink">
                        Changed from the release
                      </span>
                    ) : null}
                    {role.editable ? null : (
                      <span className="ml-2 text-xs font-normal text-ink-muted">Fixed</span>
                    )}
                  </h3>
                  <span className="text-xs text-ink-muted">
                    reads {SCOPE_LABEL[role.default_view_scope] ?? role.default_view_scope} ·{" "}
                    {role.account_count} {role.account_count === 1 ? "account" : "accounts"}
                  </span>
                </div>
                <PermissionSummary catalogue={catalogue} values={role.permissions} />
              </li>
            ))}
          </ul>
        </section>
      </div>
    </Shell>
  );
}

/** The permissions a role carries, named rather than listed as codes. */
function PermissionSummary({
  catalogue,
  values,
}: {
  catalogue: AccessCatalogue;
  values: string[];
}) {
  const held = new Set(values);
  const groups = catalogue.groups
    .map((group) => ({
      group,
      members: catalogue.permissions.filter(
        (permission) => permission.group === group && held.has(permission.value),
      ),
    }))
    .filter((entry) => entry.members.length > 0);

  if (groups.length === 0) {
    return <p className="mt-2 text-xs text-ink-muted">No permissions.</p>;
  }

  return (
    <dl className="mt-3 grid gap-3 sm:grid-cols-2">
      {groups.map(({ group, members }) => (
        <div key={group}>
          <dt className={LABEL}>{group}</dt>
          <dd className="mt-1 text-xs text-ink-muted">
            {members.map((permission) => permission.label).join(", ")}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * The checklist a role is built from.
 *
 * `available` is the tier's own permission set, so no box here is one the API
 * would refuse. A checkbox form submits one entry per checked box and nothing
 * for the rest, which is exactly the shape a full replacement wants: the
 * unchecked boxes are as much of the answer as the checked ones.
 */
function PermissionChecklist({
  catalogue,
  available,
  chosen,
  idPrefix,
}: {
  catalogue: AccessCatalogue;
  available: string[];
  chosen: string[];
  idPrefix: string;
}) {
  const offered = new Set(available);
  const checked = new Set(chosen);
  const groups = catalogue.groups
    .map((group) => ({
      group,
      members: catalogue.permissions.filter(
        (permission) => permission.group === group && offered.has(permission.value),
      ),
    }))
    .filter((entry) => entry.members.length > 0);

  return (
    <fieldset className="space-y-4">
      <legend className={LABEL}>Permissions</legend>
      {groups.map(({ group, members }) => (
        <div key={group}>
          <h4 className="text-xs font-medium text-ink">{group}</h4>
          <ul className="mt-2 space-y-1.5">
            {members.map((permission: PermissionInfo) => (
              <li key={permission.value}>
                <label
                  htmlFor={`${idPrefix}-${permission.value}`}
                  className="flex items-start gap-2 rounded-lg border border-line bg-surface px-3 py-2"
                >
                  <input
                    id={`${idPrefix}-${permission.value}`}
                    type="checkbox"
                    name="permissions"
                    value={permission.value}
                    defaultChecked={checked.has(permission.value)}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm text-ink">{permission.label}</span>
                    <span className="block text-xs text-ink-muted">{permission.description}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </fieldset>
  );
}

/**
 * One built-in tier, opened in place: which of its permissions its accounts
 * hold, and a way back to the set the release shipped.
 *
 * Only the permissions. A tier's name, its rank and the geography that bounds
 * it are what every scope rule in the API is written against, so they are not
 * offered here — what the programme needs to tune between releases is what a
 * tier may *do*, not where it sits.
 *
 * The checklist is drawn from every permission except the national-only ones,
 * which is wider than a custom role's list on purpose: a custom role is capped
 * by its tier, and this *is* the tier. The national-only ones are left out
 * because writing one into a tier would hand it to every account on that tier
 * with no grant for anybody to review — the API refuses them, and a box that
 * would be refused does not belong on the form.
 *
 * What was added and what was taken away is named above the checklist rather
 * than left for the reader to diff against a release note. That, and the
 * restore, are the whole reason the shipped set is still kept separately.
 */
function TierModal({ role, catalogue }: { role: RoleInfo; catalogue: AccessCatalogue }) {
  const label = TIER_LABEL[role.base_role] ?? role.name;
  const offered = catalogue.permissions
    .filter((permission) => !permission.national_only)
    .map((permission) => permission.value);
  const shipped = new Set(role.builtin_permissions);
  const held = new Set(role.permissions);
  const added = role.permissions.filter((value) => !shipped.has(value));
  const removed = role.builtin_permissions.filter((value) => !held.has(value));

  return (
    <Modal
      label={`Change the ${label} tier`}
      title={
        <span>
          {label}
          <span className="ml-2 font-normal text-ink-muted">tier</span>
        </span>
      }
      triggerLabel={label}
      triggerClassName="text-left font-medium text-brand-700 hover:underline"
    >
      <div className="space-y-5">
        <p className="text-xs text-ink-muted">
          {role.account_count === 0
            ? "No account is on this tier."
            : `${role.account_count} ${role.account_count === 1 ? "account is" : "accounts are"} on this tier. A change takes effect at their next request.`}
        </p>

        {added.length > 0 || removed.length > 0 ? (
          <dl className="space-y-2 rounded-lg border border-accent-strong/45 bg-accent/10 px-3 py-2">
            {added.length > 0 ? (
              <div>
                <dt className={LABEL}>Added</dt>
                <dd className="mt-1 text-xs text-ink">{named(catalogue, added)}</dd>
              </div>
            ) : null}
            {removed.length > 0 ? (
              <div>
                <dt className={LABEL}>Removed</dt>
                <dd className="mt-1 text-xs text-ink">{named(catalogue, removed)}</dd>
              </div>
            ) : null}
          </dl>
        ) : null}

        <form action={setTierPermissions} className="space-y-4">
          <input type="hidden" name="role_id" value={role.id ?? ""} />
          <input type="hidden" name="tier_label" value={`The ${label} tier`} />
          <PermissionChecklist
            catalogue={catalogue}
            available={offered}
            chosen={role.permissions}
            idPrefix={`tier-${role.key}`}
          />
          <button
            type="submit"
            className="rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-700"
          >
            Save permissions
          </button>
        </form>

        {role.is_overridden ? (
          <form action={restoreTier} className="border-t border-line pt-4">
            <input type="hidden" name="role_id" value={role.id ?? ""} />
            <input type="hidden" name="tier_label" value={`The ${label} tier`} />
            <button
              type="submit"
              className="rounded-lg border border-line px-3 py-2 text-sm font-medium text-ink hover:bg-surface-muted"
            >
              Restore the built-in set
            </button>
            <p className="mt-1 text-xs text-ink-muted">
              Drops the change and goes back to the permissions this release ships the tier with.
            </p>
          </form>
        ) : null}
      </div>
    </Modal>
  );
}

/** Permission values, read back as the names on the checklist. */
function named(catalogue: AccessCatalogue, values: string[]): string {
  return values
    .map(
      (value) =>
        catalogue.permissions.find((permission) => permission.value === value)?.label ?? value,
    )
    .join(", ");
}

/**
 * One custom role, opened in place: its permissions, whether it is active, and
 * deletion behind a typed confirmation.
 *
 * The tier is shown but not editable. Moving a role between tiers would move
 * every account holding it to a different rank and a different geography in one
 * click, which is an account-by-account decision — so the API has no field for
 * it and neither does this.
 */
function RoleModal({ role, catalogue }: { role: RoleInfo; catalogue: AccessCatalogue }) {
  const tier = catalogue.roles.find(
    (candidate) => candidate.is_builtin && candidate.base_role === role.base_role,
  );
  const available = tier?.permissions ?? role.permissions;

  return (
    <Modal
      label={`Manage ${role.name}`}
      title={
        <span>
          {role.name}
          <span className="ml-2 font-normal text-ink-muted">
            on {TIER_LABEL[role.base_role] ?? role.base_role}
          </span>
        </span>
      }
      triggerLabel={role.name}
      triggerClassName="text-left font-medium text-brand-700 hover:underline"
    >
      <div className="space-y-5">
        <p className="text-xs text-ink-muted">
          {role.account_count === 0
            ? "No account holds this role."
            : `${role.account_count} ${role.account_count === 1 ? "account holds" : "accounts hold"} this role. A change takes effect at their next request.`}
        </p>

        <form action={editRole} className="space-y-4">
          <input type="hidden" name="role_id" value={role.id ?? ""} />
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor={`rname-${role.key}`} className={LABEL}>
                Name
              </label>
              <input
                id={`rname-${role.key}`}
                name="name"
                defaultValue={role.name}
                minLength={2}
                maxLength={128}
                className={FIELD}
              />
            </div>
            <div>
              <label htmlFor={`rscope-${role.key}`} className={LABEL}>
                How far it reads by default
              </label>
              <select
                id={`rscope-${role.key}`}
                name="default_view_scope"
                defaultValue={role.default_view_scope}
                className={FIELD}
              >
                <option value="">Same as the tier</option>
                {catalogue.scopes.map((scope) => (
                  <option key={scope.value} value={scope.value} disabled={!scope.grantable}>
                    {scope.label}
                    {scope.grantable ? "" : " — above your own"}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div>
            <label htmlFor={`rdesc-${role.key}`} className={LABEL}>
              What it is for
            </label>
            <input
              id={`rdesc-${role.key}`}
              name="description"
              defaultValue={role.description}
              maxLength={1024}
              className={FIELD}
            />
          </div>
          <PermissionChecklist
            catalogue={catalogue}
            available={available}
            chosen={role.permissions}
            idPrefix={`edit-${role.key}`}
          />
          <button
            type="submit"
            className="rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-700"
          >
            Save role
          </button>
        </form>

        <form action={setRoleActive} className="border-t border-line pt-4">
          <input type="hidden" name="role_id" value={role.id ?? ""} />
          <input type="hidden" name="is_active" value={role.is_active ? "false" : "true"} />
          <button
            type="submit"
            className="rounded-lg border border-line px-3 py-2 text-sm font-medium text-ink hover:bg-surface-muted"
          >
            {role.is_active ? "Deactivate role" : "Reactivate role"}
          </button>
          <p className="mt-1 text-xs text-ink-muted">
            {role.is_active
              ? "Accounts keep the role on record but fall back to their tier's own permissions until it is reactivated."
              : "Accounts holding it get its permissions again."}
          </p>
        </form>

        <details className="rounded-lg border border-sir-r/40 bg-sir-r/5">
          <summary className="cursor-pointer px-3 py-2 text-sm font-medium text-sir-r">
            Delete this role
          </summary>
          <form action={deleteRole} className="space-y-2 border-t border-sir-r/30 p-3">
            <input type="hidden" name="role_id" value={role.id ?? ""} />
            <p className="text-xs text-ink-muted">
              Refused while any account still holds it. Move those accounts to another role first,
              or deactivate this one instead.
            </p>
            <label htmlFor={`rdel-${role.key}`} className={LABEL}>
              Type <span className="font-mono text-ink">{role.name}</span> to confirm
            </label>
            <input id={`rdel-${role.key}`} name="confirm" autoComplete="off" className={FIELD} />
            <button
              type="submit"
              className="rounded-lg bg-sir-r px-3 py-2 text-sm font-medium text-white hover:opacity-90"
            >
              Delete role
            </button>
          </form>
        </details>
      </div>
    </Modal>
  );
}

function Notice({ tone, children }: { tone: "ok" | "warn"; children: React.ReactNode }) {
  return (
    <p
      role="status"
      className={`rounded-[--radius-card] border px-4 py-3 text-sm text-ink ${
        tone === "ok" ? "border-brand-600/40 bg-brand-50" : "border-accent-strong/45 bg-accent/10"
      }`}
    >
      {children}
    </p>
  );
}
