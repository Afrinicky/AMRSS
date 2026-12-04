"""Enrollment codes: the string that tells a fresh uploader which facility it is.

Two halves with different threat models, and the tests are split the same way.

The code *format* is pure computation — no database, no clock — and it is where
a mistake is silent: a normaliser that accepted a near-miss would bind a
workstation to the wrong laboratory, and nothing downstream would notice,
because every record it then submitted would be internally consistent and
attributed to a facility that never ran the test.

The *redemption rule* is the other half. Redemption is unauthenticated by
necessity — a machine learning which laboratory it is necessarily happens before
anybody signs in — so every limit on a code has to hold without an account
behind it.
"""

from datetime import UTC, datetime, timedelta

import pytest

from amrss import enrollment
from amrss.models import FacilityEnrollmentCode

# ---------------------------------------------------------------------------
# The format
# ---------------------------------------------------------------------------


def test_a_minted_code_is_the_advertised_shape() -> None:
    code = enrollment.mint()
    prefix, *groups = code.split("-")
    assert prefix == enrollment.PREFIX
    assert len(groups) == enrollment.GROUPS
    assert all(len(group) == enrollment.GROUP_LENGTH for group in groups)


def test_the_alphabet_omits_every_character_a_person_confuses() -> None:
    """Crockford's choice, and the whole reason for choosing it. With I, L, O
    and U absent, the substitutions a person actually makes cannot produce a
    *different* valid code — only the same one."""
    for character in "ILOU":
        assert character not in enrollment.ALPHABET


def test_a_code_survives_the_round_trip_through_an_email_and_a_keyboard() -> None:
    code = enrollment.mint()
    canonical = enrollment.normalise(code)
    assert canonical is not None

    # Every way a code arrives after somebody has read it off a sheet.
    for typed in (
        code,
        code.lower(),
        code.replace("-", " "),
        code.replace("-", ""),
        code.removeprefix("AMRSS-"),
        f"  {code}  ",
        code.replace("-", "—"),  # an email client's em dash
    ):
        assert enrollment.normalise(typed) == canonical, typed


def test_the_four_confusions_fold_onto_the_characters_that_exist() -> None:
    """I and L become 1, O becomes 0, U becomes V — so a code typed either way
    resolves to one value rather than to two that both look right."""
    assert enrollment.normalise("ILOU23456789ABC") == "110V23456789ABC"
    # And therefore the two spellings are the same code, which is the property
    # that matters: they hash alike and find the same row.
    assert enrollment.normalise("ILOU23456789ABC") == enrollment.normalise("110V23456789ABC")


@pytest.mark.parametrize(
    "rejected",
    [
        "",
        "AMRSS-123",  # too short
        "AMRSS-K7P3M-9WQRT-2NBVZ-EXTRA",  # too long
        "AMRSS-K7P3M-9WQRT-2NBV!",  # a character outside the alphabet
    ],
)
def test_a_string_of_the_wrong_shape_is_refused_rather_than_repaired(rejected: str) -> None:
    """Never padded, never truncated. A near-miss that resolved to a *valid*
    code would bind a workstation to the wrong laboratory."""
    assert enrollment.normalise(rejected) is None


def test_only_the_hash_and_one_group_would_ever_be_stored() -> None:
    code = enrollment.mint()
    canonical = enrollment.normalise(code)
    assert canonical is not None

    stored_hash = enrollment.fingerprint(canonical)
    stored_hint = enrollment.hint(canonical)

    # The hash does not contain the code, and the hint is one group of five —
    # enough to tell two outstanding codes apart, fifty bits short of redeeming
    # one.
    assert canonical not in stored_hash
    assert len(stored_hint) == enrollment.GROUP_LENGTH
    assert canonical.startswith(stored_hint)
    assert len(stored_hint) < len(canonical)


def test_two_codes_do_not_collide() -> None:
    """75 bits. This asserts the generator is actually drawing on them rather
    than, say, seeding from the clock."""
    minted = {enrollment.mint() for _ in range(2_000)}
    assert len(minted) == 2_000


def test_the_canonical_form_prints_back_into_its_groups() -> None:
    code = enrollment.mint()
    canonical = enrollment.normalise(code)
    assert canonical is not None
    assert enrollment.formatted(canonical) == code


# ---------------------------------------------------------------------------
# When a code works
# ---------------------------------------------------------------------------


def code(**overrides: object) -> FacilityEnrollmentCode:
    """A code row, detached from any session: `is_redeemable` reads four fields
    and needs no database."""
    defaults: dict[str, object] = {
        "code_hash": "0" * 64,
        "code_hint": "K7P3M",
        "issued_by_label": "Tester",
        "expires_at": datetime.now(UTC) + timedelta(days=7),
        "max_redemptions": 1,
        "redemption_count": 0,
    }
    return FacilityEnrollmentCode(**{**defaults, **overrides})


def test_a_fresh_code_is_redeemable() -> None:
    assert code().is_redeemable(datetime.now(UTC)) is True


def test_a_code_stops_working_when_it_runs_out_of_time() -> None:
    expired = code(expires_at=datetime.now(UTC) - timedelta(seconds=1))
    assert expired.is_redeemable(datetime.now(UTC)) is False


def test_a_code_stops_working_when_it_runs_out_of_uses() -> None:
    spent = code(max_redemptions=2, redemption_count=2)
    assert spent.is_redeemable(datetime.now(UTC)) is False
    # And the use before the last one still works, because an off-by-one here
    # is the difference between a laboratory connecting and ringing support.
    assert code(max_redemptions=2, redemption_count=1).is_redeemable(datetime.now(UTC)) is True


def test_revoking_a_code_beats_every_other_reason_it_might_still_work() -> None:
    """An administrator who withdraws a code has decided; neither remaining
    time nor remaining uses may override that."""
    revoked = code(
        revoked_at=datetime.now(UTC),
        expires_at=datetime.now(UTC) + timedelta(days=365),
        max_redemptions=5,
        redemption_count=0,
    )
    assert revoked.is_redeemable(datetime.now(UTC)) is False


def test_expiry_is_exclusive_at_the_boundary() -> None:
    """A code expiring exactly now is spent. The alternative is a code that
    works for one more millisecond, which is not a behaviour anybody wants to
    reason about in a support call."""
    moment = datetime.now(UTC)
    assert code(expires_at=moment).is_redeemable(moment) is False
