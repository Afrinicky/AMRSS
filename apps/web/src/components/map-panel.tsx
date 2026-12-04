"use client";

/**
 * The map as it sits on the overview, with the one piece of behaviour the map
 * itself must not own: where a click goes.
 *
 * Kept apart so the map stays a drawing of what it was handed. Routing is the
 * page's business, and a component that navigates is a component that cannot
 * be rendered anywhere else.
 *
 * Every click lands on the antibiogram, filtered to the place clicked. That is
 * the point of a map in this application: the colours are an antibiogram drawn
 * as geography, so the obvious question about a shape — what is behind this
 * colour — is answered by the table the colour came from, already narrowed.
 */

import { useRouter } from "next/navigation";

import { SurveillanceMap, type MapTarget } from "@/components/surveillance-map";
import type { MapPayload } from "@/lib/api";
import { useLiveMap } from "@/lib/use-live-map";

const PARAM: Record<MapTarget["kind"], string> = {
  region: "regional_block_id",
  district: "district_id",
  facility: "facility_id",
};

export function MapPanel({ data: served }: { data: MapPayload }) {
  const router = useRouter();
  const { data, changed, refreshedAt } = useLiveMap(served);

  const open = (target: MapTarget) => {
    router.push(`/console/antibiogram?${PARAM[target.kind]}=${target.id}`);
  };

  const reporting = data.facilities.filter((f) => f.isolate_count > 0).length;
  const alerting = data.facilities.filter((f) => f.alerts.length > 0).length;
  const receiving = data.facilities.filter((f) => f.is_syncing).length;

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_15rem]">
      <div className="relative aspect-[4/3] max-h-[32rem] overflow-hidden rounded-[--radius-card] border border-line sm:aspect-[3/2]">
        <SurveillanceMap data={data} onOpen={open} changed={changed} live={refreshedAt} />
      </div>

      <dl className="grid grid-cols-2 gap-3 lg:grid-cols-1 lg:content-start">
        <Tile label="Reporting" value={`${reporting} of ${data.facilities.length}`} />
        <Tile label="Districts" value={String(data.districts.length)} />
        <Tile
          label="Sites with alerts"
          value={String(alerting)}
          tone={alerting > 0 ? "red" : undefined}
        />
        <Tile label="Receiving now" value={String(receiving)} />
      </dl>
    </div>
  );
}

function Tile({ label, value, tone }: { label: string; value: string; tone?: "red" }) {
  return (
    <div className="rounded-[--radius-card] border border-line bg-surface px-3 py-2.5">
      <dt className="text-[11px] font-medium uppercase tracking-wide text-ink-muted">{label}</dt>
      <dd
        className={`tabular mt-0.5 text-xl font-semibold ${
          tone === "red" ? "text-sir-r" : "text-ink"
        }`}
      >
        {value}
      </dd>
    </div>
  );
}
