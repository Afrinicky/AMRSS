"""The one guarantee the public API rests on: it can only ever be regional.

The public endpoints are unauthenticated, so nothing downstream re-checks who is
asking. Their safety is entirely that the scope they build carries no facility
and no district and always suppresses — a property of ``public_regional_scope``,
checked here so a later edit that loosens it fails loudly rather than quietly
publishing a single laboratory's numbers.

The other public guarantee is at the bottom: these answers may not be cached.
A threshold the superadmin publishes governs every figure at once, and a copy
held in front of the API would keep showing the old one.
"""

import uuid

from fastapi import Response

from amrss.analytics.antibiogram import AggregationLevel
from amrss.api.routers.public import _realtime
from amrss.api.scope_resolution import public_regional_scope


class _StubDb:
    """A session stand-in that answers the one query the helper makes — the id of
    the block to speak for — without a database."""

    def __init__(self, block_id: uuid.UUID | None) -> None:
        self._block_id = block_id

    def scalar(self, _statement: object) -> uuid.UUID | None:
        return self._block_id


def test_the_public_scope_is_regional_and_nothing_finer():
    block = uuid.uuid4()
    scope = public_regional_scope(_StubDb(block))  # type: ignore[arg-type]

    assert scope.level is AggregationLevel.REGIONAL
    assert scope.regional_block_id == block
    # No facility and no district can ride in — the property the whole public
    # surface depends on.
    assert scope.filters.facility_ids is None
    assert scope.filters.district_ids is None


def test_the_public_scope_always_suppresses():
    scope = public_regional_scope(_StubDb(uuid.uuid4()))  # type: ignore[arg-type]
    # Small-cell suppression is what makes an aggregate publishable, and a public
    # view must never lift it, whatever an authenticated facility view may do for
    # its own data.
    assert scope.apply_suppression is True


def test_the_public_scope_defaults_to_the_whole_record():
    """Open by default, so the public picture spans every year held.

    A rolling default window would drop the earliest data out of the default
    view as time passed, which is the opposite of what a cumulative surveillance
    record is for. A period is applied only when one is asked for.
    """
    scope = public_regional_scope(_StubDb(uuid.uuid4()))  # type: ignore[arg-type]
    assert scope.filters.date_from is None
    assert scope.filters.date_to is None


def test_the_public_scope_survives_an_empty_deployment():
    """No active block yet is an empty picture, not a crash — the public page
    must render on a brand-new deployment."""
    scope = public_regional_scope(_StubDb(None))  # type: ignore[arg-type]
    assert scope.regional_block_id is None
    assert scope.level is AggregationLevel.REGIONAL


def test_a_public_answer_may_not_be_stored_anywhere():
    """Every figure is recomputed per request under the methodology in force, so
    the only way a public page can show a superseded threshold is a cache in
    front of it. ``no-store`` covers browsers and proxies; ``s-maxage=0`` covers
    a CDN reading only the shared directive."""
    response = Response()
    _realtime(response)

    directives = {part.strip() for part in response.headers["cache-control"].split(",")}
    assert "no-store" in directives
    assert "s-maxage=0" in directives
    assert not any(d.startswith("stale-while-revalidate") for d in directives)
