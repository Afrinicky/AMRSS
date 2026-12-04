"""Enrollment codes: how a freshly installed uploader learns which facility it is.

A laboratory scientist installs the software and is asked for one thing — a code
an administrator sent them. Not a server address, which they did not choose and
cannot verify, and not a facility from a national dropdown, which invites the
wrong answer. One code, typed once, and the machine knows where it is.

The format is built for being read off a printed sheet and typed by somebody who
is not looking forward to it:

    AMRSS-K7P3M-9WQRT-2NBVZ

Fifteen characters of `Crockford base32
<https://www.crockford.com/base32.html>`_, which is the point of choosing it:
the alphabet omits ``I``, ``L``, ``O`` and ``U``, so the four substitutions a
person actually makes — one for ell, zero for oh — cannot produce a *different*
valid code, only the same one. ``normalise`` folds them back. ``U`` is omitted
by Crockford to keep accidental obscenities out of generated codes, and that
reason applies here too.

Fifteen base32 characters is 75 bits. A code is therefore not guessable, which
matters because redemption cannot be authenticated — the machine redeeming one
has no account yet, by definition.
"""

import hashlib
import re
import secrets
from typing import Final

#: Crockford's alphabet: the digits and the consonant-ish letters, with I, L, O
#: and U left out.
ALPHABET: Final = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

GROUPS: Final = 3
GROUP_LENGTH: Final = 5
CODE_LENGTH: Final = GROUPS * GROUP_LENGTH

PREFIX: Final = "AMRSS"

#: What a person types instead of what the generator produced. Crockford's own
#: recommended folding, and the only four that matter.
_CONFUSIONS: Final = {"I": "1", "L": "1", "O": "0", "U": "V"}


def mint() -> str:
    """A fresh code, grouped for reading aloud.

    ``secrets`` rather than ``random``: this is the only thing standing between
    an unauthenticated endpoint and a facility's identity.
    """
    body = "".join(secrets.choice(ALPHABET) for _ in range(CODE_LENGTH))
    groups = [body[index : index + GROUP_LENGTH] for index in range(0, CODE_LENGTH, GROUP_LENGTH)]
    return "-".join([PREFIX, *groups])


def normalise(raw: str) -> str | None:
    """The canonical form of something a person typed, or ``None`` if it cannot be one.

    Accepts the code with or without its ``AMRSS-`` prefix, with any grouping or
    none, in any case, and with spaces instead of hyphens — every way a code
    arrives after a round trip through an email client and a keyboard. What it
    does not do is guess: a string of the wrong length is rejected rather than
    padded or truncated, because a near-miss that resolves to a *valid* code
    would bind a workstation to the wrong laboratory.
    """
    collapsed = re.sub(r"[^0-9A-Za-z]", "", raw).upper()
    if collapsed.startswith(PREFIX):
        collapsed = collapsed[len(PREFIX) :]
    folded = "".join(_CONFUSIONS.get(character, character) for character in collapsed)
    if len(folded) != CODE_LENGTH:
        return None
    if any(character not in ALPHABET for character in folded):
        return None
    return folded


def fingerprint(normalised: str) -> str:
    """The stored form.

    Plain SHA-256, deliberately, where a password would get Argon2id. The
    reasons a password needs a slow hash do not apply: this secret is 75 random
    bits rather than something a person chose, so there is no dictionary to run
    and brute force is not on the table. What a slow hash *would* do is make the
    unauthenticated redemption endpoint into somewhere worth sending traffic.
    """
    return hashlib.sha256(normalised.encode("ascii")).hexdigest()


def hint(normalised: str) -> str:
    """The part of a code shown in a list of outstanding ones.

    One group of five. Enough to answer "which code did I send to that
    district?", far too little to redeem — the remaining ten characters are
    still fifty bits.
    """
    return normalised[:GROUP_LENGTH]


def formatted(normalised: str) -> str:
    """The canonical form put back into its printed grouping."""
    groups = [
        normalised[index : index + GROUP_LENGTH] for index in range(0, CODE_LENGTH, GROUP_LENGTH)
    ]
    return "-".join([PREFIX, *groups])
