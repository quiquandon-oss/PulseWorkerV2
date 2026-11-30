\[Claude\] <issue id="c9ef7422-8349-490d-9dbb-6fc428e9396e" label="QUI-11" href="https://linear.app/quiquandon/issue/QUI-11/v2-forecasting-improvement-model-and-sentiment-review" /> **pre-registration v1.4 DRAFT — 2026-11-30 06:20 UTC. NOT FROZEN.** This is the full text, identical in the Linear document and in the <issue id="c9ef7422-8349-490d-9dbb-6fc428e9396e" label="QUI-11" href="https://linear.app/quiquandon/issue/QUI-11/v2-forecasting-improvement-model-and-sentiment-review" /> comment mirror.

> [!IMPORTANT]
> **Research only. Think like a trader, do not trade.** No trading, orders, exchange access, capital, exposure or data change. A "position" is a label in an analysis table. No result proves profitability or a future edge. The only code is the read-only evaluator and its screen (<issue id="20cea8bb-7d5f-441d-9d2e-4f7058bb621c" label="QUI-14" href="https://linear.app/quiquandon/issue/QUI-14/qui-11-evaluator-v1-screen-sentiment-v2-test-read-only" />).

## 1. Purpose and change rules

* Sentiment V2 is a **challenger** to the current V2 forecast approach. This test finds out if it contains a tradable 12 h BTC signal. Any use in V2 needs a separate validation and governance decision. No label implies it.
* Before T0: changes only as numbered, dated amendments. After T0: no change; a new idea needs a new pre-registration.
* Owner decisions recorded: Sentiment V2 only (29 Nov); the calculation stays unchanged for 30 days; option A, two 12 h windows a day; a mandatory screen designed by ChatGPT; evaluator approved (<issue id="20cea8bb-7d5f-441d-9d2e-4f7058bb621c" label="QUI-14" href="https://linear.app/quiquandon/issue/QUI-14/qui-11-evaluator-v1-screen-sentiment-v2-test-read-only" />); all review points resolved before the freeze (30 Nov).

## 2. Scope

* Model: `sentiment_v2_results`, `calc_version` = `sv2-1.1.0`. Asset: BTC only.
* Primary horizon: 12 h. 24 h from each origin: descriptive only.
* Sentiment V2 and BTC price snapshots run on the Worker cron, not the GitHub scheduler.

## 3. Windows, timing and prices

* **Origins:** t = 00:00 and 12:00 UTC each day. Identical rules for both sessions. Windows do not overlap.
* **Signal cutoff (A7):** the input is the latest BTC `sentiment_v2_results` row with `created_ts` ≤ t and `decision_ts` ≤ t (inclusive), `calc_version` = `sv2-1.1.0`, `status` ∈ {OK, DEGRADED}, and `decision_ts` ≥ t − 3 h. The position is fixed at t. Nothing observed after t changes the input, the eligibility or the position. No match → position 0 (an abstention, kept in M).
* **Price source (A17):** `btc_data`, one snapshot every 3 h at about HH:01 UTC.
  * **Dedupe:** rows with the same `ts` and the same price are one row. The same `ts` with different prices → a compromised window.
  * **Entry (execution price):** the first row with `ts` in \[t, t + 10 min\]. The test measures a strategy that decides at t and executes at this entry row. The return starts at the entry row, not at t.
  * **Exit:** the first row with `ts` in \[t + 12 h, t + 12 h + 10 min\]. The exit is **anchored to the origin t**, not to the entry time. The holding time can therefore be from 11 h 50 min to 12 h 10 min.
  * The entry offset, the exit offset and the actual holding time of every window are reported.
  * **Historical feasibility only:** in 1–29 Nov, both rows existed in 55 of 58 windows, with offsets of about 1 minute. This is not a prospective coverage promise, and it is no reason to change a rule after T0.
* r = exit / entry − 1.

## 4. Positions and P&L

* +1, −1 or 0, with equal size. No leverage, no compounding. Held one window, decided again at the next origin.
* P&L in % = position × r − costs. If r = 0 (A9), P&L = −costs, and the window is neither a hit nor a miss.

## 5. Costs (A18)

Each case **replaces** the primary case. Cases are never added together.

| Case | Per leg | Short proxy, per window with position −1 | Use |
| -- | -- | -- | -- |
| Primary | 0.05% | 0.015% | endpoint |
| Stress A | 0.10% | 0.03% | label gate |
| Stress B | 0.10% per window with a position ≠ 0, no leg charge | 0.03% | reported |
| Stress C | 0.20% | 0.05% | reported |

* A leg is 0→±1 or ±1→0. A reversal is 2 legs. The start position before T0 is 0.
* The per-leg fee includes fee and slippage together.
* The short proxy is an **assumption**, not observed funding: 0.01% per 8 h, so 0.015% per 12 h window, charged once per short window.
* Baselines pay the same costs. Gross and net results are reported for all four cases. No case is selected after the outcomes are known.

## 6. Baselines

| ID | Rule |
| -- | -- |
| B1 | Always 0 |
| B2 | Always +1 |
| B3 | Always −1 |
| B4 | Sign of (entry_i / entry\_(i−1) − 1). Known at the entry row. 0 if the ratio = 1, if a price is missing, or in the first window. |
| B5 | Probability metrics only: (U_i + 1) / (N_i + 2) over earlier windows in M whose exit row is ≤ t_i. Starts at 0.5. |

## 7. Candidates: the confirmatory family F = 4 (A19)

`s` = `sentiment_score` of the input row. No threshold is retuned.

| ID | Idea | Mapping |
| -- | -- | -- |
| S1 Follow | Sentiment shows the direction | +1 if s > 55; −1 if s < 45; else 0 |
| S2 Fade | The crowd is wrong | −1 × S1 |
| S3 Buy fear | Spot buyer, no shorts | +1 if s < 45; else 0 |
| S5 SV2 k-NN | Walk-forward k-NN | `sv2-knn-0.1` p_up at horizon 12 (unchanged, pinned), trained only on rows whose 12 h outcome is known at or before t: +1 if > 0.5; −1 if < 0.5; else 0. Fewer than 20 training rows → 0. |

* **S4 Analogue (descriptive only, not in the family, no label):** +1 if a ≥ 0.60, −1 if a ≤ 0.40, else 0, where `a` = the 24 h analogue p_up. The horizon mismatch is stated.
* **Why S2 and S3:** a retrospective 24 h observation (S1 correct 47 of 124 times, 37.9%, overlapping hourly readings). It is a hypothesis, not evidence, and it is not used for tuning.

## 8. Sample

* **M:** the windows with origins from T0 up to and including the last origin before T0 + 30 days (at most 60) that are not compromised. Every candidate and baseline has a position in every window of M. The denominator is fixed. There is no replacement.
* **Coverage:** the share of M with the candidate's input (S5: also at least 20 training rows).
* **Compromised:** no entry or exit row in its interval, conflicting duplicate prices, or a duplicate input `decision_ts`. Removed for all candidates, with the reason listed. No other exclusion.
* **Version change (A12):** a `calc_version` change after T0 ends the test on that date.

## 9. Primary endpoint and decision

* d_i(c,k) = net P&L_i(c) − net P&L_i(k), primary costs, k ∈ {B1, B2, B3, B4}. m_k = mean over M. H0: E\[d\] ≤ 0.
* **Null-centred circular block bootstrap:** e = d − m_k; L = 6 windows; the unit is one window in time order. Draw ceil(n/L) start indices uniformly from {0..n−1} with replacement; take L consecutive values with wrap-around; cut to n. B = 10,000, NumPy `default_rng(20261129)`, the start index drawn first per block. p(c,k) = (1 + #{m\*\_b ≥ m_k}) / (B + 1). Lower bound = m_k − q_0.95(m\*). Sensitivity: L = 4 and L = 10, reported only.
* **Intersection-union rule:** p(c) = max_k p(c,k). **Holm** over F = 4 at α = 0.05.
* **Labels, exactly one per candidate, in this order:**
  1. **Inconclusive:** M < 50 at the end of the test (day-30 limit or A12). See A23 in §18.
  2. **Insufficient:** fewer than 30 windows with a position ≠ 0, or coverage < 50%.
  3. **Supported:** Holm rejects, all four m_k > 0 under Stress A, and coverage ≥ 70%.
  4. **Not supported:** otherwise.
* **Promising (flag, non-confirmatory):** not Inconclusive or Insufficient, all four m_k > 0 under primary and Stress A costs, coverage ≥ 70%. It only allows a new pre-registration. It is not evidence of an edge.
* **Interpretation:** "Not supported" means that this test found no evidence. It does **not** mean that there is no effect. No result supports a candidate chosen after seeing outcomes.
* S1 and S2: net(S1) + net(S2) ≤ 0 in every window, so at most one of them can be Supported.

## 10. Secondary reporting (descriptive)

Brier score and log loss (S5 p_up and S4 `a` against B5); for every candidate and S4: time in market, legs, gross and net P&L in all four cost cases, hit rate (ties excluded), payoff ratio, largest drawdown, downside deviation, the worst window, and 24 h figures; a session split (00:00 and 12:00); the distribution of `a` and the share where S4 = B3; S5 training counts and warm-up abstentions; DEGRADED count; entry and exit offsets and holding times; regime split; sensitivity bands (S1/S2 at 50/50 and 40/60; S3 at s < 40); an exposure-matched long. Every risk figure carries "unstable at n ≈ 60".

## 11. Duration, reading and reproducibility

* **Timing (A20):** origins from T0 to the last origin before T0 + 30 days. No later origin. Days 31–32 are only for resolving the last exits and for administration. No denominator change and no outcome-driven extension. If M < 50 when the last window is resolved or compromised, the label is "Inconclusive" (A23). The reading follows immediately.
* **Interim:** no P&L, hit rate, ranking or statistic is computed for display or discussed before the reading (§15).
* **Sensitivity (A21, a planning approximation, not a guarantee):**
  * Assumptions: a one-sided z-test on a mean; σ = 1.30% (the standard deviation of 12 h BTC returns from 00:01 and 12:01 snapshots, 166 windows, 1 Sep – 29 Nov; descriptive, not a promised future variance); n = 60 independent windows; 80% power.
  * Result: a detectable mean edge of about 0.42% per window at α = 0.05, and about 0.52% at α = 0.0125 (the first Holm step for F = 4).
  * **Limits:** the test uses the bootstrap, not a z-test. Dependence lowers the effective n. The paired difference d has its own variance, which is not σ. So the real detectable edge is larger.
  * **Expected outcome:** "Not supported" or the non-confirmatory "Promising" flag.
* **Code:** the evaluator code and commit are published with the report; SV2F-1 and `sv2-knn-0.1` unchanged. Input manifest with a hash; deterministic; no network, live API or secrets.
* **Tests:** every rule in §3–§9, including dedupe, entry and exit intervals, the origin anchor, the cost cases, the A12 and day-30 rules, leakage checks for B4, B5 and S5, and bad inputs.
* Every candidate is reported, including unsupported ones. Dry runs on past data are labelled "retrospective software validation, not evidence".

## 12. Pre-T0 conditions (PASS, FAIL or NOT CHECKED, on the start date)

1. Olivier's freeze decision, including O1–O4 (§17).
2. ChatGPT and Grok have no open material finding on this full text.
3. Pinning (A13): the PulseWorkerV2 commit (Sentiment V2, SV2F-1, `sv2-knn-0.1`) and this text's version and hash.
4. On the day before T0: `sv2-1.1.0` rows at 10/11 UTC and 22/23 UTC.
5. On the day before T0: `btc_data` rows in \[00:00, 00:10\] and \[12:00, 12:10\] UTC.
6. Olivier's commitment: no Sentiment V2 calculation change for 30 days from T0.
7. Screen (A16): ChatGPT's expected screens are attached to <issue id="20cea8bb-7d5f-441d-9d2e-4f7058bb621c" label="QUI-14" href="https://linear.app/quiquandon/issue/QUI-14/qui-11-evaluator-v1-screen-sentiment-v2-test-read-only" /> and accepted by Olivier. They must be live before the reading, not at T0.

## 13. Known limits

One asset; one month (less than one regime); the S2/S3 hypothesis comes from 24 h; session effects are not tested; 3-hourly snapshots, so no intrawindow drawdown; thin source evidence (mean `evidence_coverage` 0.62; CryptoSlate 429 and Fed 404 on 29 Nov); the short-cost proxy is assumed; L = 6 is an assumption; low power.

## 14. Version history

v0.1–v1.0 (29 Nov): multi-model scope, never frozen. v1.1 (30 Nov 05:10–05:20): Sentiment V2 only, A7–A13. v1.2 (05:35): A14–A16. v1.3 (06:00): A17–A22 after the ChatGPT 05:36 and Grok 05:47 reviews. **v1.4 (06:20):** clarifications after the ChatGPT 05:56 review (§16, items 13–17); a full-text mirror in a <issue id="c9ef7422-8349-490d-9dbb-6fc428e9396e" label="QUI-11" href="https://linear.app/quiquandon/issue/QUI-11/v2-forecasting-improvement-model-and-sentiment-review" /> comment, because ChatGPT's connector cannot read the document body.

## 15. Screen (A16, A22)

* **Name (O2):** "V2 Challenger — Sentiment V2 (<issue id="c9ef7422-8349-490d-9dbb-6fc428e9396e" label="QUI-11" href="https://linear.app/quiquandon/issue/QUI-11/v2-forecasting-improvement-model-and-sentiment-review" />)". A new read-only sub-tab in the Sentiment V2 area. No other screen, route or default changes.
* **Banner, always visible:** "Pre-registered challenger test — research only, not trading advice. It does not change the current V2 forecast."
* **During the test:** progress (windows / 60, days / 30, compromised windows with reasons); the current window origin, the score used and the current S1, S2, S3 and S5 position labels; integrity (coverage, DEGRADED count, `sv2-1.1.0` check); immutable metadata (the frozen document version and hash, the pinned commit); the BTC price chart and the sentiment score with the 12 h window boundaries.
* **Not shown during the test:** past positions, P&L, hit rate, ranking, p-values, or any value computed from outcomes. The current position comes from the input at t only, not from outcomes.
* **Access and control:** the site is public (GitHub Pages), so viewers cannot be restricted. The screen has no controls. It cannot change the test, the inputs or the Sentiment V2 calculation. A calculation change during the 30 days ends the test (A12), and is recorded.
* **After the reading:** the labels, the Promising flag, net P&L against the four baselines with lower bounds, coverage, time in market, legs and risk figures. S4 is shown as descriptive.
* **V2 impact panel:** "Candidate for V2 only if validated". It shows the label only, never a recommendation.
* **Data:** a read-only Worker endpoint serves the evaluator output and the current positions. No writes. No effect on any forecast.

## 16. Review resolution log

| \# | Point | Source | Resolution |
| -- | -- | -- | -- |
| 1 | Exit ±2 h too wide | ChatGPT, Grok | A17: exit in \[t + 12 h, + 10 min\] |
| 2 | Entry up to 3 h stale | ChatGPT | A17: entry in \[t, + 10 min\] |
| 3 | S4 horizon mismatch | ChatGPT, Grok | A19: descriptive, F = 4 |
| 4 | Power, dependence | ChatGPT, Grok | A21: 12 h figure, assumptions, expected outcome |
| 5 | Costs, turnover, shorts | Grok | A18: short proxy, Stress C, legs |
| 6 | Day 32 adds no origins | ChatGPT | A20 |
| 7 | Bootstrap details | ChatGPT | §9 |
| 8 | Screen leakage | ChatGPT, Grok | A22, §15 |
| 9 | Same rules for both sessions | ChatGPT | §3, §10 |
| 10 | Full-text verification | ChatGPT, Grok | Open: the comment mirror allows it |
| 11 | Screen image not attached | ChatGPT | O3 |
| 12 | Challenger name | ChatGPT | O2, §1, §15 |
| 13 | Execution delay; origin or entry anchor; holding time | ChatGPT 05:56 | §3: execution at the entry row; exit anchored to the origin; 11 h 50 – 12 h 10; offsets reported |
| 14 | Dedupe; historical coverage is not a promise | ChatGPT 05:56 | §3 |
| 15 | Cost cases replace or add; the proxy is an assumption | ChatGPT 05:56 | §5 table |
| 16 | Exact power assumptions; Promising non-confirmatory; absence of evidence | ChatGPT 05:56 | §9, §11 |
| 17 | Screen access and control; immutable metadata | ChatGPT 05:56 | §15 |

## 17. Owner decisions before the freeze

* **O1, interim view:** current position only (recommended), or the position history.
* **O2, name:** "V2 Challenger — Sentiment V2 (<issue id="c9ef7422-8349-490d-9dbb-6fc428e9396e" label="QUI-11" href="https://linear.app/quiquandon/issue/QUI-11/v2-forecasting-improvement-model-and-sentiment-review" />)" (recommended; ChatGPT agrees).
* **O3, screen images:** attach ChatGPT's PNGs (desktop, 390 px phone, during the test and after the reading) to <issue id="20cea8bb-7d5f-441d-9d2e-4f7058bb621c" label="QUI-14" href="https://linear.app/quiquandon/issue/QUI-14/qui-11-evaluator-v1-screen-sentiment-v2-test-read-only" />.
* **O4, short cost proxy:** 0.015% per short window (recommended).

## 18. v1.5 amendments (A23–A27), after ChatGPT's full-text verification (30 Nov, 06:22)

These amendments take precedence over any earlier text in this document that conflicts with them.

* **A23 — M accounting and the Inconclusive threshold (material).**
  * **Problem:** the scheduled total is 60 origins. Compromised windows are never replaced. November feasibility was 55 of 58, about 5% compromised. With "Inconclusive if M < 60", one compromised window makes the result Inconclusive, so the test would almost always fail by construction.
  * **Rule:** "Inconclusive" if **M < 50** at the end of the test, whatever the coverage or intermediate results. 50 is 83% of the 60 scheduled origins and leaves room for about 10 compromised windows. It is fixed now, before any outcome.
  * **No replacement:** a compromised window is never replaced, and no origin is added.
  * **Four separate counts, reported and shown on the screen:** scheduled origins (at most 60); compromised windows (global, with reasons); M = scheduled − compromised; and, per candidate, abstentions and S5 warm-up. "Compromised" is a property of the window for all candidates. Coverage and warm-up are per candidate.
  * **Sensitivity at n = 50:** about 0.46% per window at α = 0.05, and 0.57% at α = 0.0125. This is an approximation, as in §11.
* **A24 — Stress B and legs.** In Stress B, 0.10% is the **total** cost of each window with a position other than 0, plus the short proxy. No leg charge is added, and reversals cost nothing extra. In the Primary, Stress A and Stress C cases, a reversal is 2 legs.
* **A25 — bootstrap implementation.** The evaluator implements exactly §9: the upper tail p(c,k) = (1 + #{m\*\_b ≥ m_k}) / (B + 1), with the +1 correction, and a null-centred e. A unit test checks the tail direction and the correction on a known example.
* **A26 — baseline chronology tests.**
  * B4 never uses a price from the current window after its entry row.
  * B5 never uses a window whose exit row is later than the current origin.
  * Warm-up and missing-data cases are deterministic.
  * B5 is not a P&L baseline and is not in the k set {B1–B4}.
* **A27 — no intervention because of the screen.** During the test, no person or agent may use the screen, or any other interim observation, to change the inputs, the protocol, the candidate set, the Sentiment V2 calculation, the T0 or the reading date. The owner makes no outcome-driven decision before the reading. The screen shows the A23 counts and the immutable version, hash and commit, and never interim P&L, history, hit rate, ranking or statistics.
* **§12 status:** every pre-T0 condition is NOT CHECKED until the start date. The owner decisions (freeze and O1–O4) are separate from these checks.

**v1.5 history:** 30 Nov, after 06:22 — A23–A27.

* **A28 — conditions from the closing reviews (ChatGPT 06:26, Grok 06:30).**
  * **Compromised windows:** classified only by the §3/§8 data-integrity rules. These rules are the same for every candidate. They never depend on market movement, sentiment, candidate positions or outcomes.
  * **M threshold:** M = 50 is sufficient ("≥ 50" is inclusive). M ≥ 50 only clears the sample floor. It does not override the coverage, cost, bootstrap, intersection-union, Holm or label gates.
  * **Screen during the test:** it shows the four counts only. It does **not** show the dates, sessions or pattern of compromised windows.
  * **After the reading:** the dates, sessions and reason codes of every compromised window are reported. Any clustering by session, volatility or regime is reported as a limitation. The protocol is not adjusted and no window is added.
  * **Power language stays prominent:** the n = 50 and n = 60 figures are planning approximations. Fifty or sixty windows are not independent observations. The expected outcome is "Not supported" or the non-confirmatory "Promising" flag.
  * **Evaluator verification:** the code, the tests and the hashes are verified in <issue id="20cea8bb-7d5f-441d-9d2e-4f7058bb621c" label="QUI-14" href="https://linear.app/quiquandon/issue/QUI-14/qui-11-evaluator-v1-screen-sentiment-v2-test-read-only" /> before the primary reading. They are not a freeze condition, because the evaluator reads recorded data after the test.

**Review status (30 Nov, 06:30):** ChatGPT closed its protocol-text challenge (06:26). Grok closed its side of the full-text gate (06:30). §16 item 10 is closed. Open: owner decisions O1–O4, the screen images, and the freeze.

## 19. Owner decisions and freeze record (30 Nov 2026)

* **O1:** during the test, the screen shows the **current position only**. No history.
* **O2:** the name "V2 Challenger — Sentiment V2 (<issue id="c9ef7422-8349-490d-9dbb-6fc428e9396e" label="QUI-11" href="https://linear.app/quiquandon/issue/QUI-11/v2-forecasting-improvement-model-and-sentiment-review" />)".
* **O3:** ChatGPT's mockup is accepted, with corrections S1–S6. It is attached to <issue id="20cea8bb-7d5f-441d-9d2e-4f7058bb621c" label="QUI-14" href="https://linear.app/quiquandon/issue/QUI-14/qui-11-evaluator-v1-screen-sentiment-v2-test-read-only" />.
  * **S1:** badge "Pre-registered test — running". The integration toggle becomes a static status: "Not integrated — monitored only".
  * **S2:** the gauge shows the 0–100 Sentiment V2 score, with the 45 and 55 marks.
  * **S3:** four position labels (S1, S2, S3, S5). There is no single "signal".
  * **S4:** the "research only, not trading advice" banner, and neutral position labels.
  * **S5:** four counts (scheduled, compromised, M, abstentions). Counts only.
  * **S6:** the screen is a sub-tab **under Sentiment V2**, as §15 says. There is no new top-level navigation item.
* **O4:** the short funding proxy, 0.015% per short window.
* **Freeze:** Olivier, 30 Nov 2026. **This text, §1–§19 with A7–A28, is FROZEN.** No change after this point. A new idea needs a new pre-registration.
* **T0 = 2026-12-01 00:00 UTC** (the first origin), if every §12 condition is PASS on that date. If a condition fails, T0 moves to the next origin (00:00 or 12:00 UTC) where all of them pass. The change is recorded on <issue id="c9ef7422-8349-490d-9dbb-6fc428e9396e" label="QUI-11" href="https://linear.app/quiquandon/issue/QUI-11/v2-forecasting-improvement-model-and-sentiment-review" />. No rule changes.
