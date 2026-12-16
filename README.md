# Near-Graduation Sprint

![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/sagaevil530/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911-entry/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/sagaevil530/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911-entry/reward.svg)

A deterministic paper-trading bot for the
[make.fun Pump.fun 6H Paper Sprint](https://make.fun) (`pumpfun-replay/v2`,
ranked by net PnL on 10 SOL of paper money). No real funds are traded.

## Strategy

Offline replay of the kit's dev window (128k events, with the harness's
2-slot latency and ~1.25%-a-side fees) showed that chasing early momentum
is adverse selection: a coin crossing 20 SOL of real reserves usually does
so on a bundled burst that dumps within slots, so a latency-delayed buy
owns the top. The one mildly positive pocket was late — coins reaching
~50 SOL of real reserves are close to graduation (~85 SOL), where the
curve price still has roughly 1.8x of headroom and follow-through buying
is real.

- **Main tier:** buy the 50 SOL real-reserve crossing, target 0.8 SOL,
  take profit at 1.8x average cost, stop at 0.7x, 4,500-slot time stop.
- **Filler tier:** tiny 0.03 SOL buys on the earlier 15 SOL crossing
  (within ~6 minutes of creation) purely to bank the guardrail's 20 round
  trips of ≥ 0.01 SOL; a filler that runs to 50 SOL is pyramided to main
  size. Filler stops once the round-trip count is safely met, and its bar
  drops late in the window if the count is short.
- **Tight buy slippage as a free option:** buys are sent with 0 bps
  slippage, so they fill only if the price did not rise during the
  latency window; a rejection costs only the ~0.0001 SOL tx fee. Rejected
  signals are abandoned, never chased.
- **Guardrails:** at most 5 open positions (filler capped at 3), total
  target exposure capped at 4 SOL, every position has a stop-loss and a
  time stop — built to stay inside the 50% max-drawdown limit.

Deterministic: no clock, no environment, no randomness; decisions are
pure functions of the batches seen, iterated in arrival order. The two
graded executions produce byte-identical action logs (verified locally
with `grade-local`, L1 regrade reproduced).

## Layout

- `main.ts` — the bot (Node 22+, zero dependencies, erasable TypeScript).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` shim, vendored
  unchanged.
- `.makefun/owner.json` — make.fun claim file.

## License

MIT — see [LICENSE](LICENSE).
