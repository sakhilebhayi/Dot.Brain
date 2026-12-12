"""Data classification for the provider data policy. Conservative: a false positive only keeps data local."""

from __future__ import annotations

import re

_DIGITS = re.compile(r"(?<!\d)(\d[\d \-]{11,22}\d)(?!\d)")
_BANK_WORDS = re.compile(r"\b(account (number|no\.?)|acc(ount)? no|branch code|iban|swift)\b", re.I)


def _luhn(number: str) -> bool:
    total, alt = 0, False
    for ch in reversed(number):
        d = int(ch)
        if alt:
            d *= 2
            if d > 9:
                d -= 9
        total += d
        alt = not alt
    return total % 10 == 0


def classify(text: str, *, platform: str | None = None) -> set[str]:
    """Return the sensitive data classes found in text (or implied by where it came from)."""
    classes: set[str] = set()
    if platform == "hr":
        classes.add("hr_personal")
    for match in _DIGITS.finditer(text):
        digits = re.sub(r"\D", "", match.group(1))
        if len(digits) == 13 and _luhn(digits):
            classes.add("identity_number")  # South African ID numbers are 13 digits with a Luhn check
        elif 14 <= len(digits) <= 19 and _luhn(digits):
            classes.add("card_number")
    if _BANK_WORDS.search(text) and re.search(r"\d{6,}", text):
        classes.add("bank_account")
    return classes
