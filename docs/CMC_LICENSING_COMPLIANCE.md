# CMC integration: licensing and compliance record (2026-11-22)

**Owner decision (2026-11-22):** the intended use is GREEN under CoinMarketCap's published API licensing framework, subject to the
checks below. No paid plan or separate licence is bought for displaying CMC-derived research indicators. This record is not legal advice.

## 1. Intended use and audience

CryptoPulseV2 is a **personal cryptocurrency market research and intelligence application**: one product (CryptoPulseV2 dashboard on
GitHub Pages + its PulseWorkerV2 Cloudflare Worker). Audience: **personal, non-commercial research users** (the owner, and hackathon judges
viewing the demo). It is not an exchange, trading service, paid data feed, data-redistribution service or resale of CMC data.
CMC data is used for dashboard visualisation, derived indicators, descriptive intelligence, internal caching and a hackathon demonstration.

## 2. Terms read (verbatim extracts, retrieved 2026-11-22 with a rendering browser)

**CMC API Commercial Terms of Use**, https://pro.coinmarketcap.com/user-agreement-commercial/
- Scope: *"INTENDED FOR Publisher or Developer of no more than one website, domain, subdomain or software application"*.
- Users: *"Your Product needs to be intended for and used by non-commercial users for their personal use."* Licence to *"use, reproduce,
  display, adapt, perform and store the Content solely on Your Product provided solely to end users … utilizing Your Product for their own
  personal, non-commercial purposes"*.
- Caching and distribution: *"you may … (b) temporarily store the Content to the extent necessary in order to make the Content available via
  Your Product, and (c) only distribute the Content as part of Your Product but not on a standalone basis."*
- Scale: *"if Your Product has more than 100,000 unique monthly visitors or users … you may be required to upgrade to an Enterprise Use License."*
- Attribution: *"Your Product shall prominently provide attribution to CoinMarketCap as follows: "Data provided by CoinMarketCap.com" and shall
  include a hyperlink to such website."*
- Endorsement and marks: no content that may create *"the false impression that you, Your Product … is associated with, sponsored by or
  otherwise endorsed by CMC"*; no use of CMC trademarks or logos except as permitted.

**CMC API Personal Terms of Use**, https://pro.coinmarketcap.com/user-agreement-personal/: *"The Service is strictly for your personal use"*;
caching only for personal use; no publishing or display to others. This is the restrictive agreement. CryptoPulseV2 is treated under the
Commercial Terms (registered API product, Basic plan labelled "Commercial use").

**API pricing**, https://coinmarketcap.com/api/pricing/: Basic (free): 15,000 credits/month, 50 requests/minute, "Commercial use"; Startup:
450K credits/month. Licence note: *"you may not redistribute or resell it as a standalone service, whether through your own API or as part of
a data distribution product. The data must remain an integrated component of a larger product offering."*

## 3. Account plan and entitlement

| Check | Result | Evidence |
|---|---|---|
| Actual plan limits of the key in use | **VERIFIED: Basic limits.** 15,000 credits/month, 50/min, reset 2026-12-01 | `/v1/key/info` 2026-11-22 18:46 UTC (0 credits) |
| Hackathon Startup-tier upgrade (18 Nov–9 Dec) | **NOT APPLIED to this key.** Startup = 450K/month; the key reports 15,000 | same call; hackathon page: *"Your account is upgraded to the free Startup tier for the hackathon period, on your own existing API key"* |
| Account email used for DoraHacks registration | **NOT VERIFIED.** The API does not expose the account email; the hackathon form must use the CoinMarketCap account email | hackathon page, "How to get free Startup-tier API" |
| Monthly allocation and use | 15,000; **108 used** this month (0.72 %) | `CMC_CREDIT_USAGE_REPORT.md` |
| Endpoint access | Every endpoint used works on this key; `trending/gainers-losers` refused (403/1006, plan) and not used | audit §2, staging E2E |
| One product | **YES.** One application (dashboard + its own Worker backend) | architecture |
| ≤ 100,000 unique monthly users | **YES.** Personal research app; the integration is not public in production yet | — |

Entitlement is sufficient for the integration as built (it runs within Basic limits by design). **The missing Startup upgrade is not a licence
blocker**, but the owner should register for the hackathon with the CoinMarketCap account email, or check the registration.

## 4. Controls in the code (verified by tests and on deployed staging)

| Term | Control | Evidence |
|---|---|---|
| Attribution, prominent, with link | "Data provided by CoinMarketCap.com" linked to https://coinmarketcap.com in the page header and on all 6 CMC sections (7 links), visible on phone, tablet and desktop; also in every API response | CryptoPulseV2 tests (units, smoke 49/49), live staging check |
| No implied endorsement; no logo | Visible statement "not affiliated with, sponsored by or endorsed by CoinMarketCap"; no CMC logo, brand asset or CMC-hosted image (asset metadata and logos are not even requested: removed 2026-11-22 as unused) | same |
| Integrated, not standalone | Public routes publish derived, application-level fields only: no raw CMC envelope, listing objects or unused fields; top-100 reduced to indicators and 5 + 5 movers; no export or download route | backend test "no raw CMC envelope or listing fields"; staging scan of all route bodies |
| Storage only as necessary | Normalised snapshots of displayed fields only (unused fields removed 2026-11-22); 30-day retention with bounded prune; used as the application cache and as-of provenance | migration 0034, `cmc/store.js` |
| Key protection | Worker secret only (staging: set by the owner; production: none yet); never in code, frontend, Git history, logs, screenshots or docs; key sent **only** to `https://pro-api.coinmarketcap.com` (strict allowlist checked before the key is attached) | allowlist tests; deployed-staging check (look-alike host → disabled) |
| Fair use of the API | Atomic credit ceilings (300/day, 9,000/month), per-isolate throttle, 429 cooldown, TTL caches; Cloudflare rate limits on the public routes | `CMC_STAGING_E2E_RESULTS.md` |

## 5. Open items

- Hackathon Startup upgrade not applied (owner: register or check the registration with the CMC account email).
- Public routes stay callable by anyone (OD-06 access model). The owner accepts this as part of the integrated product; volume is limited by
  Cloudflare rate limits and the credit ceilings. It is not a standalone feed: derived fields only, attribution in every response.
