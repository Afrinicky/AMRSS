/**
 * Mapping this laboratory's columns onto the platform's headers.
 *
 * WHONET is configured, not installed: the same concept is SPEC_DATE at one
 * bench, DATE_SPEC at the next and Date of specimen at a third, and a
 * laboratory that added two columns of its own in 2019 still has them. The
 * uploader guesses, and its guess is right most of the time and silently
 * wrong the rest — which is the failure that misfiles a year of data while
 * reporting success.
 *
 * So the guess is a proposal and this screen is where it is confirmed. Every
 * header the programme marks compulsory must carry a column before the file
 * can be used; the rest may be left unmapped deliberately, which is a
 * different thing from being overlooked.
 */

import { api, type DataHeader, type DetectionResult, type MappingProblem } from "../api.js";
import { badge, el, notice, select } from "../ui.js";

export type ColumnMapping = Record<string, string | null>;

const NOT_PRESENT = "";

export interface MappingScreen {
  node: HTMLElement;
  /** The mapping as it stands, for the confirm call. */
  mapping: () => ColumnMapping;
}

/**
 * Draw the table and keep it honest as it is edited.
 *
 * The rules are not here. Every change asks the main process what is wrong
 * with the mapping as it stands, which is the same call that decides when the
 * file is confirmed — one implementation, so a screen that said "ready"
 * cannot be refused a moment later, and a rule a programme changes does not
 * have to be changed twice.
 *
 * `onValidity` fires with the answer so the caller can enable its own confirm
 * button: the screen draws, the caller acts.
 */
export function mappingScreen(
  detection: DetectionResult,
  options: {
    source: "platform" | "shipped";
    onValidity: (problems: MappingProblem[]) => void;
  },
): MappingScreen {
  const mapping: ColumnMapping = { ...detection.mapping };
  const headers = detection.headers.filter((header) => header.isActive);
  const columns = detection.availableColumns;
  const problemHost = el("div");

  const choices = [
    { value: NOT_PRESENT, label: "— not in this file —" },
    ...columns.map((column) => ({ value: column, label: column })),
  ];

  const sections = groupsOf(headers).map(([groupLabel, rows]) =>
    el("div", {
      className: "map-group",
      children: [
        el("h4", { text: groupLabel }),
        el("div", {
          className: "map-rows",
          children: rows.map((header) => row(header)),
        }),
      ],
    }),
  );

  const node = el("div", {
    className: "mapping",
    children: [
      options.source === "shipped"
        ? notice(
            "info",
            "These are the headers this installation shipped with. Sign in while connected and the programme's own list replaces them.",
          )
        : null,
      ...sections,
      problemHost,
    ].filter((child): child is HTMLElement => child !== null),
  });

  void check();

  return { node, mapping: () => ({ ...mapping }) };

  function row(header: DataHeader): HTMLElement {
    const chosen = mapping[header.key] ?? NOT_PRESENT;
    const control = select(choices, chosen, (value) => {
      mapping[header.key] = value === NOT_PRESENT ? null : value;
      void check();
    });
    if (!columns.includes(chosen) && chosen !== NOT_PRESENT) {
      // A column the stored profile names and this file does not have. Kept
      // visible rather than silently reset, because "ACCESSION is gone" is
      // the fact the person needs.
      const missing = el("option", { text: `${chosen} — not in this file` });
      missing.value = chosen;
      missing.selected = true;
      control.append(missing);
    }

    return el("div", {
      className: "map-row",
      children: [
        el("div", {
          className: "map-label",
          children: [
            el("span", { text: header.label }),
            header.isRequired ? badge("warn", "Compulsory") : null,
            header.transmission === "surveillance" ? badge("", "Transmitted") : null,
            header.description
              ? el("div", { className: "help", text: header.description })
              : null,
          ].filter((child): child is HTMLElement => child !== null),
        }),
        control,
      ],
    });
  }

  async function check(): Promise<void> {
    const problems = await api.checkMapping({ mapping, availableColumns: columns });
    problemHost.replaceChildren(
      ...(problems.length === 0
        ? [notice("ok", "Every compulsory header is mapped.")]
        : problems.map((problem) =>
            notice(
              problem.reason === "duplicate" ? "warn" : "bad",
              `${problem.label}: ${problem.detail}`,
            ),
          )),
    );
    options.onValidity(problems);
  }
}

function groupsOf(headers: DataHeader[]): Array<[string, DataHeader[]]> {
  const groups = new Map<string, DataHeader[]>();
  for (const header of headers) {
    groups.set(header.groupLabel, [...(groups.get(header.groupLabel) ?? []), header]);
  }
  return [...groups.entries()];
}
