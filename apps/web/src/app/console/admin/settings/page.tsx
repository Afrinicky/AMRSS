import { EmptyState } from "@/components/admin";
import { BannerFigure, PageHeading, Shell } from "@/components/shell";
import { api } from "@/lib/api";
import { requireProfile } from "@/lib/session";
import type { PlatformSetting, WatchedOrganism } from "@/lib/api";

import { saveAlertPhenotypes, saveResistanceBands, saveWatchList } from "./actions";

export const metadata = { title: "Settings" };

const FIELD = "mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink";
const LABEL = "block text-xs font-medium uppercase tracking-wide text-ink-muted";
const CARD = "rounded-[--radius-card] border border-line bg-surface";
const BUTTON =
  "rounded-lg border border-line px-4 py-2 text-sm font-medium text-ink hover:bg-surface-muted";

/** The phenotypes the methodology version defines, in the order a
 * microbiologist would list them. Labels only — the rules themselves live in
 * the `phenotype_flags` methodology version, and a code here that no rule
 * defines is simply never raised. */
const PHENOTYPES: Array<{ code: string; label: string; detail: string }> = [
  {
    code: "CRE_SCREEN",
    label: "Carbapenem-resistant Enterobacterales",
    detail: "Carbapenem-non-susceptible. Screening-level; carbapenemase is not confirmed.",
  },
  {
    code: "ESBL_SCREEN",
    label: "ESBL phenotype",
    detail: "Third-generation cephalosporin-resistant Enterobacterales.",
  },
  {
    code: "MRSA_SCREEN",
    label: "MRSA phenotype",
    detail: "Cefoxitin-resistant Staphylococcus aureus.",
  },
  {
    code: "VRE_SCREEN",
    label: "Vancomycin-resistant Enterococcus",
    detail: "Vancomycin-resistant Enterococcus faecalis or faecium.",
  },
  {
    code: "FLUCONAZOLE_NS_YEAST",
    label: "Fluconazole-non-susceptible yeast",
    detail: "Not an alert by default; most laboratories report few yeast isolates.",
  },
];

const TIER_LABEL: Record<string, string> = {
  critical: "Critical priority",
  high: "High priority",
  medium: "Medium priority",
};

/**
 * Platform settings (SDD 5.2, 13.5).
 *
 * Everything on this page changes how the map reads, and all of it is national.
 * That is the one design decision worth stating: a national map whose regions
 * each coloured their pins by their own thresholds would still render, and it
 * would be a lie — two pins drawn the same colour would mean different things
 * and nobody looking could tell. So the knobs are held at national authority
 * and everybody else reads them, because the bands are the legend and a legend
 * hidden behind an administrative permission makes the colours unreadable for
 * the people the map is for.
 */
export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const profile = await requireProfile();
  const params = await searchParams;

  const [settings, watchList] = await Promise.all([
    api.settings().catch(() => null),
    api.watchList().catch(() => null),
  ]);

  const bands = settings?.settings.find((s) => s.key === "map.resistance_bands");
  const phenotypes = settings?.settings.find((s) => s.key === "map.alert_phenotypes");
  const canEdit = settings?.can_edit ?? false;
  const watched = watchList?.organisms.filter((o) => o.is_watched).length ?? 0;

  return (
    <Shell profile={profile} current="/console/admin">
      <PageHeading
        title="Settings"
        description="How the surveillance map reads resistance, and which organisms the programme watches."
        aside={
          <>
            <BannerFigure
              label="Amber at"
              value={bands ? `${bands.value.amber_at}%` : "—"}
              detail={bands ? `Red at ${bands.value.red_at}%` : ""}
            />
            <BannerFigure
              label="Watched"
              value={watched}
              detail="Organisms of public health importance"
            />
          </>
        }
      />

      <div className="space-y-6">
        {params.error ? <Notice tone="warn">{params.error}</Notice> : null}
        {params.ok ? <Notice tone="ok">{params.ok}</Notice> : null}

        {!canEdit ? (
          <Notice tone="info">
            These values are set nationally so that a colour means the same thing in every
            region. You can see them here; changing them is national authority.
          </Notice>
        ) : null}

        {bands ? <ResistanceBands setting={bands} canEdit={canEdit} /> : null}
        {phenotypes ? <AlertPhenotypes setting={phenotypes} canEdit={canEdit} /> : null}
        {watchList ? (
          <WatchListPanel organisms={watchList.organisms} canEdit={watchList.can_edit} />
        ) : (
          <EmptyState>The organism dictionary could not be read.</EmptyState>
        )}
      </div>
    </Shell>
  );
}

function ResistanceBands({
  setting,
  canEdit,
}: {
  setting: PlatformSetting;
  canEdit: boolean;
}) {
  const amber = Number(setting.value.amber_at);
  const red = Number(setting.value.red_at);
  const minimum = Number(setting.value.minimum_isolates);

  return (
    <section className={CARD}>
      <Header setting={setting} />
      <form action={saveResistanceBands} className="space-y-5 px-4 py-4">
        <BandPreview amber={amber} red={red} />

        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <label htmlFor="amber_at" className={LABEL}>
              Amber from (%)
            </label>
            <input
              id="amber_at"
              name="amber_at"
              type="number"
              step="0.1"
              min={0}
              max={100}
              defaultValue={amber}
              disabled={!canEdit}
              className={FIELD}
            />
          </div>
          <div>
            <label htmlFor="red_at" className={LABEL}>
              Red from (%)
            </label>
            <input
              id="red_at"
              name="red_at"
              type="number"
              step="0.1"
              min={0}
              max={100}
              defaultValue={red}
              disabled={!canEdit}
              className={FIELD}
            />
          </div>
          <div>
            <label htmlFor="minimum_isolates" className={LABEL}>
              Minimum isolates
            </label>
            <input
              id="minimum_isolates"
              name="minimum_isolates"
              type="number"
              min={0}
              max={10000}
              defaultValue={minimum}
              disabled={!canEdit}
              className={FIELD}
            />
            <p className="mt-1 text-xs text-ink-muted">
              Below this, a facility is drawn grey rather than green.
            </p>
          </div>
        </div>

        {canEdit ? (
          <button type="submit" className={BUTTON}>
            Save colour bands
          </button>
        ) : null}
      </form>
    </section>
  );
}

/** The three bands drawn to scale.
 *
 * Two numbers in two boxes do not show that amber is a narrow sliver and red
 * is most of the scale. A bar does, at a glance, and it is the same bar the
 * map is coloured from. */
function BandPreview({ amber, red }: { amber: number; red: number }) {
  const clamp = (value: number) => Math.max(0, Math.min(100, value));
  const green = clamp(amber);
  const middle = Math.max(0, clamp(red) - green);
  const rest = Math.max(0, 100 - green - middle);

  return (
    <div>
      <div
        className="flex h-2.5 overflow-hidden rounded-full"
        role="img"
        aria-label={`Green below ${amber}%, amber from ${amber}% to ${red}%, red from ${red}%`}
      >
        {/* The clinical family, not the brand greens: this bar encodes a
         * resistance proportion, and globals.css reserves brand colour for
         * chrome precisely so a data encoding cannot borrow it. */}
        <span style={{ width: `${green}%` }} className="bg-sir-s" />
        <span style={{ width: `${middle}%` }} className="bg-sir-i" />
        <span style={{ width: `${rest}%` }} className="bg-sir-r" />
      </div>
      <div className="mt-1.5 flex justify-between text-xs text-ink-muted">
        <span>0%</span>
        <span>Resistance proportion</span>
        <span>100%</span>
      </div>
    </div>
  );
}

function AlertPhenotypes({
  setting,
  canEdit,
}: {
  setting: PlatformSetting;
  canEdit: boolean;
}) {
  const selected = new Set((setting.value.codes as string[]) ?? []);
  const window = Number(setting.value.window_days);

  return (
    <section className={CARD}>
      <Header setting={setting} />
      <form action={saveAlertPhenotypes} className="space-y-4 px-4 py-4">
        <ul className="space-y-2">
          {PHENOTYPES.map((phenotype) => (
            <li key={phenotype.code}>
              <label className="flex gap-3 rounded-lg border border-line px-3 py-2.5 hover:bg-surface-muted">
                <input
                  type="checkbox"
                  name="codes"
                  value={phenotype.code}
                  defaultChecked={selected.has(phenotype.code)}
                  disabled={!canEdit}
                  className="mt-0.5 size-4 shrink-0 accent-[--color-brand-600]"
                />
                <span>
                  <span className="block text-sm font-medium text-ink">{phenotype.label}</span>
                  <span className="block text-xs text-ink-muted">{phenotype.detail}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>

        <div className="sm:max-w-xs">
          <label htmlFor="window_days" className={LABEL}>
            Alert window (days)
          </label>
          <input
            id="window_days"
            name="window_days"
            type="number"
            min={1}
            max={365}
            defaultValue={window}
            disabled={!canEdit}
            className={FIELD}
          />
        </div>

        {canEdit ? (
          <button type="submit" className={BUTTON}>
            Save alert phenotypes
          </button>
        ) : null}
      </form>
    </section>
  );
}

/** "A", "A and B", "A, B and C" — the serial comma omitted, as the rest of the
 * programme's prose omits it. */
function formatList(items: string[]) {
  if (items.length < 2) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function WatchListPanel({
  organisms,
  canEdit,
}: {
  organisms: WatchedOrganism[];
  canEdit: boolean;
}) {
  const groups = ["critical", "high", "medium", "unlisted"] as const;
  const byTier = new Map<string, WatchedOrganism[]>(groups.map((g) => [g, []]));
  for (const organism of organisms) {
    byTier.get(organism.tier ?? "unlisted")?.push(organism);
  }
  // Every distinct list, not the first one found: the fungal tiers come from a
  // separate WHO publication, and naming only the bacterial list would
  // attribute Candidozyma auris to a document that does not mention it.
  const sources = [...new Set(organisms.map((o) => o.source).filter(Boolean))] as string[];

  return (
    <section className={CARD}>
      <div className="border-b border-line px-4 py-3">
        <h2 className="text-sm font-medium text-ink">Organisms of public health importance</h2>
        <p className="mt-1 text-sm text-ink-muted">
          A facility reporting one of these with an alert phenotype is drawn red whatever its
          overall proportion. The same list drives below-threshold alerting.
        </p>
      </div>

      <form action={saveWatchList} className="space-y-5 px-4 py-4">
        {groups.map((tier) => {
          const members = byTier.get(tier) ?? [];
          if (members.length === 0) return null;
          return (
            <fieldset key={tier}>
              <legend className={LABEL}>
                {TIER_LABEL[tier] ?? "Not on a published list"}
                <span className="ml-2 font-normal normal-case tracking-normal">
                  {members.length}
                </span>
              </legend>
              <ul className="mt-2 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {members.map((organism) => (
                  <li key={organism.id}>
                    <label className="flex items-start gap-2.5 rounded-lg px-2 py-1.5 hover:bg-surface-muted">
                      <input
                        type="checkbox"
                        name="organism_ids"
                        value={organism.id}
                        defaultChecked={organism.is_watched}
                        disabled={!canEdit}
                        className="mt-0.5 size-4 shrink-0 accent-[--color-brand-600]"
                      />
                      <span className="text-sm text-ink">{organism.name}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
          );
        })}

        {sources.length > 0 ? (
          <p className="text-xs text-ink-muted">
            Priority groups as published in the {formatList(sources)}. The grouping is reference
            information; which organisms the programme watches is the decision made here.
          </p>
        ) : null}

        {canEdit ? (
          <button type="submit" className={BUTTON}>
            Save watch list
          </button>
        ) : null}
      </form>
    </section>
  );
}

function Header({ setting }: { setting: PlatformSetting }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line px-4 py-3">
      <div>
        <h2 className="text-sm font-medium text-ink">{setting.label}</h2>
        <p className="mt-1 text-sm text-ink-muted">{setting.description}</p>
      </div>
      <p className="text-xs text-ink-muted">
        {setting.is_default
          ? "Shipped default"
          : `Set by ${setting.updated_by ?? "an administrator"}`}
      </p>
    </div>
  );
}

function Notice({
  tone,
  children,
}: {
  tone: "ok" | "warn" | "info";
  children: React.ReactNode;
}) {
  const border =
    tone === "ok"
      ? "border-brand-600/40 bg-brand-50"
      : tone === "warn"
        ? "border-accent-strong/45 bg-accent/10"
        : "border-line bg-surface-muted";
  return (
    <p role="status" className={`rounded-[--radius-card] border px-4 py-3 text-sm text-ink ${border}`}>
      {children}
    </p>
  );
}
