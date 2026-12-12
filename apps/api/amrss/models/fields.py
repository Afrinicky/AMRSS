"""The platform's own data headers, and what a facility may map onto them.

WHONET does not have a schema. It has a configuration, and every laboratory
configures it differently: the same concept is ``SPEC_DATE`` at one bench,
``DATE_SPEC`` at the next and ``Date of specimen`` at a third, and a laboratory
that added two local columns in 2019 still has them. Hardcoding one layout
produces an uploader that works at the pilot site and misreads data everywhere
else, which is the worst failure available because it looks like success.

So the platform declares the fields, and each facility declares which of its
own columns means which. The declaration lives here rather than in the
uploader's source for two reasons: a programme adding a field should not need
a new installer on every bench, and the compulsory-to-map decision belongs to
whoever is accountable for the data, not to whoever compiled the client.

Two kinds of field, and the difference is not cosmetic:

- A **built-in** field is one the reader itself needs. ``specimen_date`` is not
  a column the platform happens to collect, it is what every date bucket,
  deduplication window and trend is computed from. Its key cannot change and
  it cannot be deleted; a superadmin may still relabel it, add aliases, and —
  for the optional ones — decide whether mapping it is compulsory.
- A **custom** field is one a programme adds. It is carried, stored against the
  isolate and shown on the record; it creates no new analytic dimension until
  one is built for it.

Every custom field is classified ``local`` or ``surveillance``, and the default
is ``local``. This is the de-identification guarantee holding: the
``isolate`` table has no column a direct identifier can land in, and a registry
that let somebody add one by typing a label would have quietly removed that
property. A value reaches the platform only if a superadmin deliberately
marked its field for transmission, and that act is audited.
"""

import uuid

from sqlalchemy import Boolean, ForeignKey, Index, Integer, String, Text, UniqueConstraint
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.orm import Mapped, mapped_column

from amrss.models.base import Base, TimestampMixin, pg_enum, pk_column
from amrss.models.enums import FieldGroup, FieldTransmission, FieldType


class PlatformField(Base, TimestampMixin):
    """One header the platform knows about, and how it is to be filled."""

    __tablename__ = "platform_field"
    __table_args__ = (
        UniqueConstraint("key", name="uq_platform_field_key"),
        Index("ix_platform_field_order", "display_order", "key"),
    )

    id: Mapped[uuid.UUID] = pk_column()

    #: Stable machine name. For a built-in field this is the name the reader
    #: uses, so it is never editable; for a custom field it is generated from
    #: the label once and then fixed, because a facility's stored mapping
    #: points at it.
    key: Mapped[str] = mapped_column(String(64), nullable=False)

    label: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")

    group: Mapped[FieldGroup] = mapped_column(
        pg_enum(FieldGroup, "platform_field_group"), nullable=False
    )
    data_type: Mapped[FieldType] = mapped_column(
        pg_enum(FieldType, "platform_field_type"), nullable=False
    )

    #: Whether a facility must map this before it may upload at all.
    is_required: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)

    #: True for the fields the reader itself needs. Not deletable, key not
    #: editable, and the four the reader cannot work without are not even
    #: optional.
    is_builtin: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)

    #: Whether the reader refuses to run without it. Built-in and fixed; a
    #: superadmin cannot make ``organism`` optional, because there is no isolate
    #: without one.
    is_essential: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)

    transmission: Mapped[FieldTransmission] = mapped_column(
        pg_enum(FieldTransmission, "platform_field_transmission"),
        nullable=False,
        default=FieldTransmission.LOCAL,
    )

    #: WHONET column names automatic detection should recognise, most specific
    #: first. Editing this is how a programme teaches the uploader about a
    #: national WHONET configuration without shipping a build.
    aliases: Mapped[list[str]] = mapped_column(ARRAY(String(128)), nullable=False, default=list)

    display_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)

    #: Retired rather than deleted. A facility's stored mapping and every
    #: record already carrying a value point at this row.
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)

    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("app_user.id"))
    updated_by_label: Mapped[str | None] = mapped_column(String(256))


class IsolateFieldValue(Base, TimestampMixin):
    """One programme-defined header's value on one isolate.

    A side table rather than a JSON column on ``isolate``, and the difference
    is the whole point. ``isolate``'s docstring says direct identifiers "have
    no column to land in even if a future client tried to send them"; a
    free-form JSON column would have quietly retired that guarantee. Here a
    value exists only against a registry row, and ingestion refuses any key
    the registry does not hold or has not marked for transmission.

    The value is stored as text whatever the header's declared type. It is
    carried, shown and exported; it is not an analytic dimension, and nothing
    aggregates over it. Parsing it into a typed column would be the first step
    towards something that does, on a field a programme added last week and
    may change next week.
    """

    __tablename__ = "isolate_field_value"
    __table_args__ = (
        UniqueConstraint("isolate_id", "platform_field_id", name="uq_isolate_field_value"),
        Index("ix_isolate_field_value_field", "platform_field_id"),
    )

    id: Mapped[uuid.UUID] = pk_column()
    isolate_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("isolate.id", ondelete="CASCADE"), nullable=False, index=True
    )
    platform_field_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("platform_field.id"), nullable=False
    )
    value: Mapped[str] = mapped_column(String(512), nullable=False)
