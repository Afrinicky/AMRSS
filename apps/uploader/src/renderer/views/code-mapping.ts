/**
 * Code mapping: WHONET, the uploader and the platform, side by side.
 *
 * This is the one place a laboratory's file is compared with what the
 * uploader reads it as and with what the platform holds. Before it, the three
 * were compared nowhere, and the first anybody heard of a disagreement was a
 * batch held back as must-fix or refused at the door.
 *
 * Each category is its own table, the way the platform groups its own data
 * headers, and every row has the same three columns:
 *
 * 1. **WHONET**: the column, code or value as this laboratory's file holds it,
 *    and how many records use it;
 * 2. **AMRSS Uploader**: what this computer reads it as, and why;
 * 3. **AMRSS Online**: what the platform holds under that answer, and whether
 *    it is still in use.
 *
 * The uploader matches what it can on its own, and says so on the row. The
 * rows it cannot match are marked "Needs a decision", sorted to the top, and
 * carry their best suggestion. National accounts can also change the
 * platform's dictionary and headers from here; every uploader picks the
 * change up at its next sync.
 */

import {
  api,
  type CodeKind,
  type MappingCategory,
  type MappingCategoryKey,
  type MappingNotice,
  type MappingOverview,
  type MappingRow,
  type MappingStatus,
  type PlatformMapping,
  type PlatformSyncState,
} from "../api.js";
import type { ViewContext } from "../app.js";
import {
  badge,
  button,
  card,
  checkbox,
  count,
  el,
  empty,
  field,
  modal,
  notice,
  relativeTime,
  segmented,
  select,
  stat,
  statRow,
  tally,
  textInput,
  toast,
} from "../ui.js";

type Tab = MappingCategoryKey | "proposals";
type Filter = "all" | "attention" | "auto" | "mapped" | "absent";
type Reply = Awaited<ReturnType<typeof api.mappingOverview>>;

let tab: Tab = "headers";
let filter: Filter = "all";
let query = "";

const CODE_KINDS: readonly MappingCategoryKey[] = ["organism", "specimen", "antibiotic"];

const STATUS_TEXT: Record<MappingStatus, { label: string; tone: "ok" | "warn" | "bad" | "" }> = {
  matched: { label: "Matched", tone: "ok" },
  auto: { label: "Matched automatically", tone: "ok" },
  mapped: { label: "Mapped by you", tone: "ok" },
  needs_decision: { label: "Needs a decision", tone: "bad" },
  unresolved: { label: "Sent as unknown", tone: "warn" },
  not_in_file: { label: "Not in file", tone: "" },
  kept_local: { label: "Kept at the laboratory", tone: "" },
  excluded: { label: "Not a surveillance record", tone: "" },
  not_mapped: { label: "Not read", tone: "" },
};

const VIA_TEXT: Record<MappingRow["uploader"]["via"], string> = {
  exact: "Same code",
  alias: "Known WHONET code",
  mapping: "Mapping",
  value: "As entered",
  rule: "Rule",
  none: "",
};

const ONLINE_STATE: Record<MappingRow["online"]["state"], { label: string; tone: "ok" | "warn" | "bad" | "" } | null> = {
  active: null,
  retired: { label: "Retired", tone: "warn" },
  missing: { label: "Not on the platform", tone: "bad" },
  sent: { label: "Sent", tone: "ok" },
  local: { label: "Stays at the laboratory", tone: "" },
  fixed: null,
};

/** Rows that need a person, first; then the rest in the order they came. */
const STATUS_ORDER: Record<MappingStatus, number> = {
  needs_decision: 0,
  unresolved: 1,
  auto: 2,
  mapped: 3,
  matched: 4,
  not_mapped: 5,
  not_in_file: 6,
  excluded: 7,
  kept_local: 8,
};

export async function codeMappingPanel(context: ViewContext): Promise<HTMLElement> {
  const root = el("div", { className: "code-mapping" });
  await draw(root, context);
  return root;
}

async function draw(root: HTMLElement, context: ViewContext): Promise<void> {
  const reply = await api.mappingOverview();
  const canReview = context.status.session?.permissions.includes("mapping:review") ?? false;
  const redraw = (): Promise<void> => draw(root, context);

  if (tab === "proposals" && !canReview) tab = "headers";

  const children: Array<Node | null> = [summary(reply, redraw)];

  if (!reply.overview) {
    children.push(
      notice(
        "info",
        "Choose your WHONET file under WHONET data first. Once it is read, every column and code in it is listed here beside what the uploader and the platform make of it.",
      ),
    );
    if (canReview) children.push(tabs(null, canReview, () => void draw(root, context)));
    if (tab === "proposals") children.push(await proposals(() => void draw(root, context)));
    children.push(workbook(redraw));
    root.replaceChildren(...children.filter((child): child is Node => child !== null));
    return;
  }

  const overview = reply.overview;
  children.push(tabs(overview, canReview, () => void draw(root, context)));

  if (tab === "proposals") {
    children.push(await proposals(() => void draw(root, context)));
  } else {
    const category = overview.categories.find((entry) => entry.key === tab) ?? overview.categories[0]!;
    children.push(categoryView(category, overview, reply, redraw));
  }

  children.push(recent(reply.notices), workbook(redraw));
  root.replaceChildren(...children.filter((child): child is Node => child !== null));
}

/* --- The strip at the top --------------------------------------------------- */

function summary(reply: Reply, redraw: () => Promise<void>): HTMLElement {
  const overview = reply.overview;
  const sync = reply.sync;
  const attention = overview?.needsDecision ?? 0;

  const stats = statRow(
    stat(
      "Needs a decision",
      count(attention),
      attention === 0 ? "Nothing is holding records back" : "Records using these are held back",
    ),
    stat("Matched automatically", count(overview?.autoMapped ?? 0), "Confirm or change them below"),
    stat("Platform dictionary", dictionaryText(sync), dictionaryHint(sync)),
    stat("Age groups", sync.ageGroups === "platform" ? "Platform's" : "Shipped", ageHint(sync)),
  );

  const actions = el("div", {
    className: "toolbar cm-actions",
    children: [
      button(
        "Re-scan and auto-map",
        async () => {
          const result = await api.mappingRescan();
          toast(result.message, result.ok ? "ok" : "warn");
          await redraw();
        },
        "primary",
        { title: "Read the file again, follow renamed columns and match every code that can be matched with confidence." },
      ),
      button(
        "Sync with platform",
        async () => {
          const result = await api.mappingSync();
          toast(result.message, result.ok ? "ok" : "warn");
          await redraw();
        },
        "default",
        { title: "Read the platform's dictionary, age groups and headers now, rather than at the next automatic sync." },
      ),
      el("span", {
        className: "small muted",
        text: "While online, changes made on the platform reach this uploader within ten minutes and take effect at once.",
      }),
    ],
  });

  return el("div", {
    className: "cm-summary",
    children: [
      attention > 0
        ? notice(
            "warn",
            `${tally(attention, "item")} in your file ${attention === 1 ? "has" : "have"} no match on the platform. Records using ${attention === 1 ? "it" : "them"} are held back until each is mapped. Rows marked "Needs a decision" are listed first, with the uploader's best suggestion.`,
          )
        : null,
      stats,
      actions,
    ],
  });
}

function dictionaryText(sync: PlatformSyncState): string {
  return sync.dictionary === "platform" ? "In step" : "Shipped copy";
}

function dictionaryHint(sync: PlatformSyncState): string {
  if (sync.dictionary !== "platform") return "Sign in while online to check it against the platform";
  return `Synced ${relativeTime(sync.dictionaryReadAt)}`;
}

function ageHint(sync: PlatformSyncState): string {
  if (sync.ageGroups === "platform") return `Synced ${relativeTime(sync.contractReadAt)}`;
  return "Replaced by the platform's at the next sign-in";
}

/* --- Category tabs -------------------------------------------------------- */

function tabs(overview: MappingOverview | null, canReview: boolean, change: () => void): HTMLElement {
  const wrapper = el("div", { className: "subtabs cm-tabs", attrs: { role: "tablist" } });
  const entries: Array<{ value: Tab; label: string; attention: number; total: number | null }> = [
    ...(overview?.categories ?? []).map((category) => ({
      value: category.key as Tab,
      label: category.label,
      attention: category.needsDecision,
      total: category.key === "headers" ? null : category.rows.length,
    })),
    ...(canReview ? [{ value: "proposals" as Tab, label: "Laboratory proposals", attention: 0, total: null }] : []),
  ];

  for (const entry of entries) {
    const node = el("button", {
      className: entry.value === tab ? "active" : "",
      attrs: { role: "tab", "aria-selected": String(entry.value === tab) },
      onClick: () => {
        tab = entry.value;
        filter = "all";
        query = "";
        change();
      },
      children: [
        el("span", { text: entry.label }),
        entry.attention > 0
          ? el("span", { className: "chip-count bad", text: count(entry.attention), title: "Need a decision" })
          : entry.total !== null
            ? el("span", { className: "chip-count", text: count(entry.total) })
            : null,
      ],
    });
    wrapper.append(node);
  }
  return wrapper;
}

/* --- One category ------------------------------------------------------------ */

function categoryView(
  category: MappingCategory,
  overview: MappingOverview,
  reply: Reply,
  redraw: () => Promise<void>,
): HTMLElement {
  const tableHost = el("div");
  const counts = {
    all: category.rows.length,
    attention: category.rows.filter((row) => needsPerson(row)).length,
    auto: category.rows.filter((row) => row.status === "auto").length,
    mapped: category.rows.filter((row) => row.status === "mapped").length,
    absent: category.rows.filter((row) => row.status === "not_in_file").length,
  };

  const filters = segmented(
    [
      { value: "all", label: `All ${count(counts.all)}` },
      { value: "attention", label: `Needs a decision ${count(counts.attention)}` },
      { value: "auto", label: `Automatic ${count(counts.auto)}` },
      { value: "mapped", label: `Mapped by you ${count(counts.mapped)}` },
      { value: "absent", label: `Not in file ${count(counts.absent)}` },
    ].filter((option) => option.value === "all" || counts[option.value as Filter] > 0 || option.value === filter),
    filter,
    (value) => {
      filter = value as Filter;
      drawRows();
      for (const node of Array.from(filters.querySelectorAll("button"))) {
        node.classList.toggle("active", node.textContent?.startsWith(labelFor(filter)) ?? false);
      }
    },
  );

  const search = textInput(query, {
    placeholder: category.key === "headers" ? "Search headers and columns" : "Search codes and names",
    onInput: (value) => {
      query = value;
      drawRows();
    },
  });
  search.type = "search";

  const tools = el("div", {
    className: "toolbar",
    children: [
      filters,
      el("div", { className: "field", children: [search] }),
      ...platformTools(category, reply, redraw),
    ],
  });

  function drawRows(): void {
    const needle = query.trim().toLowerCase();
    const rows = category.rows
      .filter((row) => matchesFilter(row, filter))
      .filter((row) => !needle || haystack(row).includes(needle));
    tableHost.replaceChildren(
      mappingTable(category, rows, overview, reply, redraw),
      el("p", {
        className: "small muted cm-foot",
        text: `${tally(rows.length, "row")} shown of ${count(category.rows.length)}.`,
      }),
    );
  }
  drawRows();

  return el("section", {
    className: "card cm-card",
    children: [
      el("div", {
        className: "cm-card-head",
        children: [
          el("div", {
            children: [
              el("h3", { text: category.label }),
              el("p", { className: "card-note", text: category.description }),
            ],
          }),
        ],
      }),
      category.key === "ageGroups"
        ? notice(
            "info",
            "Age groups are set on the platform and cannot be changed here. The uploader reads each patient's age or date of birth on this computer and sends only the group they fall in.",
          )
        : null,
      category.key === "ageGroups" ? null : tools,
      tableHost,
    ],
  });
}

/** National accounts: add to the platform's own list from the category. */
function platformTools(category: MappingCategory, reply: Reply, redraw: () => Promise<void>): HTMLElement[] {
  if (!reply.sync.canEdit || !CODE_KINDS.includes(category.key)) return [];
  const kind = category.key as CodeKind;
  return [
    button(
      `Add ${article(KIND_NOUN[kind])} to AMRSS…`,
      () => openDictionaryEntry(kind, "create", { code: "", name: "" }, reply, redraw),
      "default",
      { title: "Add a new entry to the national dictionary, for every laboratory." },
    ),
  ];
}

function labelFor(value: Filter): string {
  return {
    all: "All",
    attention: "Needs a decision",
    auto: "Automatic",
    mapped: "Mapped by you",
    absent: "Not in file",
  }[value];
}

function needsPerson(row: MappingRow): boolean {
  return row.status === "needs_decision" || row.status === "unresolved";
}

function matchesFilter(row: MappingRow, value: Filter): boolean {
  if (value === "attention") return needsPerson(row);
  if (value === "auto") return row.status === "auto";
  if (value === "mapped") return row.status === "mapped";
  if (value === "absent") return row.status === "not_in_file";
  return true;
}

function haystack(row: MappingRow): string {
  return [
    row.whonet.value,
    row.whonet.detail,
    row.uploader.value,
    row.uploader.label,
    row.online.value,
    row.online.label,
    row.group,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

/* --- The table ------------------------------------------------------------- */

function mappingTable(
  category: MappingCategory,
  rows: MappingRow[],
  overview: MappingOverview,
  reply: Reply,
  redraw: () => Promise<void>,
): HTMLElement {
  if (rows.length === 0) {
    return empty(
      category.rows.length === 0
        ? emptyText(category.key)
        : "Nothing matches this filter.",
    );
  }

  const head = el("tr", {
    children: [
      columnHead("WHONET", sourceNote(category.key), "cm-col-whonet"),
      columnHead("AMRSS Uploader", "Read on this computer as", "cm-col-uploader"),
      columnHead("AMRSS Online", "Held on the platform as", "cm-col-online"),
      columnHead("Status", null, ""),
      el("th", { className: "cm-actions-col", attrs: { "aria-label": "Actions" } }),
    ],
  });

  const body = el("tbody");
  const grouped = category.key === "headers";
  const sorted = grouped
    ? rows
    : [...rows].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || (b.whonet.records ?? 0) - (a.whonet.records ?? 0));

  let lastGroup: string | null = null;
  for (const row of sorted) {
    if (grouped && row.group !== lastGroup) {
      lastGroup = row.group;
      body.append(
        el("tr", {
          className: "cm-group-row",
          children: [el("td", { text: row.group ?? "Other", attrs: { colspan: "5" } })],
        }),
      );
    }
    body.append(
      el("tr", {
        className: needsPerson(row) ? "cm-row-attention" : "",
        children: [
          el("td", { className: "cm-col-whonet", children: [whonetCell(row, overview, redraw)] }),
          el("td", { className: "cm-col-uploader", children: [uploaderCell(row, reply, redraw)] }),
          el("td", { className: "cm-col-online", children: [onlineCell(row)] }),
          el("td", { children: [statusCell(row)] }),
          el("td", { className: "cm-actions-col", children: [actions(row, overview, reply, redraw)] }),
        ],
      }),
    );
  }

  return el("div", {
    className: "table-wrap cm-table-wrap",
    children: [el("table", { className: "cm-table", children: [el("thead", { children: [head] }), body] })],
  });
}

function columnHead(title: string, note: string | null, className: string): HTMLElement {
  return el("th", {
    className,
    children: [
      el("span", { className: "cm-head-title", text: title }),
      note ? el("span", { className: "cm-head-note", text: note }) : null,
    ],
  });
}

function sourceNote(key: MappingCategoryKey): string {
  if (key === "headers") return "Column in your file";
  if (key === "ageGroups") return "Read from";
  if (key === "sex" || key === "careSetting") return "Value in your file";
  return "Code in your file";
}

function emptyText(key: MappingCategoryKey): string {
  if (key === "careSetting") {
    return "Your file has no ward or patient-type column mapped, so care setting is sent as unknown. Map one under Data headers if your laboratory records it.";
  }
  if (key === "sex") return "Your file has no sex values to map.";
  return "Your file holds nothing in this category yet.";
}

function stack(main: Node | string | null, sub: string | null, extra?: Node | null): HTMLElement {
  return el("div", {
    className: "cell-stack",
    children: [
      typeof main === "string" ? el("span", { className: "cell-title", text: main }) : main,
      sub ? el("span", { className: "cell-sub", text: sub }) : null,
      extra ?? null,
    ],
  });
}

function code(value: string | null): HTMLElement {
  return el("code", { className: "cm-code", text: value ?? "—" });
}

function recordsText(row: MappingRow): string | null {
  if (row.whonet.records === null) return null;
  return row.whonet.records === 0 ? "No records at present" : tally(row.whonet.records, "record");
}

/* --- Column 1: WHONET ----------------------------------------------------------- */

function whonetCell(row: MappingRow, overview: MappingOverview, redraw: () => Promise<void>): HTMLElement {
  if (row.key.startsWith("header:")) {
    const headerKey = row.key.slice("header:".length);
    const current = row.whonet.value;
    const options = [
      { value: "", label: "— not read from the file —" },
      ...(current && !row.whonet.inFile ? [{ value: current, label: `${current} (missing from file)` }] : []),
      ...overview.columns.map((column) => ({ value: column, label: column })),
    ];
    const chooser = select(options, current ?? "", (value) => {
      void api.mappingSetHeader({ key: headerKey, column: value || null }).then(async (result) => {
        toast(result.message, result.ok ? "ok" : "warn");
        await redraw();
      });
    });
    chooser.className = "cm-select";
    chooser.setAttribute("aria-label", `Column for ${row.uploader.label ?? headerKey}`);
    return stack(chooser, row.whonet.detail);
  }

  if (row.category === "ageGroups") return stack(row.whonet.value ?? "—", recordsText(row));

  const parts = [recordsText(row), row.whonet.detail].filter(Boolean).join(" · ");
  return stack(code(row.whonet.value), parts || null);
}

/* --- Column 2: the uploader ------------------------------------------------------- */

function uploaderCell(row: MappingRow, reply: Reply, redraw: () => Promise<void>): HTMLElement {
  if ((row.category === "sex" || row.category === "careSetting") && row.editable) {
    const field = row.category;
    const options = reply.values[field];
    const chooser = select(
      options.map((option) => ({ value: option.value, label: option.label })),
      row.uploader.value,
      (value) => {
        void api.mappingSetValue({ field, from: row.whonet.value ?? "", to: value }).then(async (result) => {
          toast(result.message, result.ok ? "ok" : "warn");
          await redraw();
        });
      },
    );
    chooser.className = "cm-select";
    chooser.setAttribute("aria-label", `Read ${row.whonet.value ?? ""} as`);
    return stack(chooser, viaText(row));
  }

  if (row.category === "headers") {
    if (!row.uploader.value) return stack(row.uploader.label ?? "Not used", null);
    return stack(row.uploader.label ?? row.uploader.value, null, code(row.uploader.value));
  }

  if (row.category === "ageGroups") return stack(row.uploader.label ?? "—", null, code(row.uploader.value));

  if (!row.uploader.value) {
    return stack(
      el("span", { className: "cell-title cm-missing", text: row.uploader.label ?? "No match" }),
      row.status === "needs_decision" ? "Held back until mapped" : null,
    );
  }
  return stack(
    row.uploader.label ?? row.uploader.value,
    viaText(row),
    row.uploader.value !== row.whonet.value ? code(row.uploader.value) : null,
  );
}

function viaText(row: MappingRow): string | null {
  if (row.uploader.via === "mapping") return row.status === "auto" ? "Matched by the uploader" : "Your mapping";
  return VIA_TEXT[row.uploader.via] || null;
}

/* --- Column 3: the platform ------------------------------------------------------- */

function onlineCell(row: MappingRow): HTMLElement {
  const state = ONLINE_STATE[row.online.state];
  const title = row.online.label ?? (row.online.value ? null : "—");
  return stack(
    el("span", {
      className: "cm-online-line",
      children: [
        title ? el("span", { className: "cell-title", text: title }) : null,
        row.online.value && row.category !== "headers" && row.category !== "ageGroups"
          ? code(row.online.value)
          : null,
        state ? badge(state.tone, state.label) : null,
      ],
    }),
    row.online.detail,
  );
}

/* --- Status ---------------------------------------------------------------------- */

function statusCell(row: MappingRow): HTMLElement {
  const text = STATUS_TEXT[row.status];
  return badge(text.tone, text.label);
}

/* --- Actions --------------------------------------------------------------------- */

function actions(row: MappingRow, overview: MappingOverview, reply: Reply, redraw: () => Promise<void>): HTMLElement {
  const buttons: HTMLElement[] = [];
  const run = (call: () => Promise<{ ok: boolean; message: string }>) => async (): Promise<void> => {
    const result = await call();
    toast(result.message, result.ok ? "ok" : "warn");
    await redraw();
  };
  const canEdit = reply.sync.canEdit;

  if (CODE_KINDS.includes(row.category) && row.editable) {
    const kind = row.category as CodeKind;
    const from = row.whonet.value ?? "";
    if (row.suggestion && row.status === "needs_decision") {
      buttons.push(
        button(
          `Use ${row.suggestion.name}`,
          run(() => api.mappingSetCode({ kind, from, to: row.suggestion!.code })),
          "primary",
          { small: true, title: `${confidenceText(row.suggestion.confidence)}: ${row.suggestion.reason}` },
        ),
      );
    }
    if (row.status === "auto") {
      buttons.push(button("Confirm", run(() => api.mappingConfirm({ key: row.key })), "ghost", { small: true }));
    }
    buttons.push(
      button(
        row.status === "needs_decision" ? "Map…" : row.uploader.via === "mapping" ? "Change…" : "Remap…",
        () => openCodeMap(kind, row, overview, redraw),
        "ghost",
        { small: true },
      ),
    );
    if (row.uploader.via === "mapping") {
      buttons.push(
        button(row.status === "auto" ? "Undo" : "Remove", run(() => api.mappingClearCode({ kind, from })), "ghost", {
          small: true,
        }),
      );
    }
    if (canEdit && row.status === "needs_decision" && row.uploader.via !== "mapping") {
      buttons.push(
        button("Add to AMRSS…", () => openDictionaryEntry(kind, "create", { code: from, name: "" }, reply, redraw), "ghost", {
          small: true,
          title: "Add this code to the national dictionary, for every laboratory.",
        }),
      );
    }
    if (canEdit && row.online.value && (row.online.state === "active" || row.online.state === "retired")) {
      buttons.push(
        button(
          "Edit online…",
          () =>
            openDictionaryEntry(
              kind,
              "update",
              { code: row.online.value!, name: row.online.label ?? "", retired: row.online.state === "retired" },
              reply,
              redraw,
            ),
          "ghost",
          { small: true },
        ),
      );
    }
  } else if (row.key.startsWith("header:")) {
    const headerKey = row.key.slice("header:".length);
    if (row.suggestion && (row.status === "needs_decision" || row.status === "not_mapped")) {
      buttons.push(
        button(
          `Use ${row.suggestion.code}`,
          run(() => api.mappingSetHeader({ key: headerKey, column: row.suggestion!.code })),
          row.status === "needs_decision" ? "primary" : "ghost",
          { small: true, title: `${confidenceText(row.suggestion.confidence)}: ${row.suggestion.reason}` },
        ),
      );
    }
    if (row.status === "auto") {
      buttons.push(button("Confirm", run(() => api.mappingConfirm({ key: row.key })), "ghost", { small: true }));
    }
    if (canEdit) {
      buttons.push(button("Edit online…", () => openHeader("update", row, reply, redraw), "ghost", { small: true }));
    }
  } else if (row.key.startsWith("column:")) {
    if (canEdit && row.editable) {
      buttons.push(
        button("Add as a header…", () => openHeader("create", row, reply, redraw), "ghost", {
          small: true,
          title: "Create a platform header for this column, so any laboratory can map to it.",
        }),
      );
    }
  } else if ((row.category === "sex" || row.category === "careSetting") && row.editable) {
    const field = row.category;
    const from = row.whonet.value ?? "";
    if (row.suggestion && needsPerson(row)) {
      buttons.push(
        button(
          `Use ${labelOf(reply, field, row.suggestion.code)}`,
          run(() => api.mappingSetValue({ field, from, to: row.suggestion!.code })),
          "primary",
          { small: true, title: row.suggestion.reason },
        ),
      );
    }
    if (row.status === "auto") {
      buttons.push(button("Confirm", run(() => api.mappingConfirm({ key: row.key })), "ghost", { small: true }));
    }
    if (row.uploader.via === "mapping") {
      buttons.push(button("Reset", run(() => api.mappingSetValue({ field, from, to: null })), "ghost", { small: true }));
    }
  }

  return el("div", { className: "row-actions", children: buttons });
}

function labelOf(reply: Reply, field: "sex" | "careSetting", value: string): string {
  return reply.values[field].find((option) => option.value === value)?.label ?? value;
}

function confidenceText(confidence: "high" | "medium" | "low"): string {
  return { high: "High confidence", medium: "Likely", low: "Possible" }[confidence];
}

/* --- Map one code -------------------------------------------------------------------- */

const KIND_NOUN: Record<CodeKind, string> = {
  organism: "organism",
  specimen: "specimen type",
  antibiotic: "antimicrobial",
};

function openCodeMap(kind: CodeKind, row: MappingRow, overview: MappingOverview, redraw: () => Promise<void>): void {
  const choices = overview.choices[kind];
  const listId = `cm-choices-${kind}`;
  const list = el("datalist", { attrs: { id: listId } });
  for (const choice of choices) {
    const option = el("option");
    option.value = `${choice.code} — ${choice.name}`;
    list.append(option);
  }

  const initial = row.uploader.via === "mapping" && row.uploader.value ? row.uploader.value : "";
  const input = textInput(initial ? display(choices, initial) : "", {
    placeholder: `Type a ${KIND_NOUN[kind]} name or code`,
  });
  input.setAttribute("list", listId);
  input.setAttribute("autocomplete", "off");
  const problems = el("div");

  const suggestion = row.suggestion
    ? el("div", {
        className: "cm-suggestion",
        children: [
          el("div", {
            className: "cell-stack",
            children: [
              el("span", { className: "cell-title", text: `Suggested: ${row.suggestion.name}` }),
              el("span", {
                className: "cell-sub",
                text: `${confidenceText(row.suggestion.confidence)} · ${row.suggestion.reason}`,
              }),
            ],
          }),
          button(
            "Use this",
            () => {
              input.value = display(choices, row.suggestion!.code);
            },
            "ghost",
            { small: true },
          ),
        ],
      })
    : null;

  const close = modal(
    `Map “${row.whonet.value ?? ""}”`,
    el("div", {
      children: [
        el("p", {
          text: `${recordsText(row) ?? "This code"} in your file. Choose the AMRSS ${KIND_NOUN[kind]} it means; the mapping applies to every record that uses it, now and in everything entered later.`,
        }),
        suggestion,
        field(`AMRSS ${KIND_NOUN[kind]}`, input),
        list,
        problems,
      ],
    }),
    [
      button("Cancel", () => close(), "ghost"),
      button(
        "Save mapping",
        async () => {
          const target = resolveChoice(choices, input.value);
          if (!target) {
            problems.replaceChildren(
              notice("bad", `Choose ${article(`AMRSS ${KIND_NOUN[kind]}`)} from the list. A code the platform does not hold would count nothing.`),
            );
            return;
          }
          const result = await api.mappingSetCode({ kind, from: row.whonet.value ?? "", to: target });
          if (!result.ok) {
            problems.replaceChildren(notice("bad", result.message));
            return;
          }
          close();
          toast(result.message, "ok");
          await redraw();
        },
        "primary",
      ),
    ],
  );
  input.focus();
}

function article(noun: string): string {
  return `${/^[aeiou]/i.test(noun) ? "an" : "a"} ${noun}`;
}

function display(choices: Array<{ code: string; name: string }>, value: string): string {
  const found = choices.find((choice) => choice.code.toLowerCase() === value.toLowerCase());
  return found ? `${found.code} — ${found.name}` : value;
}

/** What a typed or picked value names: "eco — Escherichia coli", "eco" or "Escherichia coli". */
function resolveChoice(choices: Array<{ code: string; name: string }>, typed: string): string | null {
  const text = typed.trim();
  if (!text) return null;
  const codePart = text.split(" — ")[0]!.trim().toLowerCase();
  const byCode = choices.find((choice) => choice.code.toLowerCase() === codePart);
  if (byCode) return byCode.code;
  const byName = choices.filter((choice) => choice.name.toLowerCase() === text.toLowerCase());
  return byName.length === 1 ? byName[0]!.code : null;
}

/* --- The platform's dictionary (national authority) ------------------------------------ */

function openDictionaryEntry(
  kind: CodeKind,
  mode: "create" | "update",
  initial: { code: string; name: string; retired?: boolean },
  reply: Reply,
  redraw: () => Promise<void>,
): void {
  const choices = reply.dictionaryChoices ?? {};
  const codeInput = textInput(kind === "antibiotic" ? initial.code.toUpperCase() : initial.code.toLowerCase(), {
    placeholder: kind === "antibiotic" ? "e.g. AXS" : "e.g. kpn",
  });
  if (mode === "update") codeInput.disabled = true;
  const name = textInput(initial.name, { placeholder: "Name as the platform shows it" });
  const problems = el("div");
  const values: Record<string, unknown> = {};

  const extra: HTMLElement[] = [];
  if (kind === "organism") {
    extra.push(
      field(
        "Kingdom",
        select(options(choices.kingdoms ?? ["bacteria", "fungi"]), "bacteria", (value) => (values.kingdom = value)),
      ),
      field(
        "Gram stain",
        select([{ value: "", label: "—" }, ...options(choices.gram_stains ?? [])], "", (value) => (values.gram_stain = value || null)),
      ),
    );
  } else if (kind === "antibiotic") {
    extra.push(
      field(
        "Antimicrobial class",
        select(options(choices.antimicrobial_classes ?? ["other"]), "other", (value) => (values.antimicrobial_class = value)),
      ),
      field(
        "WHO AWaRe",
        select([{ value: "", label: "—" }, ...options(choices.aware_categories ?? [])], "", (value) => (values.who_aware_category = value || null)),
      ),
    );
  } else {
    extra.push(checkbox("Sterile site", false, (checked) => (values.sterile_site = checked)));
  }

  const send = async (action: "create" | "update" | "retire", body: Record<string, unknown>): Promise<void> => {
    const result = await api.dictionaryWrite({
      action,
      kind,
      code: mode === "create" ? null : initial.code,
      values: body,
    });
    if (!result.ok) {
      problems.replaceChildren(notice("bad", result.message));
      return;
    }
    close();
    toast(result.message, "ok");
    await redraw();
  };

  const footer: HTMLElement[] = [button("Cancel", () => close(), "ghost")];
  if (mode === "update" && !initial.retired) {
    footer.unshift(
      button("Retire", () => send("retire", {}), "danger", {
        title: "Retired entries leave every list; records already counted keep them.",
      }),
    );
  }
  if (mode === "update" && initial.retired) {
    footer.push(button("Restore", () => send("update", { is_active: true }), "default"));
  }
  footer.push(
    button(
      mode === "create" ? "Add to AMRSS" : "Save",
      () =>
        send(
          mode === "create" ? "create" : "update",
          mode === "create"
            ? { code: codeInput.value.trim(), name: name.value.trim(), ...values }
            : { name: name.value.trim() },
        ),
      "primary",
    ),
  );

  const close = modal(
    mode === "create" ? `Add ${article(KIND_NOUN[kind])} to the AMRSS dictionary` : `Edit ${initial.code} on the platform`,
    el("div", {
      children: [
        notice(
          "warn",
          "This changes the national dictionary. Every laboratory's uploader picks it up at its next sync, and every aggregate counts by it.",
        ),
        field("Code", codeInput, mode === "create" ? "Permanent once added. WHONET's case: lower case for organisms and specimens, upper case for antimicrobials." : "Codes cannot be changed."),
        field("Name", name),
        ...(mode === "create" ? extra : []),
        problems,
      ],
    }),
    footer,
  );
}

function options(values: string[]): Array<{ value: string; label: string }> {
  return values.map((value) => ({ value, label: value.replaceAll("_", " ") }));
}

/* --- The platform's headers (national authority) ---------------------------------------- */

function openHeader(mode: "create" | "update", row: MappingRow, reply: Reply, redraw: () => Promise<void>): void {
  const key = mode === "update" ? row.key.slice("header:".length) : null;
  const label = textInput(mode === "update" ? (row.uploader.label ?? "") : (row.whonet.value ?? ""), {
    placeholder: "Header name",
  });
  const values: Record<string, unknown> = {
    group: "context",
    data_type: "text",
    transmission: "local",
    is_required: false,
  };
  const problems = el("div");

  const send = async (action: "create" | "update" | "retire", body: Record<string, unknown>): Promise<void> => {
    const result = await api.headersWrite({ action, key, values: body });
    if (!result.ok) {
      problems.replaceChildren(notice("bad", result.message));
      return;
    }
    close();
    toast(result.message, "ok");
    await redraw();
  };

  const createFields =
    mode === "create"
      ? [
          field("Group", select(reply.headerGroups, "context", (value) => (values.group = value))),
          field(
            "Kind of value",
            select(
              [
                { value: "text", label: "Text" },
                { value: "code", label: "Code" },
                { value: "date", label: "Date" },
                { value: "integer", label: "Whole number" },
                { value: "decimal", label: "Number" },
              ],
              "text",
              (value) => (values.data_type = value),
            ),
          ),
          field(
            "Where it goes",
            select(
              [
                { value: "local", label: "Stays at the laboratory" },
                { value: "surveillance", label: "Sent to the platform" },
              ],
              "local",
              (value) => (values.transmission = value),
            ),
            "Only send what surveillance needs. Nothing that identifies a patient is ever sent.",
          ),
        ]
      : [];

  const footer: HTMLElement[] = [button("Cancel", () => close(), "ghost")];
  if (mode === "update") {
    footer.unshift(button("Retire", () => send("retire", {}), "danger"));
  }
  footer.push(
    button(
      mode === "create" ? "Add header" : "Save",
      () =>
        send(
          mode === "create" ? "create" : "update",
          mode === "create"
            ? { label: label.value.trim(), aliases: row.whonet.value ? [row.whonet.value] : [], ...values }
            : { label: label.value.trim() },
        ),
      "primary",
    ),
  );

  const close = modal(
    mode === "create" ? `Add “${row.whonet.value ?? ""}” as a platform header` : `Edit ${row.uploader.label ?? key ?? ""} on the platform`,
    el("div", {
      children: [
        notice(
          "warn",
          "This changes the platform's data headers for every laboratory. Each uploader reads the change at its next sync.",
        ),
        field("Name", label),
        ...createFields,
        problems,
      ],
    }),
    footer,
  );
}

/* --- Laboratory proposals (reviewers) ---------------------------------------------------- */

async function proposals(redraw: () => void): Promise<HTMLElement> {
  const result = await api.platformMappings({ status: "proposed" });
  const host = el("section", {
    className: "card cm-card",
    children: [
      el("h3", { text: "Laboratory proposals" }),
      el("p", {
        className: "card-note",
        text: "Codes laboratories have sent that the national dictionary does not hold, with the match each proposed. Until one is approved, records carrying that code count for nothing in the aggregates.",
      }),
    ],
  });

  if (!result.ok) {
    host.append(notice("bad", result.message));
    return host;
  }
  const rows = result.data ?? [];
  if (rows.length === 0) {
    host.append(empty("No proposals are waiting for review."));
    return host;
  }

  const body = el("tbody");
  for (const mapping of rows) {
    body.append(
      el("tr", {
        children: [
          el("td", {
            children: [stack(code(mapping.sourceCode), `${mapping.facilityCode} · ${tally(mapping.observedCount, "record")}`)],
          }),
          el("td", { children: [stack(mapping.proposedName ?? "No match proposed", mapping.entityType.replaceAll("_", " "))] }),
          el("td", { children: [badge("warn", "Awaiting review")] }),
          el("td", {
            className: "cm-actions-col",
            children: [
              el("div", {
                className: "row-actions",
                children: [
                  button("Approve…", () => review(mapping, true, redraw), "ghost", { small: true }),
                  button("Reject…", () => review(mapping, false, redraw), "ghost", { small: true }),
                ],
              }),
            ],
          }),
        ],
      }),
    );
  }
  host.append(
    el("div", {
      className: "table-wrap cm-table-wrap",
      children: [
        el("table", {
          className: "cm-table",
          children: [
            el("thead", {
              children: [
                el("tr", {
                  children: [
                    columnHead("WHONET", "Their code", "cm-col-whonet"),
                    columnHead("Proposed match", "Kind", "cm-col-uploader"),
                    columnHead("Status", null, ""),
                    el("th", { className: "cm-actions-col" }),
                  ],
                }),
              ],
            }),
            body,
          ],
        }),
      ],
    }),
  );
  return host;
}

function review(mapping: PlatformMapping, approve: boolean, redraw: () => void): void {
  const note = textInput("", { placeholder: "optional note" });
  const problems = el("div");
  const close = modal(
    approve ? "Approve this mapping" : "Reject this mapping",
    el("div", {
      children: [
        el("p", {
          text: `${mapping.facilityCode} sends “${mapping.sourceCode}”${mapping.proposedName ? `, proposed as ${mapping.proposedName}.` : ", unmatched."}`,
        }),
        approve
          ? notice(
              "warn",
              `Approving brings ${tally(mapping.observedCount, "record")} into the aggregates under that match. A wrong match does not fail; it quietly counts one organism as another.`,
            )
          : null,
        field("Note", note),
        problems,
      ],
    }),
    [
      button("Cancel", () => close(), "ghost"),
      button(
        approve ? "Approve" : "Reject",
        async () => {
          const result = await api.platformReviewMapping({ mappingId: mapping.id, approve, note: note.value.trim() });
          if (!result.ok) {
            problems.replaceChildren(notice("bad", result.message));
            return;
          }
          close();
          toast(result.message, "ok");
          redraw();
        },
        "primary",
      ),
    ],
  );
}

/* --- What the uploader did on its own ------------------------------------------------------ */

function recent(notices: MappingNotice[]): HTMLElement | null {
  if (notices.length === 0) return null;
  return card(
    "Recent automatic changes",
    "What the uploader matched or followed on its own. Each one is on its row above, marked “Matched automatically”, where it can be confirmed, changed or undone.",
    el("ul", {
      className: "cm-notices",
      children: notices.map((item) =>
        el("li", {
          children: [
            el("span", { className: "cm-notice-time", text: relativeTime(item.at) }),
            el("span", { text: item.message }),
          ],
        }),
      ),
    }),
  );
}

/* --- The whole book, out and back ----------------------------------------------------------- */

function workbook(redraw: () => Promise<void>): HTMLElement {
  return card(
    "Work on it in Excel",
    "Export writes every code AMRSS holds (organisms, specimen types and antimicrobials, one sheet each), with the codes your file uses that have no match waiting beside a blank column. Fill it in with your microbiologist and import it back.",
    el("div", {
      className: "toolbar",
      children: [
        button("Export the code book", async () => {
          const result = await api.exportMappings();
          toast(result.message, result.ok ? "ok" : "warn");
        }),
        button("Import a completed workbook…", async () => {
          const result = await api.importMappings();
          if (result.problems && result.problems.length > 0) {
            const close = modal(
              "Rows that were not applied",
              el("div", {
                children: [
                  el("p", { text: result.message }),
                  el("ul", {
                    className: "problem-list",
                    children: result.problems.map((problem) => el("li", { text: problem })),
                  }),
                ],
              }),
              [button("Close", () => close(), "primary")],
            );
          } else {
            toast(result.message, result.ok ? "ok" : "warn");
          }
          await redraw();
        }),
      ],
    }),
    el("p", {
      className: "small muted",
      text: "Importing replaces the mappings for the categories the workbook covers, so deleting a row in Excel removes that mapping. A row naming a code AMRSS does not hold is reported back rather than stored.",
    }),
  );
}
