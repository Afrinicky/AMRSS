import { EmptyState } from "@/components/admin";
import { BannerFigure, PageHeading, Shell } from "@/components/shell";
import { api } from "@/lib/api";
import { requireProfile } from "@/lib/session";

import { Registry } from "./registry";

export const metadata = { title: "Data headers" };

/**
 * The headers the platform collects, and which of them a facility must map.
 *
 * WHONET has a configuration rather than a schema: the same concept is
 * SPEC_DATE at one bench, DATE_SPEC at the next, and a laboratory that added
 * two local columns in 2019 still has them. The platform therefore declares
 * the headers and each facility declares which of its own columns means which.
 * This page is the first half of that — the declaration — and it is national
 * because the second half, every facility's mapping, points at it.
 */
export default async function DataHeadersPage() {
  const profile = await requireProfile();
  const registry = await api.platformFields(true).catch(() => null);

  if (!registry) {
    return (
      <Shell profile={profile} current="/console/admin">
        <PageHeading title="Data headers" description="The fields a facility maps its columns onto." />
        <EmptyState>The data headers could not be read.</EmptyState>
      </Shell>
    );
  }

  const active = registry.fields.filter((row) => row.is_active);
  const transmitted = active.filter((row) => row.transmission === "surveillance").length;

  return (
    <Shell profile={profile} current="/console/admin">
      <PageHeading
        title="Data headers"
        description="The fields a facility maps its WHONET columns onto, and which of them it must map before it may upload."
        aside={
          <>
            <BannerFigure label="In use" value={active.length} detail={`${registry.required_count} compulsory`} />
            <BannerFigure label="Transmitted" value={transmitted} detail="Leave the laboratory" />
          </>
        }
      />

      {registry.can_edit ? null : (
        <p className="mb-6 rounded-[--radius-card] border border-line bg-surface px-4 py-3 text-sm text-ink-muted">
          Data headers are declared nationally, so that one facility&rsquo;s mapping means the same
          as another&rsquo;s. Changing them is national authority.
        </p>
      )}

      <Registry registry={registry} />
    </Shell>
  );
}
