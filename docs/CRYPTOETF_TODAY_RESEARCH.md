# CryptoETF.today research-only adapter

## Purpose and boundary

PulseWorkerV2 exposes an owner-only research endpoint for US spot crypto ETF flow evidence from CryptoETF.today. It is an independent challenger data source. It does not replace SoSoValue, alter the existing `etfflows` source, write to D1, run on a schedule, change source weights, or affect predictions, selection, calibration or served forecasts.

The Free plan is limited to personal, research, educational and other non-commercial use and requires visible attribution. Builder permits business use in internal dashboards/research/tools and public display of data with a visible CryptoETF.today link. Commercial is required to display the data to users or clients in your own product, app, terminal, report or media site. Enterprise is required for redistribution, resale or data feeds. No plan except Enterprise permits redistribution as a dataset/feed/API or a competing data service. Therefore this route remains owner-only under Free. Before any CryptoPulse public product uses ETF data or derived predictions, obtain the appropriate Commercial permission or written confirmation from the provider.

## Coverage

The asset universe is discovered at runtime from `GET /v1/tickers`; the code does not freeze the count. The currently documented 17 symbols are:

`BTC ETH SOL XRP HYP DOGE LINK AVAX HBAR LTC BNB DOT SUI NEAR TRX ZEC INJ`

BTC and ETH are mandatory. Other assets remain optional context and missing values are surfaced as missing, never imputed as zero. The provider symbol HYP is mapped to the project display symbol HYPE while preserving the original symbol.

The endpoint retrieves:
- `/tickers`: authoritative live asset directory.
- `/flows/summary`: latest published net-flow observation per asset (observation dates can differ; zero is a valid reported value; null date/value means no valid observation is currently published).
- `/analytics/weekly`: seven-calendar-day net flow and breadth statistics for all assets.
- `/funds`: all listed funds and their current AUM, fees, holdings and staking metadata, including yield basis, reward treatment, providers and filing URL.
- Optional `/flows/{asset}/funds`: up to 30 days of fund-by-fund flows for one selected asset per request. No 17-asset fan-out is performed.

## Usage

Route: `GET /api/research/cryptoetf`

Owner authorization: `Authorization: Bearer <OPS_ADMIN_TOKEN or STAGE7_ADMIN_TOKEN>`.

Optional query: `?asset=BTC` to add fund-level flow history for one provider-supported asset. HYPE is accepted as an alias for HYP.

Provider credential: create a key in the CryptoETF.today developer console and configure it as the server-side Worker secret `CRYPTOETF_API_KEY`. Never place the key in source code, frontend code, URLs, logs or responses.

## Data semantics and safeguards

- Flows are signed USD millions, rounded by the provider to 0.1.
- Data is T+1 UTC and the newest day can be revised later the same day.
- The summary endpoint returns the latest published net flow per asset; dates can differ. A zero is a valid reported net flow. A null date/value means no valid observation is currently published. It is not a daily zero-filled time series.
- In the per-asset daily series, BTC/ETH/SOL/XRP/HYP use zero for weekends and unpublished days. Do not confuse those series conventions with `/flows/summary`, where zero is a valid reported value.
- In fund-level series, null means the fund has not reported that day's figure; null remains null.
- Provider response timestamps, per-asset latest non-zero observation dates and weekly window boundaries are returned. The response-generation age is flagged; a per-asset date can legitimately be older because the endpoint reports the latest non-zero day, not a daily zero.
- Four bounded bulk requests are used for the all-assets view. The optional fund history adds one request for one selected asset.
- Each request has an 8-second timeout and a 2 MB response cap. No automatic retries are attempted. Provider 401/429, malformed data, invalid timestamps, or missing BTC/ETH observations fail closed; stale response-generation age is explicitly flagged.
- The response is `private, no-store`, contains no API key and is not a generic provider proxy.

## Activation checklist

1. Confirm the use remains internal and non-commercial under the Free plan.
2. Add `CRYPTOETF_API_KEY` as a Worker secret using the normal owner-controlled secret-management process.
3. Call the endpoint with the existing Worker owner bearer token.
4. Verify BTC and ETH have valid observations, inspect optional missing assets, provider update time, weekly window and fund directory.
5. Keep it research-only. Any production-model influence, public display, business use, persistence or scheduling requires a separate scope and permission review.
