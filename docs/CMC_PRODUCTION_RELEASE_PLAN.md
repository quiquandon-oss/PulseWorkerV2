# CMC integration: production release plan (prepared 2026-11-22; nothing executed)

Every step needs the owner's explicit go-ahead. Production gates (`production` environment with a required reviewer, `main` only) are
never bypassed. Production baseline at preparation time: deployment `7217a293-0288-4132-8a90-e4ae36891acb`, version
`0b6f9da2-830e-4bf3-8443-b5c87b26443d`, commit `ec0a62e` (PR #204, deployed 19:19:55 UTC by the owner's own release), `/api/cmc/*` = 404,
no `CMC_API_KEY`, D1 72 tables / 80 indexes / 6 triggers / 1 view / 0 `cmc*`.

## Pre-conditions (verified)

| Item | Status |
|---|---|
| CI on final heads | backend `86ffd09` run 45059367839 success; frontend `970ed90` run 45059366736 success |
| PR #202 merged onto current `main` (`ec0a62e`) | clean merge; 84 files / 1,891 tests pass locally |
| Staging | all five routes, attribution, allowlist, raw-data protection, caches, stale/outage, disabled, missing key, **invalid key**, **failed ledger write** + recovery: PASS (`docs/cmc-evidence/staging/`) |
| Production runs with CMC disabled and no secret | yes: `CMC_ENABLED = "0"` and no key each disable it independently (`cmcConfig`); disabled routes answer from configuration only, with no D1 read and no CMC request (test "disabled (production)"); `scheduled()` never reaches `cmc/` (governance test); a deploy needs no secret (wrangler deploys secrets separately) |
| Credential used by production workflows | `secrets.CLOUDFLARE_API_TOKEN` (`deploy.yml`, `apply-production-migration.yml`): **inferred** repository-level (also used by jobs without an environment); a `production`-environment copy would override it there. Permissions **not verifiable** from here (see the end of this document) |

## Step 1: merge and deploy with CMC disabled

1. Mark PulseWorkerV2 #202 ready for review; merge into `main` (squash or merge commit, the owner's usual choice).
2. `deploy.yml` starts (paths `worker.js`, `wrangler.toml`, `cmc/**` changed): `test` → `approval-gate` → **owner approves** the
   `production` deployment.
3. Verify (read-only):
   - Cloudflare: a new production deployment whose `GIT_COMMIT_SHA` = the merge commit; bindings include `CMC_RATE_LIMITER` /
     `CMC_GLOBAL_RATE_LIMITER` (namespaces 7311/7312) and `CMC_ENABLED = "0"`.
   - `GET https://pulseworker-v2.quiquandon.workers.dev/` 200; existing routes unchanged (`/predict`, `/api/sentiment-v2/status`,
     `/api/ops/health` 200, same shape).
   - `GET /api/cmc/status` → 200 `{"health":"DISABLED","config":{"enabled":false,"reason":"switched off (CMC_ENABLED = \"0\")"}}`;
     the other four `/api/cmc/*` routes → 200 `{"state":"disabled"}`.
   - The next hourly tick and the 07:00/GLM runs behave as before (`/api/ops/health`).
   - **Rollback:** revert the merge commit on `main` → `deploy.yml` → approve (or redeploy the previous version in Cloudflare).
   - Risk: if the account refused the production `[[ratelimits]]` namespaces, the deploy fails and production keeps its current version
     (staging proves the binding type is accepted on this account).

## Step 2: production migration 0034 (still disabled)

1. Actions → **Apply production D1 migration** → Run workflow from `main` → input `0034_cmc_market_intelligence.sql` → **owner approves**.
2. The workflow checks that the file is allow-listed and additive (5 expected `cmc_*` objects), takes evidence before (row counts of
   `predictions`, `glm_runs`), applies with `wrangler@3.114.0 d1 execute sentiment-history --remote --file` (the database is resolved through
   `wrangler.toml`), takes evidence after, and verifies the 5 objects exist and no preserved table lost rows. Its last step,
   `PRAGMA index_list(glm_decision_outcomes)`, is left over from 0033 and is harmless for 0034.
3. Verify (read-only): D1 shows the 3 tables + 2 indexes. `sqlite_master` then counts 75 tables / 84 index entries (80 + 2 named indexes
   + 2 primary-key autoindexes, as on staging), with triggers and views unchanged.
4. **Rollback:** `.ai/rollback/0034_cmc_market_intelligence.down.sql` (drops only the 3 `cmc_*` tables and 2 indexes). Run it only while
   CMC is disabled.

## Step 3: activation (owner + one-line PR)

1. **Owner:** Cloudflare dashboard → Workers & Pages → **pulseworker-v2** → Settings → Variables and Secrets → Add → Type **Secret**,
   name `CMC_API_KEY` → save. This does **not** enable anything while `CMC_ENABLED = "0"`. Note: saving a secret in the dashboard
   creates and deploys a new Worker version with the same code.
2. PR: `wrangler.toml` `CMC_ENABLED = "0"` → `"1"`, plus the production snapshot test (`tests/sv2-production-config.test.js`) and
   `tests/cmc-integration.test.js` (production stays "0" → "1"). CI green → merge → `deploy.yml` → **owner approves**.
3. Immediately after the deploy: the smoke test (step 4). Kill switch: one-line PR back to `"0"`, or delete the secret (disables at once,
   without a code deploy).

## Step 4: production smoke test (read-only; spends about 15 credits once)

```
node scripts/cmc-staging-e2e.mjs --base https://pulseworker-v2.quiquandon.workers.dev --out <dir>
```
Expected: the same 41 checks pass. **Adjust one check before use**: the script's first check expects the *production* `/api/cmc/status` to
be 404 (written for staging); against production that check must be skipped or inverted. Also verify:
- the CMC counter (`/v1/key/info`) delta equals the ledger `actual` delta (production D1 `cmc_credit_budget`);
- existing prediction, GLM and Sentiment V2 routes are unchanged; `/api/ops/health` is unchanged;
- no CMC call happens from `scheduled()` (the ledger only moves when the routes are viewed).

## Step 5: frontend

1. Mark CryptoPulseV2 #73 ready; merge → `Test` → GitHub Pages deploys (no manual gate on this repository).
2. Verify on https://quiquandon-oss.github.io/CryptoPulseV2/#market: live tiles, attribution ×7, no direct coinmarketcap.com request, other
   areas unchanged (`tests/e2e/cmc-staging-live.cjs` can be pointed at the production page by dropping `?api=staging`).
3. **Rollback:** revert the merge commit (Pages redeploys).

Merging #73 before step 3 would publish the area in its "disabled" state: harmless, but better done after activation.

## Unverified credential permissions (owner to check in the Cloudflare dashboard)

- The scope of the token behind `secrets.CLOUDFLARE_API_TOKEN` (account-wide vs. restricted), its permission groups, expiry and last use.
- Whether a `production`-environment copy overrides the repository secret for the gated jobs.
- Minimum needed by the commands above: **Workers Scripts: Edit** and **D1: Edit** on account `f58e761f…`. Whether the AI, observability
  and rate-limit bindings need more is not verifiable from here: compare with the current working token's permission list.
