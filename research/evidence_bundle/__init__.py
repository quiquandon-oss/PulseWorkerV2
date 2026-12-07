"""QUI-13 evidence bundle: offline intake, normalisation and validation of research evidence.

Evidence plumbing only (QUI-13 section 7, owner decision 2026-12-07). It never connects to Cloudflare D1 or any
other production system, never dispatches workflows and never changes model behaviour, scoring or served values.
Inputs are files that already exist: repository research outputs, GitHub Actions run records, or owner-supplied
exports. Original bytes are kept unchanged; normalised derivatives are written separately.
"""

SCHEMA_VERSION = "qui13-evidence-1.0.0"
BUNDLE_FORMAT = "qui13-evidence-bundle-v1"
PROJECT = "CryptoPulseV2"
