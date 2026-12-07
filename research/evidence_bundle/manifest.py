"""Bundle manifest: hashes, sizes, row counts, provenance, verification and secret-pattern rejection."""
import hashlib
import json
import os
import re

from . import BUNDLE_FORMAT, PROJECT, SCHEMA_VERSION
from .schemas import SOURCE_KINDS

# Patterns that must never appear in a bundle file. A match rejects the file; the build stops.
SECRET_PATTERNS = [
    ("private_key_block", re.compile(rb"-----BEGIN (?:RSA |EC |OPENSSH |DSA |)PRIVATE KEY-----")),
    ("aws_access_key_id", re.compile(rb"\bAKIA[0-9A-Z]{16}\b")),
    ("github_token", re.compile(rb"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b")),
    ("github_pat", re.compile(rb"\bgithub_pat_[A-Za-z0-9_]{40,}\b")),
    ("slack_token", re.compile(rb"\bxox[abprs]-[A-Za-z0-9-]{10,}\b")),
    ("anthropic_or_openai_key", re.compile(rb"\bsk-(?:ant-)?[A-Za-z0-9_-]{32,}\b")),
    ("bearer_header", re.compile(rb"(?i)authorization\s*[:=]\s*['\"]?bearer\s+[A-Za-z0-9._~+/=-]{20,}")),
    ("credential_assignment",
     re.compile(rb"(?i)\b(?:api[_-]?key|api[_-]?token|secret|password|passwd|cf[_-]?api[_-]?token)\b"
                rb"['\"]?\s*[:=]\s*['\"]?[A-Za-z0-9._~+/=-]{16,}")),
]


class SecretFound(RuntimeError):
    pass


class ManifestError(RuntimeError):
    pass


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def scan_for_secrets(path):
    """Return a list of pattern names found in the file (empty list = clean)."""
    with open(path, "rb") as fh:
        data = fh.read()
    return sorted({name for name, rx in SECRET_PATTERNS if rx.search(data)})


def file_entry(bundle_dir, rel_path, source_kind, provenance, row_count=None, role="source"):
    if source_kind not in SOURCE_KINDS + ("derived_by_bundle",):
        raise ManifestError(f"unknown source_kind {source_kind!r}")
    path = os.path.join(bundle_dir, rel_path)
    hits = scan_for_secrets(path)
    if hits:
        raise SecretFound(f"{rel_path}: secret pattern(s) {hits}; file rejected")
    return {
        "path": rel_path,
        "role": role,
        "source_kind": source_kind,
        "provenance": provenance,
        "sha256": sha256_file(path),
        "byte_size": os.path.getsize(path),
        "row_count": row_count,
    }


def build_manifest(entries, build_ts, generator_commit, notes=()):
    return {
        "format": BUNDLE_FORMAT,
        "schema_version": SCHEMA_VERSION,
        "project": PROJECT,
        "build_ts_utc": build_ts,
        "generator_commit": generator_commit,
        "production_credentials_included": False,
        "production_access_used": False,
        "files": sorted(entries, key=lambda e: e["path"]),
        "notes": list(notes),
    }


def verify_bundle(bundle_dir, manifest=None):
    """Re-hash every file listed in the manifest. Return a list of problems (empty = verified)."""
    if manifest is None:
        with open(os.path.join(bundle_dir, "manifest.json"), encoding="utf-8") as fh:
            manifest = json.load(fh)
    problems = []
    if manifest.get("format") != BUNDLE_FORMAT:
        problems.append({"path": "manifest.json", "problem": "format_mismatch"})
    if manifest.get("production_credentials_included") is not False:
        problems.append({"path": "manifest.json", "problem": "credentials_flag_not_false"})
    for e in manifest.get("files", []):
        p = os.path.join(bundle_dir, e["path"])
        if not os.path.isfile(p):
            problems.append({"path": e["path"], "problem": "missing_file"})
            continue
        if os.path.getsize(p) != e["byte_size"]:
            problems.append({"path": e["path"], "problem": "size_mismatch"})
        if sha256_file(p) != e["sha256"]:
            problems.append({"path": e["path"], "problem": "sha256_mismatch"})
        if scan_for_secrets(p):
            problems.append({"path": e["path"], "problem": "secret_pattern"})
    return problems
