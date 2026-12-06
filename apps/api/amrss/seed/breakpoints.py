"""The national breakpoint table, published on first start.

Without a published table the platform answers ``/breakpoints/active`` with
nothing, every measurement reads as pending, and the desktop uploader — which
syncs that answer at each sign-in — overwrites whatever a laboratory had loaded
locally with the same emptiness. A bench that had loaded its CLSI table found
it gone the next morning, every morning.

So the table ships and the platform publishes it, once, by itself.

**Once** is the whole of the care here. A published methodology version is
cited by every result interpreted under it, so it is never edited and never
replaced silently: if any national breakpoint version already exists — this
one from a previous start, or a later edition an administrator imported and
published since — this does nothing at all and says so. Adopting a new edition
stays what it always was: an import under a new version from the breakpoints
page, which leaves the old version in place for the figures that cite it.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from datetime import date
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session

from amrss.analytics.breakpoint_import import BreakpointImportError, import_breakpoints
from amrss.models import MethodologyVersion
from amrss.models.enums import MethodologyComponent

#: The edition shipped with the platform. The version string is what results
#: interpreted under it will cite, so it names the standard and the edition
#: rather than a date or a build.
SUPPLIED_VERSION = "CLSI-M100-Ed36"
SUPPLIED_EDITION = "CLSI M100, 36th edition (2026)"
SUPPLIED_FILE = "clsi_m100_ed36.csv"

#: Deliberately early. A table dated the day a container happened to start
#: would not be in force for results covering earlier specimen dates, which is
#: every result a laboratory uploads from its back history.
EFFECTIVE_FROM = date(2026, 1, 1)


@dataclass(frozen=True)
class BreakpointSeedResult:
    published: bool
    #: One line for the deploy log: what happened and why.
    message: str
    version: str | None = None
    criteria: int = 0


def supplied_table_path() -> Path | None:
    """Where the shipped edition is, in a container or in a checkout.

    ``AMRSS_BREAKPOINT_TABLE`` overrides, for a deployment whose licence covers
    a different edition than the one in this repository.
    """
    override = os.environ.get("AMRSS_BREAKPOINT_TABLE", "").strip()
    if override:
        candidate = Path(override)
        return candidate if candidate.is_file() else None

    candidates = [
        # The runtime image, whose working directory is /app.
        Path("data/breakpoints") / SUPPLIED_FILE,
        # A checkout: amrss/seed/breakpoints.py -> apps/api/amrss/seed -> repo.
        Path(__file__).resolve().parents[4] / "data" / "breakpoints" / SUPPLIED_FILE,
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def seed_national_breakpoints(db: Session, *, commit: bool = True) -> BreakpointSeedResult:
    """Publish the shipped edition as the national table, if there is none.

    "None" means no version that actually carries thresholds. The reference
    seed writes a provisional AST_BREAKPOINTS row with none — it records which
    standard the programme follows, not what the numbers are — and treating
    that as a published table would mean this never ran on any database that
    had ever been seeded, which is all of them.
    """
    versions = db.scalars(
        select(MethodologyVersion)
        .where(
            MethodologyVersion.component == MethodologyComponent.AST_BREAKPOINTS,
            MethodologyVersion.regional_block_id.is_(None),
        )
        .order_by(MethodologyVersion.effective_from.desc())
    ).all()

    for version in versions:
        if (version.parameters or {}).get("breakpoints"):
            return BreakpointSeedResult(
                published=False,
                message=(
                    f"a national breakpoint table is already published ({version.version}); "
                    "leaving it alone"
                ),
                version=version.version,
            )

    path = supplied_table_path()
    if path is None:
        return BreakpointSeedResult(
            published=False,
            message=(
                "no breakpoint table ships with this build, so measurements read as pending "
                "until one is imported from the breakpoints page"
            ),
        )

    try:
        result = import_breakpoints(
            db,
            path.read_text(encoding="utf-8-sig"),
            version=SUPPLIED_VERSION,
            source_edition=SUPPLIED_EDITION,
            effective_from=EFFECTIVE_FROM,
            description=(
                f"{SUPPLIED_EDITION}, published automatically on first start. "
                "Check it against your own licensed copy of the edition; a later edition is "
                "adopted by importing it under a new version, which leaves this one in place "
                "for the figures that cite it."
            ),
            commit=False,
        )
    except BreakpointImportError as error:
        db.rollback()
        # Refusing the whole file is the importer's rule and the right one: a
        # table with three wrong thresholds out of nine hundred puts three
        # wrong answers into clinical reports with nothing to mark them.
        return BreakpointSeedResult(
            published=False,
            message=(
                f"the shipped table was refused ({len(error.problems)} problem(s); "
                f"first: {error.problems[0] if error.problems else 'unknown'})"
            ),
        )

    if commit:
        db.commit()
    return BreakpointSeedResult(
        published=True,
        message=f"published {result.imported} criteria as {result.version}",
        version=result.version,
        criteria=result.imported,
    )
