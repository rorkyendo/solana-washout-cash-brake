# Washout Rotation with a Cash Brake

[![make.fun bounty](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/c/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/rorkyendo/solana-washout-cash-brake/rank.svg)](https://make.fun/c/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/rorkyendo/solana-washout-cash-brake/reward.svg)](https://make.fun/c/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A deterministic paper-trading bot for the make.fun bounty
[Solana 1H Bars Sprint: Free 72h Net PnL Challenge](https://make.fun/c/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397),
built on the house `bars-replay/v1` template (`solana-bars-1h`, ranked by
72-hour forward net PnL). Paper money only: it answers the replay harness on
stdin/stdout and never touches real funds, a wallet, or the network.

## Strategy

The kit's dev window (136 hourly bars over FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH, WIF) is a falling market: the equal-weight index lost 8.5% and
buy-and-hold netted about -$869 on the $10,000 paper account. Two pockets
stood out in the dev data:

- **Deep washouts bounce.** A symbol closing at least 6% below its trailing
  24h high gained on average +1.5% over the next 6 hours (n=94, 81% of
  cases positive); at -8% the mean was +1.9%. Shallow dips (-2%) showed no
  edge, and plain cross-sectional momentum was slightly negative at most
  lookbacks — buying weakness indiscriminately is just catching the knife.
- **Trend exposure must be gated.** An ungated momentum base bled through
  the dev downtrend in every variant tested; the same base with a cash
  brake (flat while the universe index is below its 24h EMA) preserved
  capital for the washout sleeve.

The bot therefore runs two long-only sleeves, sized against the harness
caps (25% max weight per symbol, 10 bps fee + 5 bps slippage per side):

- **Washout sleeve:** buy a symbol at the 25% cap when it closes at least
  6% below its trailing-24h high and the last hour is no longer in free
  fall (return > -0.5%). Exit on +4% take-profit, a 2% trailing stop once
  the bounce has gained at least 2%, -6% stop, or 18 hours held, then a
  6-hour cooldown before re-entry.
- **Momentum base with a cash brake:** the top 3 symbols by trailing-24h
  return share 60% gross, rebalanced every 12 hours, only while the
  equal-weight index trades above its 24h EMA. An activity floor deploys a
  30% base from bar 36 if the account is nearly flat, so the >=8-trades
  guardrail cannot be missed in a slow, shallow bleed.
- **Anti-churn:** orders are target-weight adjustments outside a
  3.5%-of-equity no-trade band; trading starts after 12 bars of history
  (warm-up bars count).

## Dev evidence

Kit `grade-local` (process driver) on the dev window: net PnL **-$11.48**
on $10,000, 32 trades across all 7 symbols, max drawdown 4.08%,
guardrails compliant, -$90.06 at double fees, two executions reproduced
byte for byte. That is roughly $858 ahead of buy-and-hold on the same
window, at about a third of its drawdown. The dev window is one falling
regime, so this is evidence of capital preservation and washout harvesting,
not a promise about the forward window: in a strong straight-line rally
the cash brake and the 60% base gross will lag buy-and-hold, and a washout
that keeps falling costs the -6% stop at 25% weight.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Node 22.18 or later, zero dependencies. Deterministic: no clock, no
randomness, no I/O beyond the harness lines, so the two graded executions
produce identical action logs.

## Layout

```text
main.ts                 entrypoint and strategy
vendor/makefun-bars.ts  the kit's SDK shim, vendored byte for byte
.makefun/owner.json     make.fun wallet claim for this repository
LICENSE                 MIT
```
