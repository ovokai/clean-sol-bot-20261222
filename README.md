# Clean Hourly Solana Paper Bot — Dec 22

[![make.fun competition](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/ovokai/clean-sol-bot-20261222/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/ovokai/clean-sol-bot-20261222/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)

Deterministic hourly paper-trading bot for the
[Clean Hourly Solana Paper Bot Benchmark (Dec 22)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998),
speaking the `agent-fun/bars-replay/v1` line protocol from a single
zero-dependency `main.ts`.

## Approach

Cross-sectional momentum rotation on a 12-hour cadence:

- Every 12 scored bars, rank the 7-symbol universe by
  volatility-adjusted blended momentum:
  `0.6 * 12h return + 0.4 * 24h return`, divided by the standard
  deviation of the last 12 hourly log returns.
- Hold the top 5 names with positive blended momentum at 20% of
  equity each (under the 25% per-symbol cap); slots with no positive
  candidate stay in cash, so gross exposure falls automatically in
  broad downtrends.
- Rebalancing is two-step because a sell's proceeds cannot fund a buy
  in the same reply: sells on the decision bar, buys on the next bar.
- A safeguard guarantees the 8-trade minimum: late in the window, if
  fewer than 10 orders have filled, it toggles a small (~4% of equity)
  position a few times.
- No clock, randomness, network, or filesystem access; identical
  inputs produce byte-identical replies.

## Measured backtest (kit dev window, 136 hourly bars, $10,000)

Two variants were implemented and compared on the kit practice data
(next-open fills, 10 bps fee + 5 bps slippage):

| Variant | Net PnL | Max drawdown | Trades |
| --- | ---: | ---: | ---: |
| A: per-asset EMA 8/32 trend filter + 24h momentum, top 4 × 25% (local simulator) | -$353 | 3.90% | 52 |
| B: blended-momentum rotation, top 5 × 20%, 12h cadence (**shipped**, official `grade-local`) | **-$125.27** | **2.47%** | **25** |
| Buy-and-hold baseline (official `grade-local`) | -$869.34 | 10.92% | 7 |

The dev window was a broad downtrend (every symbol fell 3–14%), so
both variants lost money in absolute terms; variant B was shipped
because it lost the least, with roughly one-third of buy-and-hold's
drawdown, while keeping full gross exposure whenever at least five
names show positive blended momentum. On a sign-mirrored (uptrend)
copy of the same window the shipped logic made +$395 in the local
simulator. These are practice-window measurements, not a forecast
for the forward final window.

Guardrails on the dev window (official grader): 25 trades (≥ 8),
max drawdown 2.47% (≤ 25%), compliant.
