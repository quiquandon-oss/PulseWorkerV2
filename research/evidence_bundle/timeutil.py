"""Strict UTC timestamp parsing. Nothing is guessed: an ambiguous value is rejected, never coerced."""
import re
from datetime import datetime, timezone

# Epoch milliseconds accepted only inside 2000-01-01 .. 2100-01-01. A value outside it (for example epoch seconds)
# is ambiguous about its unit and is rejected.
MS_MIN = 946684800000
MS_MAX = 4102444800000

_ISO = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})?$")


class TimestampError(ValueError):
    """kind: missing | malformed | ambiguous | non_utc_offset."""

    def __init__(self, kind, value):
        super().__init__(f"{kind}: {value!r}")
        self.kind = kind
        self.value = value


def ms_to_iso(ms):
    dt = datetime.fromtimestamp(ms / 1000, tz=timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms % 1000:03d}Z"


def parse_utc(value, unit):
    """Return (iso_utc_string, epoch_ms). unit is 'epoch_ms' or 'iso'.

    Raises TimestampError. Empty / None is 'missing'; the caller decides whether missing is allowed.
    """
    if value is None or (isinstance(value, str) and value.strip() == ""):
        raise TimestampError("missing", value)
    if unit == "epoch_ms":
        if isinstance(value, bool):
            raise TimestampError("malformed", value)
        if isinstance(value, float):
            if not value.is_integer():
                raise TimestampError("malformed", value)
            value = int(value)
        if isinstance(value, str):
            s = value.strip()
            if not re.fullmatch(r"-?\d+", s):
                raise TimestampError("malformed", value)
            value = int(s)
        if not isinstance(value, int):
            raise TimestampError("malformed", value)
        if not (MS_MIN <= value < MS_MAX):
            raise TimestampError("ambiguous", value)
        return ms_to_iso(value), value
    if unit == "iso":
        if not isinstance(value, str) or not _ISO.match(value.strip()):
            raise TimestampError("malformed", value)
        s = value.strip()
        # RFC 3339: "-00:00" means "offset unknown", so it is ambiguous, not UTC.
        if not (s.endswith("Z") or s.endswith("+00:00")):
            if s.endswith("-00:00"):
                raise TimestampError("ambiguous", value)
            if re.search(r"[+-]\d{2}:\d{2}$", s):
                raise TimestampError("non_utc_offset", value)
            raise TimestampError("ambiguous", value)  # no zone designator
        try:
            dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        except ValueError:
            raise TimestampError("malformed", value) from None
        ms = int(round(dt.timestamp() * 1000))
        return ms_to_iso(ms), ms
    raise ValueError(f"unknown timestamp unit {unit!r}")
