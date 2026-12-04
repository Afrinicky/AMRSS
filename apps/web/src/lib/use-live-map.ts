"use client";

/**
 * Keeping the map current while somebody is looking at it.
 *
 * The overview is a server-rendered page, so without this the map is as old as
 * the last navigation — which on a screen left open in an office is however
 * long ago that was. A surveillance map that is quietly hours stale is worse
 * than one that is obviously old: the colours look live, so they get believed.
 *
 * Polled rather than streamed, and only while the tab is in front. A socket
 * would hold a connection per open tab against an instance that sleeps when
 * idle, for a payload that changes when a laboratory uploads — minutes apart at
 * best. Stopping entirely on `visibilitychange` is the other half: a dashboard
 * forgotten in a background tab must not spend the night asking.
 */

import { useEffect, useRef, useState } from "react";

import type { MapPayload } from "@/lib/api";

/** Long enough that a wall display costs two requests a minute. */
const EVERY_MS = 30_000;

/** How long a place that has just changed stays marked as changed. */
const FLASH_MS = 1600;

const NOTHING: ReadonlySet<string> = new Set();

export function useLiveMap(initial: MapPayload) {
  const [data, setData] = useState(initial);
  const [changed, setChanged] = useState<ReadonlySet<string>>(NOTHING);
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);
  const latest = useRef(initial);

  // A server navigation — a filter applied, a form submitted, `router.refresh`
  // — wins over whatever the last poll left behind.
  //
  // The clock is set here rather than only after the first poll: what the
  // server rendered *is* current, and leaving the mark off for the first half
  // minute would say the map is not being kept up when it is. Set in an
  // effect, so the server and the first client render still agree.
  useEffect(() => {
    latest.current = initial;
    setData(initial);
    setRefreshedAt(Date.now());
  }, [initial]);

  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    let clearFlash: number | undefined;

    const tick = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const response = await fetch("/api/map", { cache: "no-store" });
        if (!response.ok || !live) return;
        const next = (await response.json()) as MapPayload;
        if (!live) return;
        const moved = difference(latest.current, next);
        latest.current = next;
        setData(next);
        setRefreshedAt(Date.now());
        if (moved.size > 0) {
          setChanged(moved);
          window.clearTimeout(clearFlash);
          clearFlash = window.setTimeout(() => live && setChanged(NOTHING), FLASH_MS);
        }
      } catch {
        // A refresh that fails leaves the last good map on screen. Blanking it
        // would turn a dropped request into "no laboratories are reporting".
      }
    };

    const stop = () => {
      window.clearInterval(timer);
      timer = undefined;
    };

    const start = () => {
      stop();
      if (document.visibilityState === "visible") timer = window.setInterval(tick, EVERY_MS);
    };

    const onVisibility = () => {
      if (document.visibilityState !== "visible") {
        stop();
        return;
      }
      // Catch up at once on return: the figures are as old as the time away.
      void tick();
      start();
    };

    document.addEventListener("visibilitychange", onVisibility);
    start();
    return () => {
      live = false;
      stop();
      window.clearTimeout(clearFlash);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return { data, changed, refreshedAt };
}

/**
 * Which places are not what they were.
 *
 * Identity, colour and volume — a newly enrolled laboratory, a district that
 * has crossed a threshold, a site that has just uploaded. Deliberately not the
 * percentage alone: a tenth of a point is arithmetic, not news, and flashing
 * the whole country every thirty seconds would teach everyone to ignore it.
 */
function difference(before: MapPayload, after: MapPayload): ReadonlySet<string> {
  const moved = new Set<string>();
  const levels: Array<[Array<Place>, Array<Place>]> = [
    [before.regions, after.regions],
    [before.districts, after.districts],
    [before.facilities, after.facilities],
  ];
  for (const [was, now] of levels) {
    const previous = new Map(was.map((place) => [place.id, place]));
    for (const place of now) {
      const old = previous.get(place.id);
      if (
        !old ||
        old.tone !== place.tone ||
        old.isolate_count !== place.isolate_count ||
        old.is_syncing !== place.is_syncing
      ) {
        moved.add(place.id);
      }
    }
  }
  return moved;
}

interface Place {
  id: string;
  tone: string;
  isolate_count: number;
  is_syncing: boolean;
}
