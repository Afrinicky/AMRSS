"""Platform settings: the knobs an administrator turns without a deployment.

Deliberately *not* a methodology version, though the two look alike.

A methodology version governs what a published number **means** — the minimum
isolate count behind an antibiogram cell, the window an emerging signal is
measured over. It is effective-dated and stamped onto every result it produced,
because changing one must never silently rewrite the provenance of a figure
somebody has already cited (ADR-0003).

A setting here governs how a number is **shown**. Where the boundary between
amber and red falls on the map changes a pin's colour and nothing else; the
resistance percentage underneath it is the same figure either way. Giving that
an effective-dated version with its own provenance trail would put a row in
front of an auditor for every time somebody nudged a colour, and would imply
the underlying statistic had changed when it had not.

So: current value only, last writer recorded, every change audited. No history
of values, because the audit log is the history.
"""

import uuid
from typing import Any

from sqlalchemy import ForeignKey, String, UniqueConstraint
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from amrss.models.base import Base, TimestampMixin, pk_column


class PlatformSetting(Base, TimestampMixin):
    """One named setting, at national scope or narrowed to one block.

    Key and value rather than a column per setting. The alternative — a
    single-row table that grows a column each time something becomes
    configurable — needs a migration for every knob and makes "which settings
    exist" a question about the schema rather than about the data.

    The cost is that the shape of each value lives in ``amrss.settings``
    instead of in the column types, and is validated there on the way in. That
    is the same trade ``MethodologyVersion.parameters`` already makes, and it
    is made here for the same reason.
    """

    __tablename__ = "platform_setting"
    __table_args__ = (
        # One value per key per scope. The national value and a block's
        # override are two rows, and ``null`` is a distinct scope rather than
        # a missing one — which is why this is a partial-index-free unique
        # constraint plus the resolution rule in amrss.settings, not a
        # nullable-column unique constraint that PostgreSQL would let past.
        UniqueConstraint("key", "regional_block_id"),
    )

    id: Mapped[uuid.UUID] = pk_column()
    key: Mapped[str] = mapped_column(String(64), nullable=False, index=True)

    #: Null means national: the value every block uses unless it has its own.
    #:
    #: Nothing writes a block-scoped row yet, and the console offers no way to.
    #: The column is here from the start because adding scope to a settings
    #: table after deployments have values in it means migrating rows whose
    #: intended scope nobody recorded. Thresholds in particular are national on
    #: purpose — a national map whose regions each coloured their pins by
    #: different cut-points could not be read across — and if that is ever
    #: relaxed, it should be a considered decision and a UI change, not a
    #: migration.
    regional_block_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("regional_block.id", ondelete="CASCADE")
    )

    value: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)

    #: Who last changed it, as text as well as a key, so the record survives
    #: the account being deleted.
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("app_user.id", ondelete="SET NULL")
    )
    updated_by_label: Mapped[str | None] = mapped_column(String(256))
