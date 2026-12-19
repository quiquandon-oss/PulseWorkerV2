# CryptoPredict X raw-context API

This Worker exposes a narrow read-only interface for the approved raw provider exception. It is not a general PulseWorker API.

## Authentication

All routes require `Authorization: Bearer <dedicated consumer token>`.

- V1 secret name: `CPX_READ_TOKEN_V1`
- V2 secret name: `CPX_READ_TOKEN_V2`

Use a unique random token of at least 32 characters for each Worker. Do not reuse APP_SECRET, OPS_ADMIN_TOKEN, STAGE7_ADMIN_TOKEN, or any UI/session token. Never place tokens in URLs, source, Actions output, or logs.

## Routes

| Method | Route | V1 | V2 |
|---|---|---:|---:|
| GET | `/v1/context/health` | yes | yes |
| GET | `/v1/context/sources` | yes | yes |
| GET | `/v1/context/fred/series/{series}/observations?observation_start=YYYY-MM-DD&observation_end=YYYY-MM-DD` | DGS10, NASDAQCOM, SP500 | DGS2, DGS10 |
| GET | `/v1/context/coingecko/markets?ids=bitcoin,ethereum,solana,chainlink,hyperliquid&vs_currency=usd` | yes | no |
| GET | `/v1/context/coingecko/coins/{coin_id}/market-chart?vs_currency=usd&days=1|7|14|30` | yes | no |

The sources route lists the full inventoried source register, including sources that are disabled, private-only, restricted, metadata-only, or derived/excluded. Listing a source does not authorise its payload transfer.


## Source policy — applies to the complete V1 and V2 catalogues

This policy governs transfer of source data into CryptoPredict X. It applies to every inventoried non-sentiment source, whether or not that source currently has an API route. Each catalogue entry must retain source identity, family, raw/derived classification, policy disposition, cadence, freshness state, timestamp semantics, configuration state, availability, licence class and schema version.

**Sentiment is excluded from this CryptoPredict X transfer policy.** This does not disable or change existing sentiment collection or processing inside PulseWorker or PulseWorkerV2. Sentiment feeds and sentiment-derived outputs must not be exposed through these CryptoPredict X context APIs. Keep only the minimum catalogue marker needed to document that boundary.

For every other source, apply one explicit disposition:
- `raw_api_allowed`: raw provider payload may be relayed only when the exact endpoint, fields, access method, terms/licence, limits and timestamp semantics have been verified and the source is explicitly approved.
- `metadata_only`: catalogue/source identity metadata only; this does not permit transferring feed bodies, filings, transcripts or provider payloads.
- `private_only`: raw data and derived features remain in the designated private research repository; never copy raw rows to the public repository or public ledger.
- `disabled`: do not retrieve until the documented technical and governance blockers are resolved and the source is explicitly enabled.
- `excluded`: do not retrieve or redistribute into CryptoPredict X because of a project decision or rights restriction.
- `derived_excluded`: do not transfer processed scores, weights, classifications, regimes, summaries, model outputs, forecasts or learning products as source data.

A source being inventoried, publicly reachable, or technically accessible is not approval to ingest it. Do not broaden API routes or change a source's disposition without source-specific verification and the required owner approval. Preserve provider observation/publication time separately from retrieval time; never invent timestamps or convert a metadata-only source into a raw-data feed.

## Provider attribution and use limits

These context routes are intended for the owner's private, personal-use CryptoPredict X instance only. They are not a public data feed and must not be exposed as reusable API access, redistributed, sublicensed, resold or syndicated.

- **FRED:** preserve the provider's observation date and display the notice returned in `provenance.attribution_notice`: "This product uses the FRED® API but is not endorsed or certified by the Federal Reserve Bank of St. Louis." Link the application to the [FRED API Terms of Use](https://fred.stlouisfed.org/docs/api/terms_of_use.html). FRED series may have separate third-party rights; a series with a copyright/pre-approval notice must not be shared beyond personal use without permission.
- **CoinGecko (V1 only):** preserve `provenance.attribution_notice` and `attribution_url`. CoinGecko attribution is required when data is publicly displayed. The standard API terms do not grant redistribution or syndication rights; commercial use requires the applicable paid plan/licence. Do not make this private relay available to other users or expose reusable raw API data without the required agreement.

If the product's audience or use changes from the owner's private personal use, stop raw transfer until the relevant plan, rights, attribution placement and terms have been verified.

## Data boundary

Only raw FRED and CoinGecko provider responses are returned. The API does not read D1 and does not expose sentiment/composite scores, source weights, risk regime, GLM, event classifications, forecasts, learning outputs, CMC payloads, ETF rows, news full text, transcripts, or SoSoValue.

FRED observations preserve provider `date` and `value`, including `"."` missing markers. FRED is date-only; no intraday publication time is fabricated. CoinGecko market-chart arrays preserve provider millisecond timestamps. All envelopes include retrieval time separately from provider time semantics.

## Bounds and operational gates

- FRED series are allowlisted per Worker; date window is at most 400 days.
- CoinGecko IDs and periods are allowlisted.
- Upstream timeout: 15 seconds. Maximum response: 2 MiB.
- Responses are `no-store`; upstream error bodies are never returned.
- Upstream 429 is returned as 429 with Retry-After when supplied.
- Current 60/minute limit is per Worker isolate and is only a safety ceiling. A platform-level rate-limit control must be configured and verified before production deployment.
- No deployment or secret provisioning is included in this PR.
