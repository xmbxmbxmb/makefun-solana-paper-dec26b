# Solana 1H Momentum Paper Bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![make.fun rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/xmbxmbxmb/makefun-solana-paper-dec26b/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard)
[![make.fun reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/xmbxmbxmb/makefun-solana-paper-dec26b/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

Defensive anchor-plus-rotation strategy for the make.fun `solana-bars-1h` paper-trading contest. It starts with a diversified, equal-weight target and switches between full (100%), defense (20%), and recovery (65%) gross exposure using cross-sectional 1h/3h/6h/12h signals. A 10%-to-16% drawdown scale reduces exposure linearly; a 16% drawdown triggers a full exit, a 12-bar cooldown, and recovery-confirmed re-entry.

It tracks up to 24 hourly log returns, ranks names by 24h/8h momentum and accumulated upside, uses a switching buffer for incumbents, and conditionally tilts up to 40% of gross toward the strongest third. Defense favors shallower pullbacks and halves the anchor allocation for names more than 0.10 log below their 12h high. Rebalances account for fees, slippage, pool depth across all hops, minimum notional, per-name weight room, available cash, and the contest's order cap. Early entries are clipped to build filled trades; rejected buys are skipped for one decision batch.

## Run

Requires Node.js 22 with native TypeScript stripping, as used by the bars replay kit:

```sh
node main.ts < harness-input.jsonl
```

`main.ts` imports and runs the repository's `vendor/makefun-bars.ts` shim. The bot reads only protocol input and emits protocol replies; it uses no network, clock, randomness, environment variables, or filesystem access.
