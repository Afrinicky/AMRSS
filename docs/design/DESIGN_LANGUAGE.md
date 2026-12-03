# AMRSS Design Language

Applies to every AMRSS interface — web dashboard, offline uploader, and generated
reports. SDD §11.1 makes this a fixed design rule, not a per-screen decision.

## 1. Posture

Professional, standard, simple. This is a clinical-adjacent surveillance tool. It
should read as **credible and calm**, never flashy. Generous whitespace, clean
sans-serif type, rounded-corner cards, soft shadows, restrained layout rhythm.

A clinician opening the home page should be able to answer *"what are we seeing
now?"* without reading a dense analytics wall.

## 2. The two palettes — the central rule

**The brand palette governs chrome. It never governs clinical data.**

Chrome means navigation, cards, buttons, backgrounds, headers, links, focus rings.
Clinical data means anything encoding a susceptibility result, resistance rate,
severity, or trend direction.

Mixing them is the single easiest way to make this system misleading. A brand-green
button next to a brand-green cell that is *not* asserting "susceptible" teaches the
eye the wrong thing.

### 2.1 Brand palette (chrome)

| Token | Light | Dark | Use |
|---|---|---|---|
| `--brand-50` | `#EAF6EF` | `#0E1A13` | Tinted surfaces |
| `--brand-100` | `#CFEADB` | `#14261B` | Hover fills, subtle bands |
| `--brand-300` | `#7CC9A0` | `#2E6B49` | Borders on brand surfaces |
| `--brand-600` | `#1F7A4C` | `#39A16C` | Primary action, active nav |
| `--brand-700` | `#186340` | `#3F9E68` | Primary hover/pressed; brand-coloured text |
| `--brand-900` | `#0D3A26` | `#D6F0E1` | Headings on brand surfaces |
| `--surface` | `#FFFFFF` | `#0F1512` | Card and page ground |
| `--surface-muted` | `#F6F8F7` | `#161D19` | App background |
| `--border` | `#E2E8E5` | `#26312C` | Hairlines |
| `--text` | `#12211A` | `#E8EFEA` | Body text |
| `--text-muted` | `#5C6B64` | `#9AAAA2` | Secondary text, n and period labels |

Dark `--brand-700` was `#2E8A5B`, which measured 4.22:1 against the dark page and
so failed AA wherever it carried text. `#3F9E68` is 5.3:1.

#### The chrome scale

The dark green behind the masthead, the sign-in panel and the page hero is its own
four-token scale, **not** a gradient mixed from `--brand-600/700/800`. It has to be.
Those three lighten in dark mode, because their job there is to stay legible as an
accent on a dark page — so a gradient built from them got *lighter* as the rest of
the interface got darker, and the text on it fell to 2.35:1, 2.41:1 and 3.20:1.
Chrome has the opposite obligation: it darkens as the page darkens.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--chrome-from` | `#124A30` | `#0D2C1D` | Gradient origin |
| `--chrome-to` | `#0D3A26` | `#071A11` | Gradient far end |
| `--chrome-lift` | `#1F7A4C` | `#123A25` | The lighter corner the gradient opens into |
| `--chrome-ink` | `#EAF6EF` | `#E4F2EA` | Text on chrome |
| `--chrome-ink-muted` | `#A9CFBA` | `#8FB6A0` | Secondary text on chrome |

`--on-brand` and `--on-brand-muted` are the names the markup uses and are kept in
step with the two ink tokens above. Measured by sampling rendered pixels rather than
computed styles, because a CSS gradient has no single `background-color` to read:
light 5.36 / 4.96 / 7.23:1, dark 7.17 / 7.40 / 11.48 / 14.08:1.

### 2.2 Clinical data palette (semantic)

Chosen for clinical convention and clarity, not brand harmony. That susceptible
happens to land near the brand green is a coincidence to be tolerated, not a
principle to be extended.

| Token | Light | Dark | Meaning |
|---|---|---|---|
| `--sir-s` | `#1B8A5A` | `#3FB07F` | Susceptible |
| `--sir-i` | `#C77800` | `#E0A030` | Intermediate / susceptible-dose-dependent |
| `--sir-r` | `#C2352B` | `#E06A5E` | Resistant |
| `--sir-nt` | `#8A9793` | `#6E7C77` | Not tested / not reported |
| `--insufficient` | `#EDEFEE` fill, `#6B7873` hatch | `#1C2420` fill, `#7C8A84` hatch | Below threshold or suppressed |

Red/green colour blindness affects roughly one man in twelve, which in a clinical
audience is a certainty and not an edge case. **Colour is never the sole encoding.**
Every S/I/R cell also carries its letter, and the "insufficient data" state carries a
distinct diagonal-hatch texture as well as its own fill.

**Status chips do not use these tokens raw.** A chip whose background is a 13–15%
tint of its own hue leaves the undiluted hue sitting on a near-white field: the
uploader's amber "Advisory" badge measured 2.92:1 that way. Chip text is therefore
a derivative — `--badge-ink-ok/warn/bad`, each the semantic hue mixed toward
`--ink` by the amount its own luminance needs (80% / 66% / 92% in light; unmixed in
dark, where the tint is dark and the tokens already clear AA). The `--sir-*` tokens
themselves are never adjusted for a chip, because the figures read them directly.

### 2.3 Categorical palette (multi-series charts)

For charts plotting several organisms or facilities together, where the series
carry no S/I/R meaning. Deliberately distinct from both palettes above so a
multi-series line is never mistaken for a severity encoding.

`#2E5EAA` `#B5651D` `#6A4C93` `#0F8B8D` `#A03E70` `#7A6C0A` `#3E7C4F` `#8C4A2F`

### 2.4 Severity scale (heat maps, resistance-rate choropleths)

Sequential single-hue ramp toward red, with `--insufficient` reserved for
below-threshold geography. A district with no data must never render as a low-
resistance colour.

`#F7EDEA` `#EFCEC7` `#E3A79C` `#D47D70` `#C2564A` `#A33529` `#7D1F16`

## 3. Non-negotiable display rules

These are correctness requirements, not styling preferences. Component APIs are
designed so that violating them is difficult.

1. **No bare percentage, ever.** Every susceptibility figure renders with its `n`
   and its data period adjacent. The `<Statistic>` component requires both props.
2. **Data-freshness banner on every analytical view** — last updated, coverage
   period, contributing facilities, latest submission, completeness.
3. **Suppressed and below-threshold cells** render in the dedicated
   "insufficient data" state — never as `0%`, never as blank, never omitted from the
   table.
4. **"How was this calculated?"** is available on every antibiogram and statistic.
5. **Persistent, non-dismissible framing** on any page showing susceptibility data:
   *"Susceptibility data reflect regional surveillance patterns and support clinical
   decision-making; they do not replace individualized clinical judgment."*
6. **Signals are labelled as signals.** Emerging-resistance findings read "Signal —
   requires expert review". The word "outbreak" does not appear as a system claim.
7. **Quality gaps are visible, and cost no data.** A laboratory whose QC or EQA has
   lapsed is named on the compliance dashboard so it can be chased. Its data stays in
   every figure: nothing is withdrawn from an aggregate because paperwork expired, and
   no view implies otherwise (SDD 6.6).

## 4. Typography and layout

- System sans-serif stack; no custom webfont to fetch on a facility connection.
- Type scale: 12 / 14 / 16 / 20 / 24 / 32 px. Body 16, table and metadata 14,
  `n`/period annotations 12 in `--text-muted`.
- Tabular figures (`font-variant-numeric: tabular-nums`) on every number in a table
  so columns of percentages align on the decimal.
- 8px spacing grid. Cards: 12px radius, 1px `--border`, shadow no heavier than
  `0 1px 2px rgba(0,0,0,.04)`.
- Content maximum 1440px; antibiogram tables scroll horizontally inside their own
  container so the page body never scrolls sideways.
- **Prose is measured, not page-width.** A line of running text is capped by
  `.measure` (72ch) or, for the short explanatory blocks that sit under a figure,
  `.measure-wide` (96ch). Without this a paragraph in a 1440px container runs past
  160 characters and the eye loses the line return. The cap is on the text, never on
  the card: tables and figures still use the full width.
- Those explanatory blocks are 14px, not 12px. 12px is for `n` and period
  annotations — a label beside a number the reader is already looking at — and a
  sentence somebody has to read is not that.
- **The console navigation is one row.** Thirteen destinations do not fit a 1440px
  header, and the wrapped second row read as an accident rather than as a level of
  the hierarchy while costing every page a hundred pixels. The seven surveillance
  views somebody opens all day stay on the bar; the six they open when something
  needs attending to fold into a "More" menu, which carries the current-page
  marking when the open page is behind it. The split is by frequency, not by
  permission — permission filtering happens before the control sees anything.
- A menu panel anchored to a control inside a scrolling or `isolate`d container is
  positioned `fixed` against a measured rectangle, not `absolute`. Absolute
  positioning inside the navigation's `overflow-x-auto` clipped the panel to a
  sliver, and the header's own stacking context (created by `isolation: isolate`
  on the hero treatment) painted it under the page until the header was given an
  explicit `z-index`. Both failures rendered correct markup and showed nothing.
- Primary actions sit at the **right-hand end** of a page's action row. One screen
  had it on the left, so moving between two pages moved the green button under the
  pointer. The only exception is documented in place, where a ghost-tier action
  trails the primary.

## 5. Accessibility

- WCAG 2.1 AA: 4.5:1 for text, 3:1 for UI boundaries and chart marks. Every pair
  above is verified at those ratios against its own background, by measurement
  rather than by eye — see §5.1.
- Visible focus ring on every interactive element, `--brand-600` at 2px offset.
- Antibiogram tables use real `<table>` semantics with scoped headers, so a screen
  reader announces "Escherichia coli, Ciprofloxacin, 64 percent susceptible, n 212".
- Full keyboard operability. No hover-only disclosure of information.
- Targets 44×44px minimum — facility computers frequently have imprecise mice.
  Navigation links and header controls are 44px tall (`h-11`), which is what sets
  the masthead's height; they are not sized by their padding.
- **Disabled controls are dimmed by colour, not by `opacity`.** Reducing an
  element's opacity pulls its fill and its label towards the page *together*, so
  their ratio collapses however gentle the value: the uploader's disabled primary
  button measured 2.12:1 in light and 2.41:1 in dark at `opacity: .5`, and 3.0:1
  even at `.7`. A disabled control instead takes `--surface-muted`, `--line-strong`
  and `--ink-muted` outright — 5.03:1 and 7.61:1 — and reads as inert because the
  brand fill and the shadow are gone, not because it has faded. This matters beyond
  the WCAG exemption for inactive controls: the label on a disabled button is often
  the thing naming the step that is still missing.

### 5.1 What measurement showed, including what was not fixed

Contrast is checked by walking the rendered DOM and compositing each text node's
effective background, and — for anything on the chrome gradient — by hiding the
text, screenshotting its box and averaging the pixels. The computed-style walk
alone cannot resolve a gradient and will report a confident, wrong 1:1.

Two things that were found and fixed are worth recording because they are easy to
reintroduce:

- `--ink-faint` is the faintest grey that can carry text, and its value is set by
  the standard rather than by taste. It has to clear 4.5:1 on `--surface-tint`, not
  merely on white, and that leaves `#616E68` (5.33:1 on `--surface`, 4.52:1 on
  `--surface-tint`) with nothing lighter available. The honest consequence is that
  the third ink tier now sits barely behind `--ink-muted`: **on these backgrounds
  there is no room for three readable greys**, so tertiary text is separated from
  secondary by size and weight, and `--ink-faint` survives mainly for rule lines,
  placeholder borders and the scrollbar thumb, where 3:1 is the bar.
- A `color-mix()` result serialises as `color(srgb …)`, which a contrast auditor
  written against `rgb()` will skip — silently measuring the chip against whatever
  is behind it. Every tinted chip in the uploader was passing for that reason.

**Known exceptions.** Seven text pairs still fail, all of them clinical encodings
the figures read directly, and all of them pre-existing:

| Where | Pair | Measured | Need |
|---|---|---|---|
| Antibiogram cell, 50–79% band | `--sir-i` on `--surface` | 3.43:1 | 4.5:1 |
| Antibiogram cell, ≥80% band | `--sir-s` on `--surface` | 4.35:1 | 4.5:1 |
| Grid chip `SDD` | `--sir-i` on its own 16% tint | 2.88:1 | 4.5:1 |
| Grid chips `NI` / `PI` (light) | `--insufficient-ink` on `--insufficient` | 3.99:1 | 4.5:1 |
| Grid chips `NI` / `PI` (dark) | `--insufficient-ink` on `--insufficient` | 4.40:1 | 4.5:1 |

These are not oversights. Changing `--sir-i`, `--sir-s` or `--insufficient-ink`
changes the antibiogram itself — `--insufficient-ink` is set directly on
below-threshold cells — so the fix is a deliberate retune of the clinical palette
and belongs to whoever owns that palette, not to a chrome pass. The chip-level
technique used for status badges in §2.2 would clear all five rows without moving a
token, if that is judged acceptable for data chips as well as for status chips.

## 6. Performance on facility hardware

Shared facility computers on modest bandwidth are the design target, not an
afterthought. Heavy views degrade to cached last-known aggregates with a clearly
labelled staleness notice rather than failing outright. No view requires more than
one blocking request before showing structure.
