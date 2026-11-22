# CMC integration: production safety audit (2026-11-22)

Independent re-check of production after all staging work. Every line is a read-only observation (Cloudflare API GET/`SELECT`, public
HTTP GET). Raw output: `docs/cmc-evidence/staging/baseline-17-23Z-before-staging-deploy.txt`, `baseline-17-33Z.txt`,
`final-state-17-52Z.txt`.

| Check | Baseline | Final (17:52:30 UTC) | Result |
|---|---|---|---|
| Production Worker `pulseworker-v2`: active deployment | `dfc7a14d-93f2-405e-9535-98eff60a819c` (17:14:41, source wrangler) | `dfc7a14d-93f2-405e-9535-98eff60a819c` | **PASS: unchanged** |
| Production version | `b92f722a-7439-405e-bb44-40bcfb64b7aa` | `b92f722a-7439-405e-bb44-40bcfb64b7aa` | **PASS: unchanged** |
| Production secrets (names) | EVENT_DETECTION_ENABLED, EVENT_RUN_TOKEN, EVENT_SEC_USER_AGENT, GEMINI_API_KEY, RESEARCH_DISPATCH_TOKEN, STAGE7_ADMIN_TOKEN | identical | **PASS: no CMC_API_KEY** |
| Production `CMC_ENABLED` | `"0"` in `wrangler.toml` (branch); the deployed production code predates the CMC module | routes absent (404) | **PASS** |
| Production `/api/cmc/{status,market,history,assets,context}` | 404 `not_found` | 404 `not_found` (all five) | **PASS** |
| Production `/` health | 200 | 200 | PASS |
| Production D1 `sentiment-history`: schema fingerprint | 72 tables, 80 indexes, 6 triggers, 1 view | 72 / 80 / 6 / 1 | **PASS: unchanged** |
| Production D1: `cmc*` objects | 0 | 0 | **PASS** |
| Production GitHub Pages: CMC code in `index.html` | 0 matches | 0 matches | **PASS** |
| PR #202 / #73 merged | no (draft) | no (draft) | **PASS** |
| Production deploy workflow runs triggered by this work | — | none (no push to `main`) | **PASS** |
| Prediction / selection / calibration / GLM / Sentiment V2 code changed by the PRs | — | no file under `glm/`, `sentiment-v2/`, `technical/`, `comparison/` changed; `worker.js` changes = 1 import + 1 route dispatch | **PASS** |

Re-checked again at **18:07:36 UTC**, after the last staging deploy: deployment, version, secret names, D1 fingerprint and the five 404s are identical (`final-state-18-07Z.txt`).

Closeout re-check at **18:13:47 UTC**: identical again: deployment `dfc7a14d…` / version `b92f722a…`, no `CMC_API_KEY` among the production secret names, D1 72 tables / 80 indexes / 6 triggers / 1 view with 0 `cmc*` objects, and all five `/api/cmc/*` routes return 404 (`closeout-18-13Z.txt`).

**Token status at closeout:** the account-wide staging token is still **active** (not revoked). Owner action required.

Notes:
- The production deployment `dfc7a14d` at 17:14:41 UTC predates this staging work (first staging deploy 17:25:54) and comes from `main`'s
  own release process, not from these PRs.
- **Risk:** the Cloudflare token used for staging is account-wide (Workers Scripts Write and D1 Write apply to production too). Every
  command in this work named staging resources only, and the deploy script refuses production identifiers. **Recommendation: revoke or roll
  the token** now that staging is verified, and issue a new one only for the next deployment.
- `deploy.yml` now also lists `cmc/**` in its path filter (branch only). This takes effect only after a merge.
