"""English spoken-form text normalizer for Trelis Streaming TTS.

Owning doc: docs/text-normalization.md.

Provides three deterministic, zero-external-dependency functions:

``spoken(text)``
    Converts unambiguous written English forms into clean spoken English while preserving
    natural casing, contractions (``I'm``, ``don't``), and expressive punctuation
    (``!``, ``?``, ``...``, ``,``, ``.``, natural interjections such as ``Oh!`` and ``Hmm,``).
    Ambiguous alphanumeric codes (such as ``ORD-7749``) and ambiguous currency symbols
    (such as ``C$`` or ``¥``) are left unchanged rather than guessed.

``review_reasons(text)``
    Reports why a written transcript may not unambiguously match what a human speaker said
    (raw digits, alphanumeric codes, ambiguous currency or symbols, transcription tags,
    marked non-target spans, or ambiguous abbreviations such as ``St.`` or ``Dr.``).
    Pure metadata for dataset preparation; never silently filters.

``score(text)``
    Applies ``spoken()`` followed by folds that remove spelling and punctuation differences
    a listener cannot hear (case, hyphen joins such as ``twenty-four`` vs ``twenty four``,
    ``ok`` vs ``okay``, and non-word punctuation), while preserving contractions, fillers,
    and spoken words intact. Apply identically to reference and hypothesis.
"""
from __future__ import annotations

import hashlib
from pathlib import Path
import re
import unicodedata

VERSION = "trelis-en-spoken-normalizer-v1"

_ONES = (
    "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
    "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
    "seventeen", "eighteen", "nineteen",
)
_TENS = ("", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety")
_SCALES = (
    (1_000_000_000, "billion"),
    (1_000_000, "million"),
    (1_000, "thousand"),
)
_ORDINAL_IRREGULAR = {
    "one": "first",
    "two": "second",
    "three": "third",
    "five": "fifth",
    "eight": "eighth",
    "nine": "ninth",
    "twelve": "twelfth",
}
_SCALE_ABBREV = {
    "k": "thousand",
    "m": "million",
    "b": "billion",
    "bn": "billion",
    "t": "trillion",
}
_MONTH_MAP = {
    "jan": "January", "january": "January",
    "feb": "February", "february": "February",
    "mar": "March", "march": "March",
    "apr": "April", "april": "April",
    "may": "May",
    "jun": "June", "june": "June",
    "jul": "July", "july": "July",
    "aug": "August", "august": "August",
    "sep": "September", "sept": "September", "september": "September",
    "oct": "October", "october": "October",
    "nov": "November", "november": "November",
    "dec": "December", "december": "December",
}
_CURRENCY_UNITS = {
    "$": ("dollar", "dollars", "cent", "cents"),
    "usd": ("dollar", "dollars", "cent", "cents"),
    "€": ("euro", "euros", "cent", "cents"),
    "eur": ("euro", "euros", "cent", "cents"),
    "£": ("pound", "pounds", "penny", "pence"),
    "gbp": ("pound", "pounds", "penny", "pence"),
}

_TRANSCRIPTION_TAGS_RE = re.compile(
    r"\[(?:hes|laughter|breath|hum|noise|music|cough|sigh|inaudible|crosstalk)\]|<[^>]+>",
    re.IGNORECASE,
)
_AMBIGUOUS_CURRENCY_RE = re.compile(r"(?:\b(?:CA|AU|NZ|HK|SG|C|A|S)\$|¥)")
_AMBIGUOUS_SYMBOL_RE = re.compile(r"[#@&/~°+=]")
_AMBIGUOUS_ABBREV_RE = re.compile(
    r"\b(?:Dr|St|Mr|Mrs|Ms|Jr|Sr|Prof|Ave|Blvd|Rd|etc|e\.g|i\.e)\.(?=\s|$|[A-Za-z])"
    r"|\b\d+(?:\.\d+)?\s*(?:km|kg|lbs?|oz|mph|kph|cm|mm|ml|gb|mb|tb|ghz|mhz)\b",
    re.IGNORECASE,
)
_ALPHANUM_CODE_RE = re.compile(
    r"\b(?=[A-Za-z0-9-]*[A-Za-z])(?=[A-Za-z0-9-]*\d)(?!\d+(?:st|nd|rd|th)\b)"
    r"(?!\d+(?:\.\d+)?(?:k|m|b|bn|t)\b)(?!\d{1,2}(?:am|pm)\b)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*\b",
    re.IGNORECASE,
)

# Clock times: 3:15 PM, 4:05 a.m., 11:30, 3:00 PM
_TIME_RE = re.compile(
    r"(?<![A-Za-z0-9.:-])(\d{1,2}):(\d{2})(?:\s*(a\.m\.|p\.m\.|am\b|pm\b))?(?![A-Za-z0-9:])",
    re.IGNORECASE,
)
# Shorthand currency with scale: $2.5M, €3B, £500K, $2.5 million
_CURRENCY_SCALE_RE = re.compile(
    r"(?<![A-Za-z])([$€£])\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(k|m|b|bn|t|thousand|million|billion|trillion)\b",
    re.IGNORECASE,
)
# Standard currency symbol prefix: $24.50, €12.99, £5.50, $100
_CURRENCY_PREFIX_RE = re.compile(
    r"(?<![A-Za-z])([$€£])\s*(\d+(?:,\d{3})*)(?:\.(\d{1,2}))?(?![A-Za-z0-9]|\.\d)"
)
# Trailing ISO currency: 24.50 USD, 100 EUR, 50 GBP
_CURRENCY_SUFFIX_RE = re.compile(
    r"(?<![A-Za-z0-9.-])(\d+(?:,\d{3})*)(?:\.(\d{1,2}))?\s+(USD|EUR|GBP)\b"
)
# Percentages: 15%, 3.5%, -2.5%
_PERCENT_RE = re.compile(
    r"(?<![A-Za-z0-9.])(-)?(\d+(?:,\d{3})*(?:\.\d+)?)%"
)
# Dates: October 25, 2026 | Oct. 5 | May 1st, 2026
_MONTH_PATTERN = "|".join(sorted(_MONTH_MAP.keys(), key=len, reverse=True))
_DATE_MDY_RE = re.compile(
    rf"\b({_MONTH_PATTERN})\.?\s+(\d{{1,2}})(?:st|nd|rd|th)?(?:,\s*([12]\d{{3}}))?\b",
    re.IGNORECASE,
)
# Dates: 25 October 2026 | 1st May 2026
_DATE_DMY_RE = re.compile(
    rf"\b(\d{{1,2}})(?:st|nd|rd|th)?\s+({_MONTH_PATTERN})\.?(?:,?\s+([12]\d{{3}}))?\b",
    re.IGNORECASE,
)
# Explicit ordinals: 1st, 2nd, 3rd, 21st, 100th
_ORDINAL_RE = re.compile(r"(?<![A-Za-z0-9.-])(\d+(?:,\d{3})*)(st|nd|rd|th)\b", re.IGNORECASE)
# Hyphenated multi-group digit sequences: 4-8-2-1, 555-0199, 800-555-0199
_HYPHEN_DIGITS_RE = re.compile(r"(?<![A-Za-z0-9-])(\d+(?:-\d+){2,})(?![A-Za-z0-9-])")
# Explicit ID/code prefix + 3 to 6 digits: order 7749, code 3398, PIN 0412
_ID_CODE_RE = re.compile(
    r"\b(order|code|pin|id|ext|extension|account|ticket|confirmation|verification|reference|serial)\s+(\d{3,6})\b",
    re.IGNORECASE,
)
# Contextual 4-digit year: in 2026, since 1998, by 2030
_YEAR_CTX_RE = re.compile(
    r"\b(in|since|from|until|by|before|after|during|around|circa|year)\s+(1[1-9]\d{2}|20\d{2})\b",
    re.IGNORECASE,
)
# Plain numbers (integers, decimals, leading-zero or 7+ digit strings)
_PLAIN_NUM_RE = re.compile(
    r"(?<![A-Za-z0-9_.\-])(-)?(\d+(?:,\d{3})*(?:\.\d+)?)(?![A-Za-z0-9_])"
)


def module_sha256() -> str:
    """Return the exact SHA-256 hex digest of this normalizer module file."""
    return hashlib.sha256(Path(__file__).read_bytes()).hexdigest()


def _normalize_unicode(text: str) -> str:
    text = unicodedata.normalize("NFKC", text)
    text = (
        text.replace("\u2019", "'")
        .replace("\u2018", "'")
        .replace("\u201c", '"')
        .replace("\u201d", '"')
        .replace("\u2026", "...")
        .replace("\u00a0", " ")
    )
    # Convert em/en dashes used as conversational pauses into clean comma pauses.
    text = re.sub(r"\s*[\u2014\u2013]\s*", ", ", text)
    return text


def _below_1000(n: int) -> str:
    if n < 20:
        return _ONES[n]
    if n < 100:
        tens, ones = divmod(n, 10)
        return _TENS[tens] if ones == 0 else f"{_TENS[tens]}-{_ONES[ones]}"
    hundreds, rest = divmod(n, 100)
    prefix = f"{_ONES[hundreds]} hundred"
    return prefix if rest == 0 else f"{prefix} {_below_1000(rest)}"


def cardinal(n: int) -> str:
    """Spoken English cardinal for 0 <= n < 10**12 (hyphenated 21..99)."""
    if n < 0:
        return f"minus {cardinal(-n)}"
    if n < 1000:
        return _below_1000(n)
    parts: list[str] = []
    rem = n
    for value, name in _SCALES:
        chunk, rem = divmod(rem, value)
        if chunk:
            parts.append(f"{_below_1000(chunk)} {name}")
    if rem:
        parts.append(_below_1000(rem))
    return " ".join(parts)


def ordinal(n: int) -> str:
    """Spoken English ordinal for n >= 1 (e.g. 21 -> 'twenty-first', 25 -> 'twenty-fifth')."""
    if n <= 0:
        return cardinal(n)
    words = cardinal(n)
    if "-" in words:
        head, last = words.rsplit("-", 1)
        sep = "-"
    elif " " in words:
        head, last = words.rsplit(" ", 1)
        sep = " "
    else:
        head, last, sep = "", words, ""
    if last in _ORDINAL_IRREGULAR:
        ord_last = _ORDINAL_IRREGULAR[last]
    elif last.endswith("y"):
        ord_last = last[:-1] + "ieth"
    else:
        ord_last = last + "th"
    return f"{head}{sep}{ord_last}" if head else ord_last


def digits(raw: str) -> str:
    """Read every digit character individually ('0412' -> 'zero four one two')."""
    return " ".join(_ONES[int(ch)] for ch in raw if ch.isdigit())


def decimal_str(raw: str, *, negative: bool = False) -> str:
    """Read a decimal or integer string ('3.14' -> 'three point one four')."""
    clean = raw.replace(",", "")
    prefix = "minus " if negative else ""
    if "." in clean:
        int_part, frac_part = clean.split(".", 1)
        int_words = cardinal(int(int_part)) if int_part else "zero"
        frac_words = digits(frac_part)
        return f"{prefix}{int_words} point {frac_words}"
    if (len(clean) > 1 and clean.startswith("0")) or ("," not in raw and len(clean) >= 7):
        return f"{prefix}{digits(clean)}"
    return f"{prefix}{cardinal(int(clean))}"


def year(y: int) -> str:
    """Spoken English calendar year (1998 -> 'nineteen ninety-eight', 2026 -> 'twenty twenty-six')."""
    if 2000 <= y <= 2009:
        return "two thousand" if y == 2000 else f"two thousand {_ONES[y - 2000]}"
    if 1100 <= y <= 2099:
        hi, lo = divmod(y, 100)
        if lo == 0:
            return f"{cardinal(hi)} hundred"
        if lo < 10:
            return f"{cardinal(hi)} oh {_ONES[lo]}"
        return f"{cardinal(hi)} {cardinal(lo)}"
    return cardinal(y)


def _format_currency(unit_key: str, int_str: str, frac_str: str | None) -> str:
    sg_major, pl_major, sg_minor, pl_minor = _CURRENCY_UNITS[unit_key.lower()]
    major = int(int_str.replace(",", ""))
    minor = 0
    if frac_str is not None:
        minor = int(frac_str.ljust(2, "0")[:2])
    if major == 0 and minor > 0:
        return f"{cardinal(minor)} {sg_minor if minor == 1 else pl_minor}"
    major_phrase = f"{cardinal(major)} {sg_major if major == 1 else pl_major}"
    if minor == 0:
        return major_phrase
    minor_phrase = f"{cardinal(minor)} {sg_minor if minor == 1 else pl_minor}"
    return f"{major_phrase} and {minor_phrase}"


def _verbalize(text: str) -> str:
    # 1. Clock times
    def _rep_time(m: re.Match[str]) -> str:
        h, minute = int(m.group(1)), int(m.group(2))
        mer = m.group(3)
        if h > 23 or minute > 59:
            return m.group(0)
        mer_out = ""
        if mer:
            mer_out = " AM" if mer.lower().startswith("a") else " PM"
        if h == 0:
            h12 = 12
        elif h > 12:
            h12 = h - 12
        else:
            h12 = h
        h_words = cardinal(h12)
        if minute == 0:
            return f"{h_words}{mer_out}" if mer_out else f"{h_words} o'clock"
        if minute < 10:
            return f"{h_words} oh {_ONES[minute]}{mer_out}"
        return f"{h_words} {cardinal(minute)}{mer_out}"

    text = _TIME_RE.sub(_rep_time, text)

    # 2. Currency with scale shorthand ($2.5M, $2.5 million)
    def _rep_curr_scale(m: re.Match[str]) -> str:
        sym, num_raw, scale_raw = m.group(1), m.group(2), m.group(3).lower()
        scale_word = _SCALE_ABBREV.get(scale_raw, scale_raw)
        _, pl_major, _, _ = _CURRENCY_UNITS[sym]
        return f"{decimal_str(num_raw)} {scale_word} {pl_major}"

    text = _CURRENCY_SCALE_RE.sub(_rep_curr_scale, text)

    # 3. Prefix and suffix currency ($24.50, £5.50, €12.99, 25 USD)
    text = _CURRENCY_PREFIX_RE.sub(
        lambda m: _format_currency(m.group(1), m.group(2), m.group(3)), text
    )
    text = _CURRENCY_SUFFIX_RE.sub(
        lambda m: _format_currency(m.group(3), m.group(1), m.group(2)), text
    )

    # 4. Percentages
    text = _PERCENT_RE.sub(
        lambda m: f"{decimal_str(m.group(2), negative=bool(m.group(1)))} percent", text
    )

    # 5. Written month dates (MDY and DMY)
    def _rep_mdy(m: re.Match[str]) -> str:
        month = _MONTH_MAP[m.group(1).lower()]
        day = int(m.group(2))
        if not (1 <= day <= 31):
            return m.group(0)
        yr = m.group(3)
        if yr:
            return f"{month} {ordinal(day)}, {year(int(yr))}"
        return f"{month} {ordinal(day)}"

    def _rep_dmy(m: re.Match[str]) -> str:
        day = int(m.group(1))
        month = _MONTH_MAP[m.group(2).lower()]
        if not (1 <= day <= 31):
            return m.group(0)
        yr = m.group(3)
        if yr:
            return f"the {ordinal(day)} of {month}, {year(int(yr))}"
        return f"the {ordinal(day)} of {month}"

    text = _DATE_MDY_RE.sub(_rep_mdy, text)
    text = _DATE_DMY_RE.sub(_rep_dmy, text)

    # 6. Explicit ordinals (1st, 2nd, 23rd)
    text = _ORDINAL_RE.sub(lambda m: ordinal(int(m.group(1).replace(",", ""))), text)

    # 7. Hyphenated digit runs (4-8-2-1, 555-0199)
    text = _HYPHEN_DIGITS_RE.sub(lambda m: digits(m.group(1)), text)

    # 8. Explicit code/order prefix + 3..6 digits ("order 7749" -> "order seven seven four nine")
    text = _ID_CODE_RE.sub(lambda m: f"{m.group(1)} {digits(m.group(2))}", text)

    # 9. Contextual 4-digit years ("in 2026" -> "in twenty twenty-six")
    text = _YEAR_CTX_RE.sub(lambda m: f"{m.group(1)} {year(int(m.group(2)))}", text)

    # 10. Plain decimals and integers
    def _rep_plain(m: re.Match[str]) -> str:
        neg = bool(m.group(1))
        raw = m.group(2)
        if len(raw.replace(",", "").split(".")[0]) > 12:
            return ("minus " if neg else "") + digits(raw)
        return decimal_str(raw, negative=neg)

    text = _PLAIN_NUM_RE.sub(_rep_plain, text)

    # Normalize bare a.m. / p.m. when written after spoken hours ("three p.m." -> "three PM")
    text = re.sub(r"\ba\.m\.(?!\w)", "AM", text, flags=re.IGNORECASE)
    text = re.sub(r"\bp\.m\.(?!\w)", "PM", text, flags=re.IGNORECASE)
    return text


def spoken(text: str) -> str:
    """Return the spoken English form of ``text`` preserving casing, contractions, and punctuation."""
    text = _normalize_unicode(text)
    text = _verbalize(text)
    return " ".join(text.split())


def review_reasons(text: str) -> list[str]:
    """Report why a written English transcript may not unambiguously match what was spoken."""
    norm = _normalize_unicode(text)
    reasons: list[str] = []
    if _ALPHANUM_CODE_RE.search(norm):
        reasons.append("alphanumeric_code")
    if re.search(r"\d", norm):
        reasons.append("digits")
    if _AMBIGUOUS_CURRENCY_RE.search(norm):
        reasons.append("ambiguous_currency")
    if _AMBIGUOUS_SYMBOL_RE.search(norm):
        reasons.append("ambiguous_symbol")
    if _TRANSCRIPTION_TAGS_RE.search(norm):
        reasons.append("transcription_tag")
    if "[[" in norm:
        reasons.append("marked_other_audio")
    if _AMBIGUOUS_ABBREV_RE.search(norm):
        reasons.append("ambiguous_abbreviation")
    return reasons


def score(text: str) -> str:
    """Return listener-invariant English scoring text for WER/CER (apply identically to ref and hyp)."""
    stripped = _TRANSCRIPTION_TAGS_RE.sub(" ", _normalize_unicode(text))
    text = spoken(stripped).casefold()
    # Fold letter-to-letter hyphens ("twenty-four" == "twenty four", "check-in" == "check in")
    text = re.sub(r"(?<=[a-z])-(?=[a-z])", " ", text)
    # Keep internal contraction apostrophes ("i'm", "don't", "o'clock") and drop all other punctuation
    chars: list[str] = []
    n = len(text)
    for i, ch in enumerate(text):
        if ch.isalnum():
            chars.append(ch)
        elif ch == "'" and 0 < i < n - 1 and text[i - 1].isalpha() and text[i + 1].isalpha():
            chars.append(ch)
        else:
            chars.append(" ")
    folded = " ".join("".join(chars).split())
    # Normalize "ok" -> "okay" (identical pronunciation)
    folded = re.sub(r"\bok\b", "okay", folded)
    return folded
