# The last-entry bot

A standalone bot for one trade: in the final seconds of a Polymarket BTC
5-minute Up/Down window, buy the outcome the settlement TWAP has already
committed to, and hold it to settlement.

```bash
npm run bot -- --config=config/lastentry.json       # paper fills, real books, real oracle
npm run report                                      # score the journal
npm run bot:live -- --config=config/lastentry.json  # real orders
```

Dashboard at **http://127.0.0.1:8899** while it runs — see §8.

---

## 1. The trade

The contract does not settle on the closing price. It settles on Chainlink's
BTC/USD **30-second TWAP**, read at the window close, against its value at the
open:

```
YES  <=>  X(T) >= X(0),      X(t) = (1/h) ∫ S du over [t-h, t],   h = 30s
```

So with `tau` seconds left and `tau < h`, most of `X(T)` has **already
happened**. Splitting the averaging interval at now:

```
h·X(T) =  ∫[T-h, t] S du   +   ∫[t, T] S du
          \__ realised __/     \__ unknown __/

E[X(T)] = (I + S·tau) / h            Var = sigma² S² tau³ / (3h²)
```

Solving for the average level the price must *hold* over the remaining seconds
to overturn the standing outcome, everything cancels:

```
flipMove = −margin · h / tau
```

**That identity is the strategy.** The same $10 margin needs a $60 average
reversal with 5 seconds left and only $15 with 20. Bitcoin moves ~$65 in a
five-minute window, so a $200 flip move in the last few seconds is not a
probability — it is a fact that the book has not finished pricing.

### Why the book is late

A 30-second average mechanically trails spot. In the last seconds:

- spot ticks back across the strike,
- the book — which watches spot — swings toward the other side,
- `X(T)` does not follow, because 25 of its 30 seconds are already fixed.

That is the flip participants keep getting caught by, and it is the whole
source of edge. It is also visible to anyone who models the settlement rule
correctly, so treat it as a structural lag rather than a secret.

---

## 2. What the bot is, and is not

| | |
|---|---|
| **Directional** | every position is a one-sided bet held into settlement |
| **Take-or-skip** | crossing FAK orders only; never rests, never quotes |
| **One decision per window** | inside a ~17-second entry band, then it is done |
| **Unhedged by design** | hedging converts a near-certain \$1 into a certain \$1 and pays two taker fees for it |

It has no feature engine, no drift model, no market blend, no inventory
targets, no ladders and no mid-window entries. Those all belong to forecasting a
price; this bot measures an average that has mostly already been taken.

This began as a branch inside a market-neutral hedge bot that lived in this
repo, and every gate that bot applied blocked this trade on purpose —
`minSecondsToExpiry` excluded the window, its confidence score collapsed at low
`tau`, its time decay sized entries to nothing, its market blend erased the
disagreement being traded, and its force-hedge unwound the position on the next
tick. Turning each off for one branch would have left a config where the same
field meant opposite things depending on which path read it. The hedge bot has
since been removed; what survives of it here is the venue clients and the
settlement maths, which describe the venue rather than any strategy.

```mermaid
flowchart LR
  BIN["Binance<br/>depth 100ms · trades"] -->|shape| ST[SettlementTracker]
  CL["Chainlink<br/>30s-TWAP stream"] -->|level| ST
  CL -->|strike, write-once| REG[MarketRegistry]
  BIN --> VOL["RealisedVolatility<br/>sigma per √s"]
  ST --> LOCK["lockIn<br/>E[X(T)], sd, flipMove"]
  VOL --> LOCK
  REG --> LOCK
  PM["Polymarket<br/>CLOB books"] --> GATE
  LOCK --> GATE{lateEntry gates}
  GATE -->|clears| BUY[cross FAK · hold]
  GATE -->|blocked| JNL
  BUY --> JNL[(journal.jsonl)]
```

---

## 3. Reconstructing what the contract settles on

`E[X(T)]` needs `I`, the integral of the **underlying** over the realised part
of the averaging window. Chainlink publishes only the TWAP, and the underlying
cannot be recovered from it: differencing gives `h·X'(t) = S(t) − S(t−h)`, a
recursion needing `S` over an earlier `h`-window to start, which telescopes
backwards forever.

So it is estimated. Write `S_cl(u) = B(u) + b(u)` for Binance `B` and a
slowly-varying basis `b`. Averaging both sides over `[t−h, t]`:

```
X(t) = mean_h(S_cl) ≈ mean_h(B) + b(t)     =>     b(t) ≈ X(t) − mean_h(B)(t)
```

Each oracle report is compared against a trailing 30s mean the bot computes
itself — the *same statistic* the oracle publishes, so the residual is the basis
and not the TWAP's own lag. Smoothed and added back, that gives Binance's
resolution on Chainlink's level.

Measured over 576 seconds of live session, the basis behaves as the derivation
requires:

| quantity | value |
|---|---|
| level | −$70.3 to −$64.7 (Chainlink below Binance) |
| per-second change | p50 $0.01 · p90 $0.08 · p99 $0.14 · max $1.93 |
| wander across 25 minutes | $5.6 |

`maxBasisDriftUsd` refuses to trade when that stops looking slow-moving. It is
set to $3 — about 20x the worst single observation, and ~100x the smoothed
norm. An earlier value of $25 was guesswork three orders of magnitude above the
p99 and would never have fired.

### Volatility, and a floor that currently binds

`sigma` is estimated from the reconstructed underlying on a **fixed sampling
grid** rather than per print. Realised variance summed over irregular intervals
is dominated by whichever second happened to have the most prints, and BTCUSDT's
print rate swings by an order of magnitude with activity — a fixed grid makes
the estimate a property of the price path rather than of the tape's density.

Note that `volatility.minPerSqrtSec` (2e-5) is not a formality. Measured against
1,000 seconds of BTCUSDT 1s closes during a live session, realised vol was
**1.575e-5** per √second — a 1-sigma five-minute move of only **$17.5** at
\$64k spot. The floor was binding, and the bot ran with a sigma slightly *above*
what the market was doing.

That is the safe direction — a higher sigma lowers `z` and trades less — but it
is worth knowing that these bounds were set when BTC was near \$100k and that a
quiet tape sits underneath them. In the entry window it barely matters either
way: at `tau = 2.5s` the diffusion sd is ~$0.10 and `sdFloorUsd` ($2.50)
dominates by more than an order of magnitude. **Inside the last seconds the
model's uncertainty is set by the floor, not by volatility** — which is the
honest position, since what remains is model risk rather than diffusion.

### Coverage needs the depth stream

The tracker refuses to credit an interval it has no samples for — that is what
stops a feed outage being integrated as a flat price. Fed from **trade prints
alone that guard misfires**: BTCUSDT's tape goes quiet for seconds at a time,
and a live session showed a steady ~2.2s hole per window holding coverage at
**91%**, below `minCoverage`, through every entry window. It never traded.

Feeding Binance's 100ms depth mid as well fixes it — depth arrives whether or
not anyone trades, so it separates "nobody traded" from "we stopped listening",
and the mid is a better proxy for an averaged series than the last print anyway.
Coverage then holds at 100% from `tau = 20` to the close.

---

## 4. What kills it

Entries fill at **0.85–0.95 and are held to settlement**, so a loss is 10–20x a
win. One bad *class* of window wipes out a long run of good ones, and the things
that produce one are persistent rather than random:

| guard | stops |
|---|---|
| strike must be `venue` / `observed` / `historical` | a guessed strike, which **inverts** every sign rather than degrading it |
| `minCoverage` (98%) | a feed gap silently filled with a flat price |
| `maxBasisDriftUsd` | the reconstruction drifting out from under the integral |
| `sdFloorUsd`, `maxProbability` | a vanishing sd manufacturing certainty as `tau → 0`, and Kelly sizing the bankroll onto it |
| `maxBelievableEdge` | trading **against** the evidence that our own state is wrong |
| `money.maxConsecutiveLosses` | a persistent fault running unattended |

The two worth dwelling on:

**`maxBelievableEdge`.** A 40¢ edge against a live book is not an opportunity
this strategy can produce. It is what a wrong strike looks like from the inside.
Past the threshold the book is treated as the better-informed party and the
trade is refused and logged. Refusing costs the occasional real opportunity,
which is the cheap error.

**The loss streak.** This is the *primary* stop, not the daily loss limit. A bad
strike, a broken basis or a changed venue rule is persistent, so a run of losses
is the earliest observable signal that the model has stopped describing reality —
it fires long before the money limits do. It is a timeout, not a latch: the
streak clears only on a win, and pausing prevents wins.

---

## 5. The journal is the deliverable

A Polymarket market's order book is **deleted at resolution** — `/book`,
`/midpoint` and `/spread` all return "No orderbook exists for the requested
token id" — and no endpoint serves historical depth. The decision happens in a
two-second span against a book that will not exist minutes later. There is
exactly one moment when the evidence exists, and that is as it happens.

So every window the bot *looks at* is appended to `journalPath`, traded or not.
The declined ones are half the calibration: a strategy that never fires is
indistinguishable from a broken one unless you can see what it saw and why it
said no.

`npm run report` asks three questions in order:

1. **Is the model right?** Directional accuracy over every window it committed
   on, with a Wilson interval (small samples near p=1; the normal interval runs
   past 100% and understates the downside).
2. **Is it calibrated?** Model conviction bucketed against realised frequency.
   A model that says 97% and is right 80% of the time is not slightly wrong — at
   these prices it is ruinous.
3. **Did trading it make money?** Realised P&L after fees.

The gap between (1) and (3) is the real subject. High accuracy with no trades
means the book is efficient and there is nothing here. High accuracy with trades
and negative P&L means the losses are landing on the expensive side, which no
win rate fixes on its own.

**The break-even bar is not 50%.** Entries fill near 0.90, so break-even
accuracy is roughly the entry price. Being right 85% of the time while paying
0.90 loses money steadily. The report prints this next to the accuracy so the
two are never read apart.

---

## 6. What cannot validate this

A synthetic backtest cannot. With a Binance reference the "settlement" series
*is* the forecast series, the realised average collapses to the current price,
`flipMove` collapses with it, and the strategy measures its own assumption. The
config refuses to start without a Chainlink oracle for exactly this reason.

Neither can a backfilled tape. The venue keeps every window's *state* — metadata,
settlement policy, resolution, every print, and the settlement series itself at
~1 Hz — but not its **liquidity**. A reconstructed book has ~2¢ mean touch error,
which is the same order as `minEdge`, so a backfilled P&L measures the
reconstruction rather than the strategy.

What is left is a paper run against the real oracle, scored on the journal. That
is slow — 288 windows a day, of which only a fraction lock in — and it is the
only honest measurement available. Run it for days before believing a number,
and treat the first live size as an experiment.

---

## 7. Configuration

`config/lastentry.json`, or environment variables:

```bash
LE_MODE=paper                  # paper | live
LE_MIN_EDGE=0.05               # net of fees, in probability units
LE_MIN_FLIP_USD=15             # average move that would overturn the outcome
LE_MIN_MARGIN_USD=5
LE_MIN_LOCK_Z=3
LE_BANKROLL_USD=10000
LE_MAX_NOTIONAL_USD=300        # per window
LE_MAX_SHARES=60               # per window
LE_MAX_DAILY_LOSS_USD=500
LE_JOURNAL_PATH=./out/lastentry-journal.jsonl

CHAINLINK_API_KEY=             # required — there is no fallback
CHAINLINK_USER_SECRET=
CHAINLINK_BTC_TWAP30S_STREAM_ID=
PM_PRIVATE_KEY=                # live mode only
```

Validation refuses the combinations that would otherwise fail silently — an
entry window that opens before the settlement average does, a share cap below
the venue minimum, a missing oracle, a missing journal path — and reports all of
them at once rather than one per restart.

## 8. The dashboard

One page, pushed over a websocket every 250ms, laid out in the order an
operator's questions actually arrive:

1. **What is about to happen** — the live window: countdown, banked fraction,
   standing side, and `flipMove`. This is the hero because the decision lands
   inside a ~17-second band and there is nothing to scroll back to afterwards.
2. **Can I trust it** — coverage sits directly under the banked bar, and basis
   and feed ages sit in their own row. Every gate depends on these, so a lock-in
   number shown without them would be a number without its error bar.
3. **Is it working** — the charts, session totals, and the resolved-window table.

The charts show **one market window at a time**, open to close, with a pager
back through the last half hour. Each five-minute window is a self-contained
episode — its own strike, its own book, its own resolution — so a continuously
scrolling axis blurs exactly what you are trying to read, and rescales every
window to a different width so two cannot be compared by eye. The x domain is
therefore given by the window, not inferred from the data. Clicking the newest
chip resumes following rather than pinning it, so the view keeps up when the
next window opens.

Two charts per window, and the pairing is the point. **BTC spot, the Chainlink 30s TWAP and
the strike share one price axis** — three separate charts would hide the only
thing worth looking at, which is the settlement series still leaning the old way
while spot crosses back over the strike. The second chart puts **Polymarket's
implied probability against the model's** on a pinned 0–1 axis; an auto-scaled
axis makes a book sitting at 0.98 look like it is swinging wildly.

Shaded regions mark the 30 seconds the contract actually averages and, inside
it, the band where the bot may act — so "how much is already decided" is visible
as geometry rather than only as a percentage.

The series are sampled on a fixed 1 Hz grid rather than per event: the feeds
push far faster than screen resolution, and charting arrival times would make
the line's density a picture of the tape's activity instead of the price. It
also means `btc` and `twap` are read at the *same* instant — sampling them on
their own sockets' arrival times would put a spurious lead or lag between them,
which is precisely the quantity the chart exists to show. Gaps are `null` and
break the line, so a dead feed looks like a dead feed rather than a flat price.

Colour carries meaning and only meaning: green is Up standing, red is Down
standing, amber is a degraded measurement. Nothing else is coloured.

The single control stops new entries. It cannot flatten, because this bot has no
flatten — a position exists to be carried into settlement, and selling it early
into a thin book is how a near-certain \$1 becomes a loss.

It binds to `127.0.0.1`, and `validateLastEntryConfig` refuses an off-loopback
host without `dashboard.authToken`. A page that can stop a live trading bot
should not be reachable by anyone who can route to the port.

## 9. Layout

```
src/lastentry/
  index.ts        entrypoint: feeds, gateway, dashboard, status line, signals
  bot.ts          the loop — strike, lock-in, decide, hold, settle
  config.ts       its own config surface, validated
  volatility.ts   sigma per √second, on a fixed sampling grid
  risk.ts         streak / daily-loss / kill-switch gate
  journal.ts      per-window record
  report.ts       scoring
src/dashboard/
  server.ts       http + ws, loopback-bound, token-gated
  state.ts        the payload — a pure projection of bot state
  history.ts      rolling 1 Hz series behind the charts
  public/         index.html · styles.css · app.js · charts.js (no build step)
```

Supporting modules, kept apart because they describe the venue or the maths
rather than the strategy: `data/binance`, `data/polymarket`, `data/chainlink`,
`data/settlementTracker`, `data/marketRegistry`, `strategy/lockIn`,
`strategy/lateEntry`, `strategy/edge`, `portfolio/inventory`, `execution/*`,
`config/venues`.
