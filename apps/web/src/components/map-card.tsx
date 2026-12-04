"use client";

/**
 * What the map says when somebody points at something.
 *
 * A laboratory's card carries three small charts rather than three sentences.
 * The question a user is asking with the pointer is "what is happening here",
 * and "61% non-susceptible" does not answer it: a figure that has been falling
 * for a year and a figure that doubled last month read identically as text.
 * The shapes are the answer, and they are small enough to read in the second
 * the pointer is still.
 *
 * Every chart is drawn from the figures the API sent, which have already had
 * suppression applied. A thin month arrives as null and is drawn as a gap, not
 * as a zero — the one thing a sparkline must never do is invent a floor.
 */

import { useEffect, useRef, useState } from "react";

import type { MapPatterns } from "@/lib/api";

export interface MapCard {
  /** Client coordinates: the card follows the pointer, not the shape, because
   * the shape may be the size of the panel or the size of a full stop. */
  x: number;
  y: number;
  title: string;
  subtitle: string;
  lines: string[];
  tone: string;
  /** Laboratories only. A region pools too many laboratories for a single
   * sparkline to mean anything a reader could act on. */
  patterns?: MapPatterns;
}

/** Roughly the card's own size, used to decide which way it opens. */
const CARD = { width: 272, height: 260 };

export function HoverCard({ card }: { card: MapCard }) {
  const box = useRef<HTMLDivElement>(null);
  const [flip, setFlip] = useState({ x: false, y: false });

  // Measured rather than assumed once it is on screen: the card's height
  // depends on how many organisms the API had enough isolates to name.
  useEffect(() => {
    const height = box.current?.offsetHeight ?? CARD.height;
    const width = box.current?.offsetWidth ?? CARD.width;
    setFlip({
      x: card.x + width + 28 > window.innerWidth,
      y: card.y + height + 28 > window.innerHeight,
    });
  }, [card.x, card.y, card.title]);

  return (
    <div
      ref={box}
      className="map-hover"
      style={{
        left: card.x,
        top: card.y,
        transform: `translate(${flip.x ? "calc(-100% - 14px)" : "14px"}, ${
          flip.y ? "calc(-100% - 14px)" : "14px"
        })`,
      }}
      role="tooltip"
      aria-hidden
    >
      <div className="flex items-baseline gap-2">
        <span className={`map-swatch tone-${card.tone}`} aria-hidden />
        <p className="text-xs font-medium text-ink">{card.title}</p>
      </div>
      <p className="tabular mt-0.5 text-[11px] text-ink-muted">{card.subtitle}</p>
      {card.lines.map((line) => (
        <p key={line} className="tabular mt-0.5 text-[11px] text-ink-muted">
          {line}
        </p>
      ))}

      {card.patterns ? <Patterns patterns={card.patterns} /> : null}
    </div>
  );
}

function Patterns({ patterns }: { patterns: MapPatterns }) {
  const interpreted = patterns.susceptible + patterns.intermediate + patterns.resistant;
  const reported = patterns.trend.filter((point) => point.resistant_percent !== null);

  if (interpreted === 0 && patterns.organisms.length === 0) return null;

  return (
    <div className="mt-2 space-y-2 border-t border-line pt-2">
      {interpreted > 0 ? <SirSplit patterns={patterns} total={interpreted} /> : null}
      {patterns.organisms.length > 0 ? <Organisms patterns={patterns} /> : null}
      {reported.length > 1 ? <Sparkline patterns={patterns} /> : null}
    </div>
  );
}

/** Susceptible, intermediate and resistant as one bar: the shape of the result. */
function SirSplit({ patterns, total }: { patterns: MapPatterns; total: number }) {
  const parts: Array<[string, string, number]> = [
    ["S", "sir-s", patterns.susceptible],
    ["I", "sir-i", patterns.intermediate],
    ["R", "sir-r", patterns.resistant],
  ];
  return (
    <div>
      <Caption>Interpreted results</Caption>
      <div className="map-split mt-1" role="presentation">
        {parts.map(([key, token, count]) =>
          count > 0 ? (
            <span
              key={key}
              className={`map-split-part tone-${token}`}
              style={{ "--part": count / total } as React.CSSProperties}
            />
          ) : null,
        )}
      </div>
      <p className="tabular mt-1 flex gap-2 text-[10px] text-ink-muted">
        {parts.map(([key, , count]) => (
          <span key={key}>
            {key} {percent(count, total)}
          </span>
        ))}
      </p>
    </div>
  );
}

/** The organisms behind the figure, worst first. */
function Organisms({ patterns }: { patterns: MapPatterns }) {
  return (
    <div>
      <Caption>Non-susceptible by organism</Caption>
      <ul className="mt-1 space-y-1">
        {patterns.organisms.map((organism, index) => (
          <li key={organism.name} className="grid grid-cols-[1fr_2.25rem] items-center gap-1.5">
            <span className="map-bar-row">
              <span className="truncate text-[10px] italic text-ink">{organism.name}</span>
              <span
                className="map-bar"
                style={
                  {
                    "--share": organism.resistant_percent / 100,
                    "--step": index,
                  } as React.CSSProperties
                }
                aria-hidden
              />
            </span>
            <span className="tabular text-right text-[10px] text-ink-muted">
              {Math.round(organism.resistant_percent)}%
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const SPARK = { width: 240, height: 34, pad: 3 };

/**
 * The narrowest band of percentage points the sparkline will show.
 *
 * Drawn against the full nought-to-a-hundred it would be a flat line for every
 * laboratory on the map, because a year of resistance moves by single points.
 * Drawn against its own range alone it would be a mountain range for every
 * laboratory, because two points of noise would fill the box. A floor on the
 * span keeps a small change looking small and a real one visible.
 */
const SPARK_SPAN = 20;

/**
 * Twelve months of non-susceptibility.
 *
 * Drawn as separate segments rather than one polyline, so a suppressed month
 * breaks the line instead of being interpolated across. Joining the two sides
 * of a gap would draw a trend through a month nobody may report.
 */
function Sparkline({ patterns }: { patterns: MapPatterns }) {
  const reported = patterns.trend
    .map((point) => point.resistant_percent)
    .filter((value): value is number => value !== null);
  const middle = (Math.min(...reported) + Math.max(...reported)) / 2;
  const span = Math.max(Math.max(...reported) - Math.min(...reported), SPARK_SPAN);
  const low = Math.max(0, Math.min(middle - span / 2, 100 - span));
  const high = low + span;

  const points = patterns.trend.map((point, index) => {
    if (point.resistant_percent === null) return null;
    const across = Math.max(patterns.trend.length - 1, 1);
    const place = (point.resistant_percent - low) / (high - low);
    return [
      SPARK.pad + (index / across) * (SPARK.width - SPARK.pad * 2),
      SPARK.pad + (1 - place) * (SPARK.height - SPARK.pad * 2),
    ] as [number, number];
  });

  const segments: Array<[number, number][]> = [];
  for (const point of points) {
    if (!point) {
      if (segments.at(-1)?.length) segments.push([]);
      continue;
    }
    if (segments.length === 0) segments.push([]);
    segments[segments.length - 1].push(point);
  }

  const last = points.filter(Boolean).at(-1) as [number, number] | undefined;

  return (
    <div>
      <Caption>
        Last 12 months · {Math.round(low)}–{Math.round(high)}%
      </Caption>
      <svg
        className="map-spark mt-1"
        viewBox={`0 0 ${SPARK.width} ${SPARK.height}`}
        width={SPARK.width}
        height={SPARK.height}
        aria-hidden
      >
        <line
          x1={0}
          x2={SPARK.width}
          y1={SPARK.height - SPARK.pad}
          y2={SPARK.height - SPARK.pad}
          className="map-spark-base"
        />
        {segments.map((segment) =>
          segment.length > 1 ? (
            <polyline
              key={`${segment[0][0]}-${segment.length}`}
              points={segment.map(([x, y]) => `${x},${y}`).join(" ")}
              className="map-spark-line"
            />
          ) : segment.length === 1 ? (
            <circle
              key={`dot-${segment[0][0]}`}
              cx={segment[0][0]}
              cy={segment[0][1]}
              r={1.6}
              className="map-spark-dot"
            />
          ) : null,
        )}
        {last ? <circle cx={last[0]} cy={last[1]} r={2.4} className="map-spark-head" /> : null}
      </svg>
    </div>
  );
}

function Caption({ children }: { children: React.ReactNode }) {
  return (
    <span className="block text-[9px] font-medium uppercase tracking-wide text-ink-muted">
      {children}
    </span>
  );
}

function percent(count: number, total: number) {
  return `${Math.round((count / total) * 100)}%`;
}
