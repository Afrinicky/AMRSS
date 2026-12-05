"""Word rendering of a report.

Formatting only, on the same terms as the PDF and Excel renderers: a withheld
cell arrives carrying nothing to print and is drawn as withheld rather than
guessed at.

Word exists alongside the PDF because the two are used for different things. A
PDF is what gets circulated and filed — it is the same document on every
machine, which is why it is the one the series is published as. A .docx is what
a programme officer opens when the quarterly report has to become three
paragraphs of a national bulletin, or when a stewardship committee wants the
antibiogram with its own commentary around it. That is an editing job, and
editing a PDF is a worse job than it looks.

So the layout follows the PDF's rather than inventing a second one: landscape,
coverage above the table it qualifies, and the antibiogram split by agent into
blocks of eight. Someone who has read the PDF of last quarter should recognise
this quarter's Word file as the same document.
"""

import io

from docx import Document
from docx.document import Document as DocxDocument
from docx.enum.section import WD_ORIENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor
from docx.table import _Cell
from docx.text.paragraph import Paragraph

from amrss.reports.build import ReportContent

BRAND = RGBColor(0x1F, 0x7A, 0x4C)
INK = RGBColor(0x12, 0x21, 0x1A)
MUTED = RGBColor(0x5C, 0x6B, 0x64)
WHITE = RGBColor(0xFF, 0xFF, 0xFF)

BRAND_FILL = "1F7A4C"
COVERAGE_FILL = "F4F9F6"
WITHHELD_FILL = "EDEFEE"
BAND_FILL = "FAFCFB"
FRAMING_FILL = "EAF6EF"

#: Agents per table, matching the PDF's page split for the same reason: a
#: fifteen-agent panel squeezed to the width of a page is unreadable, and
#: unreadable is worse than continued below.
AGENTS_PER_TABLE = 8


def render(content: ReportContent) -> bytes:
    document = Document()
    _landscape(document)
    _metadata(document, content)
    _footer(document, content)

    _text(document.add_paragraph(), content.title, size=16, bold=True, colour=INK, after=2)
    _text(
        document.add_paragraph(),
        f"{content.scope_label}  ·  "
        f"{content.period_start:%d %b %Y} to {content.period_end:%d %b %Y}",
        size=11,
        colour=BRAND,
        after=1,
    )
    _text(
        document.add_paragraph(),
        f"Generated {content.generated_at:%d %b %Y %H:%M} UTC. "
        f"{content.eligible_isolate_count:,} antibiogram-eligible isolates of "
        f"{content.raw_isolate_count:,} in period.",
        size=8,
        colour=MUTED,
        after=8,
    )

    _coverage(document, content)

    if not content.rows:
        _text(
            document.add_paragraph(),
            "No organism-agent combination reached the reporting threshold in this period, "
            "so no antibiogram is published. This is a statement about the volume of data, "
            "not about resistance.",
            size=9,
            colour=INK,
            after=8,
        )
    else:
        chunks = [
            content.antibiotics[index : index + AGENTS_PER_TABLE]
            for index in range(0, len(content.antibiotics), AGENTS_PER_TABLE)
        ]
        for index, chunk in enumerate(chunks):
            offset = index * AGENTS_PER_TABLE
            _heading(
                document,
                f"Percent susceptible — agents {offset + 1} to {offset + len(chunk)}"
                if len(chunks) > 1
                else "Percent susceptible",
            )
            _antibiogram(document, content, chunk, offset)

    _heading(document, "How these figures were produced")
    for note in content.notes:
        _text(document.add_paragraph(style="List Bullet"), note, size=8, colour=MUTED, after=1)

    if content.signals:
        _heading(document, "Emerging resistance signals")
        _text(
            document.add_paragraph(),
            "Screening prompts for expert review, not confirmed outbreaks. Kept apart from "
            "the antibiogram because they do not meet the reporting threshold.",
            size=8,
            colour=MUTED,
            after=3,
        )
        for line in content.signals:
            _text(document.add_paragraph(style="List Bullet"), line, size=9, colour=INK, after=1)

    framing = document.add_table(rows=1, cols=1)
    _shade(framing.rows[0].cells[0], FRAMING_FILL)
    _text(
        framing.rows[0].cells[0].paragraphs[0],
        content.clinical_framing,
        size=8.5,
        colour=INK,
        after=0,
    )

    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def _landscape(document: DocxDocument) -> None:
    section = document.sections[0]
    # Both the orientation and the dimensions: Word reads the page size, and
    # setting the flag alone leaves a portrait page labelled landscape.
    section.orientation = WD_ORIENT.LANDSCAPE
    section.page_width, section.page_height = section.page_height, section.page_width
    margin = Pt(34)
    section.left_margin = section.right_margin = margin
    section.top_margin = section.bottom_margin = margin


def _metadata(document: DocxDocument, content: ReportContent) -> None:
    """What the file says about itself when nobody has opened it.

    A document circulated as an attachment is often read in a preview pane or a
    file listing, where the properties are all there is to go on.
    """
    properties = document.core_properties
    properties.title = content.title
    properties.author = "AMRSS"
    properties.comments = f"{content.scope_label} · {content.period_start} to {content.period_end}"


def _footer(document: DocxDocument, content: ReportContent) -> None:
    """Provenance and a page number on every page.

    A page separated from the document must still say what it is: a table of
    percentages with no scope and no period is a hazard, not a report.
    """
    paragraph = document.sections[0].footer.paragraphs[0]
    paragraph.alignment = WD_ALIGN_PARAGRAPH.LEFT
    _text(
        paragraph,
        f"AMRSS · {content.scope_label} · "
        f"{content.period_start:%d %b %Y} to {content.period_end:%d %b %Y} · "
        "Surveillance intelligence, not prescribing advice     Page ",
        size=7,
        colour=MUTED,
        after=0,
    )
    _page_number(paragraph)


def _page_number(paragraph: Paragraph) -> None:
    """A PAGE field, which Word evaluates when it paginates.

    Written as raw XML because python-docx has no field API. The three elements
    are the whole of what a simple field is: begin, the instruction, end.
    """
    run = paragraph.add_run()
    run.font.size = Pt(7)
    run.font.color.rgb = MUTED
    for kind, text in (("begin", None), (None, "PAGE"), ("end", None)):
        if kind is None:
            instruction = OxmlElement("w:instrText")
            instruction.set(qn("xml:space"), "preserve")
            instruction.text = text
            run._r.append(instruction)
        else:
            mark = OxmlElement("w:fldChar")
            mark.set(qn("w:fldCharType"), kind)
            run._r.append(mark)


def _heading(document: DocxDocument, text: str) -> None:
    paragraph = document.add_paragraph()
    paragraph.paragraph_format.space_before = Pt(10)
    _text(paragraph, text, size=11.5, bold=True, colour=INK, after=4)


def _text(
    paragraph: Paragraph,
    text: str,
    *,
    size: float,
    colour: RGBColor,
    bold: bool = False,
    italic: bool = False,
    after: float = 0,
) -> Paragraph:
    run = paragraph.add_run(text)
    run.font.size = Pt(size)
    run.font.color.rgb = colour
    run.font.bold = bold
    run.font.italic = italic
    paragraph.paragraph_format.space_after = Pt(after)
    return paragraph


def _shade(cell: _Cell, fill: str) -> None:
    shading = OxmlElement("w:shd")
    shading.set(qn("w:val"), "clear")
    shading.set(qn("w:fill"), fill)
    cell._tc.get_or_add_tcPr().append(shading)


def _coverage(document: DocxDocument, content: ReportContent) -> None:
    """Coverage above the table it qualifies, never at the back.

    A reader who does not know how many laboratories reported cannot judge the
    figures they are about to read.
    """
    completeness = f"{content.completeness_percent:.0f}%" if content.completeness_percent else "—"
    pairs = [
        (
            "Facilities contributing",
            f"{content.facilities_contributing} of {content.facilities_expected}",
        ),
        ("Completeness", completeness),
        ("Reporting threshold", f"n ≥ {content.minimum_isolates}"),
        ("Data last updated", (content.data_last_updated or "Not recorded")[:10]),
    ]
    table = document.add_table(rows=2, cols=len(pairs))
    table.style = "Table Grid"
    for column, (label, value) in enumerate(pairs):
        head = table.rows[0].cells[column]
        body = table.rows[1].cells[column]
        _shade(head, COVERAGE_FILL)
        _shade(body, COVERAGE_FILL)
        _text(head.paragraphs[0], label, size=8, colour=MUTED, after=0)
        _text(body.paragraphs[0], value, size=9, bold=True, colour=INK, after=0)
    document.add_paragraph().paragraph_format.space_after = Pt(4)


def _antibiogram(
    document: DocxDocument,
    content: ReportContent,
    agents: list[str],
    offset: int,
) -> None:
    table = document.add_table(rows=1 + len(content.rows), cols=2 + len(agents))
    table.style = "Table Grid"

    header = table.rows[0].cells
    for index, label in enumerate(["Organism", "Isolates", *agents]):
        _shade(header[index], BRAND_FILL)
        paragraph = header[index].paragraphs[0]
        paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
        _text(paragraph, label, size=7.5, bold=True, colour=WHITE, after=0)

    for row_index, row in enumerate(content.rows, start=1):
        cells = table.rows[row_index].cells
        # Banding: these panels run wide and the eye loses the row otherwise.
        band = row_index % 2 == 0
        if band:
            for cell in cells:
                _shade(cell, BAND_FILL)
        _text(cells[0].paragraphs[0], row.organism, size=9, italic=True, colour=INK, after=0)
        _text(cells[1].paragraphs[0], str(row.isolate_count), size=9, colour=INK, after=0)

        for column, cell in enumerate(row.cells[offset : offset + len(agents)]):
            target = cells[2 + column]
            paragraph = target.paragraphs[0]
            paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
            if cell.reportable:
                _text(paragraph, cell.display, size=9, bold=True, colour=INK, after=0)
                # The denominator beneath the percentage: a percentage without
                # its denominator is not a statistic (SDD 11.3).
                beneath = target.add_paragraph()
                beneath.alignment = WD_ALIGN_PARAGRAPH.CENTER
                _text(beneath, cell.n_display, size=6, colour=MUTED, after=0)
            else:
                _shade(target, WITHHELD_FILL)
                _text(paragraph, "—", size=7, colour=MUTED, after=0)
