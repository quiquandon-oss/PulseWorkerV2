"""Row validation against a scope schema.

Rules:
- A value is never guessed, filled or coerced across meaning. A row with a bad required value is rejected and the reason
  is recorded. Rejected rows stay in the report; they are not deleted from the source copy.
- Duplicates (same schema key) are reported with their row indexes. They are never removed.
- Columns missing from the input and extra columns not in the schema are reported. Extra columns are not normalised.
- Every change of representation (for example epoch ms -> ISO UTC) is listed in `transformations`.
"""
import json
import math

from .schemas import DIRECTIONS, SCOPES
from .timeutil import TimestampError, parse_utc


class FieldError(ValueError):
    def __init__(self, field, kind, value):
        super().__init__(f"{field}: {kind} ({value!r})")
        self.field = field
        self.kind = kind
        self.value = value


def _is_empty(v):
    return v is None or (isinstance(v, str) and v.strip() == "")


def _coerce(field, ftype, value, ts_unit):
    if ftype == "str":
        if not isinstance(value, (str, int)) or isinstance(value, bool):
            raise FieldError(field, "malformed", value)
        return str(value)
    if ftype == "int":
        if isinstance(value, bool):
            raise FieldError(field, "malformed", value)
        if isinstance(value, int):
            return value
        if isinstance(value, float) and value.is_integer():
            return int(value)
        if isinstance(value, str) and value.strip().lstrip("-").isdigit():
            return int(value.strip())
        raise FieldError(field, "malformed", value)
    if ftype == "float":
        if isinstance(value, bool):
            raise FieldError(field, "malformed", value)
        try:
            f = float(value)
        except (TypeError, ValueError):
            raise FieldError(field, "malformed", value) from None
        if not math.isfinite(f):
            raise FieldError(field, "non_finite", value)
        return f
    if ftype == "ts":
        try:
            iso, _ms = parse_utc(value, ts_unit or "iso")
        except TimestampError as e:
            raise FieldError(field, f"timestamp_{e.kind}", value) from None
        return iso
    if ftype == "dir":
        if value not in DIRECTIONS:
            raise FieldError(field, "malformed", value)
        return value
    if ftype.startswith("enum:"):
        allowed = ftype[5:].split("|")
        if value not in allowed:
            raise FieldError(field, "not_in_enum", value)
        return value
    if ftype == "json":
        if not isinstance(value, str):
            raise FieldError(field, "malformed", value)
        try:
            json.loads(value)
        except ValueError:
            raise FieldError(field, "malformed_json", value) from None
        return value
    raise ValueError(f"unknown field type {ftype!r}")


def validate_rows(scope, rows, columns=None, ts_units=None):
    """Validate raw rows (list of dicts) for one scope.

    columns: the input's column list (header). Defaults to the union of row keys in first-seen order.
    ts_units: {field: 'epoch_ms' | 'iso'} for timestamp fields; default 'iso'.
    Returns a dict: accepted (normalised rows, each with _row_index), rejected, missing_columns, extra_columns,
    duplicates, transformations, counts.
    """
    spec = SCOPES[scope]
    fields = spec["fields"]
    ts_units = ts_units or {}
    if columns is None:
        columns = []
        for r in rows:
            for k in r:
                if k not in columns:
                    columns.append(k)
    missing_columns = [f for f, (_t, req) in fields.items() if req and f not in columns]
    absent_optional = [f for f, (_t, req) in fields.items() if not req and f not in columns]
    extra_columns = [c for c in columns if c not in fields]

    accepted, rejected = [], []
    for i, raw in enumerate(rows):
        out, reasons = {"_row_index": i}, []
        for f, (ftype, req) in fields.items():
            v = raw.get(f)
            if _is_empty(v):
                if req:
                    reasons.append({"field": f, "kind": "missing_required"})
                out[f] = None
                continue
            try:
                out[f] = _coerce(f, ftype, v, ts_units.get(f))
            except FieldError as e:
                reasons.append({"field": e.field, "kind": e.kind, "value": str(e.value)})
        if reasons:
            rejected.append({"row_index": i, "reasons": reasons})
        else:
            accepted.append(out)

    seen = {}
    for r in accepted:
        k = tuple(r.get(f) for f in spec["key"])
        seen.setdefault(k, []).append(r["_row_index"])
    duplicates = [{"key": dict(zip(spec["key"], k)), "row_indexes": idx} for k, idx in seen.items() if len(idx) > 1]
    duplicates.sort(key=lambda d: d["row_indexes"][0])

    transformations = []
    for f, unit in sorted(ts_units.items()):
        if f in fields and fields[f][0] == "ts" and unit == "epoch_ms":
            transformations.append({"field": f, "from": "epoch_ms", "to": "iso8601_utc_ms"})
    if extra_columns:
        transformations.append({"field": "*", "from": "extra_columns", "to": "not_normalised", "columns": extra_columns})

    return {
        "scope": scope,
        "accepted": accepted,
        "rejected": rejected,
        "missing_columns": missing_columns,
        "absent_optional_columns": absent_optional,
        "extra_columns": extra_columns,
        "duplicates": duplicates,
        "transformations": transformations,
        "counts": {
            "input_rows": len(rows),
            "accepted": len(accepted),
            "rejected": len(rejected),
            "duplicate_groups": len(duplicates),
            "rows_in_duplicate_groups": sum(len(d["row_indexes"]) for d in duplicates),
        },
    }
