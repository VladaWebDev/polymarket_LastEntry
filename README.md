# Polymarket BTC 5-minute Up/Down — last-entry bot

A directional bot for one trade: in the final seconds of a Polymarket BTC
5-minute Up/Down window, buy the outcome the **30-second settlement TWAP has
already committed to**, and hold it to settlement.

```
┌──────────┐   ┌──────────────────┐   ┌─────────┐   ┌───────┐   ┌─────────┐
│ Binance  │──▶│ Settlement       │──▶│ Lock-in │──▶│ Gates │──▶│ cross   │
│ Chainlink│   │ underlying       │   │ E[X(T)] │   │ + size│   │ + hold  │
│ Polymkt  │   │ (basis-corrected)│   │ flipMove│   │       │   │         │
└──────────┘   └──────────────────┘   └─────────┘   └───────┘   └────┬────┘
                                                                     │
                                                            journal ─┘
```

**It is a directional bot.** Every position is a one-sided bet carried into
settlement. It does not hedge, quote, or forecast — see
[docs/LASTENTRY.md](docs/LASTENTRY.md) for why each of those is deliberately
absent.

---

## Quick start

```bash
npm install
npm test                                      # 170 tests, no network required
npm run bot -- --config=config/lastentry.json
```

Then open **http://127.0.0.1:8899** for the dashboard, or read the terminal's
one-line countdown. `npm run report` scores the journal after the fact.

Requires Chainlink Data Streams credentials in `.env` — there is no fallback,
because without the oracle there is no settlement series to measure:

```bash
CHAINLINK_API_KEY=
CHAINLINK_USER_SECRET=
CHAINLINK_BTC_TWAP30S_STREAM_ID=
```

Live trading needs a signer wired into `ClobGateway`; `npm run bot:live` will
otherwise refuse orders rather than pretend to place them.

---

## The trade in one screen

The contract settles on Chainlink's BTC/USD **30-second TWAP** read at the
window close, against its value at the open — not on the closing price:

```
YES  <=>  X(T) >= X(0),      X(t) = (1/h) ∫ S du over [t-h, t],   h = 30s
```

With `tau` seconds left and `tau < h`, most of `X(T)` has already happened:

```
h·X(T) =  ∫[T-h, t] S du   +   ∫[t, T] S du
          \__ realised __/     \__ unknown __/

E[X(T)] = (I + S·tau) / h        Var = sigma² S² tau³ / (3h²)
```

Solving for the average level the price must *hold* to overturn the standing
outcome, every term cancels:

```
flipMove = −margin · h / tau
```

A $10 margin needs a **$60** average reversal with 5 seconds left, and $15 with
20. Bitcoin moves ~$65 in a five-minute window, so a $200 flip move in the last
seconds is not a probability — it is a fact the book has not finished pricing.

The edge exists because a 30-second average mechanically trails spot: price
ticks back across the strike, the book (which watches spot) swings toward the
other side, and the settlement average does not follow.

---

## What it refuses to do

Entries fill at **0.85–0.95 and are held**, so a loss is 10–20x a win, and the
failures that produce one are persistent rather than random.

| guard | stops |
|---|---|
| strike must be `venue` / `observed` / `historical` | a guessed strike, which **inverts** every sign |
| `minCoverage` (98%) | a feed gap silently filled with a flat price |
| `maxBasisDriftUsd` | the Binance→Chainlink reconstruction drifting under us |
| `sdFloorUsd`, `maxProbability` | a vanishing sd manufacturing certainty as `tau → 0` |
| `maxBelievableEdge` | trading **against** the evidence that our own state is wrong |
| `maxConsecutiveLosses` | a persistent fault running unattended |

---

## The dashboard

`http://127.0.0.1:8899` while the bot runs — one page, pushed over a websocket
every 250ms:

- **the live window** — countdown, how much of the settlement average is already
  banked, which side is standing, and the **average move that would flip it**.
  The border lights up only inside the entry band, the one interval where the
  bot can act.
- **one window at a time**, open to close, with a pager across the last half
  hour. Each five-minute market is a self-contained episode with its own strike,
  so a continuous scrolling strip blurs the thing you want to look at. Chips are
  green where the model called it right, red where it did not, dashed for the
  window still running.
- **BTC spot and the Chainlink 30s TWAP on one price axis**, with the strike as
  a flat reference line. Deliberately not separate charts: the gap between spot
  and the TWAP *is* the edge, and you can only watch the settlement series lean
  the old way while spot crosses back if they share a scale. The shaded tail is
  the 30 seconds the contract averages; the darker slice inside it is the entry
  band.
- **Polymarket implied vs the model**, on a pinned 0–1 axis. Where the two
  separate late in a window is where this bot has an opinion the book has not
  priced.
- **that window's numbers** underneath — strike, `E[X(T)]`, margin, flip move,
  what the model called, how it settled, and what it paid.
- **model vs book** as two bars for the current instant.
- **measurement health** — basis, basis drift, both feed ages, warm-up state.
  Shown beside the lock-in rather than on a separate page: a 97% reading on 60%
  coverage is not a 97% reading.
- **the journal** — every resolved window, what the model called, whether it was
  right, and what it paid.
- **one control**: stop opening new positions. Existing ones still settle.

It binds to loopback and refuses to start off-loopback without
`dashboard.authToken`, because the page carries a control that stops a live bot.
Set `DASHBOARD_ENABLED=false` to run headless.

## Finding the near-ties

```bash
npm run survey -- --hours=12 --near=5
```

Reconstructs past windows exactly from the oracle — a window's close instant
*is* the next one's open, so N windows cost N+1 queries — and asks the two
questions the strategy stands on. Measured over 144 consecutive windows:

| |X(T) − X(0)| | share of windows |
|---|---|
| within $2 | 18.1% |
| within $5 | 26.4% |
| within $10 | 39.6% |
| median | $14.11 |

And the part that matters — how often the settlement TWAP finishes on the
*opposite* side from spot over the same window, i.e. how often anyone pricing
off spot is wrong at the close:

| | settled against spot |
|---|---|
| **inside $5 of a tie** | **43.2%** (16/37) |
| beyond $5 | 1.9% (2/106) |

The disagreement is concentrated **23× into near-ties**. Away from a tie the
book and the settlement series agree essentially always, and there is nothing
to take.

Note the survey compares spot open-to-close against the TWAP open-to-close —
each series against itself. Comparing Binance spot to the *Chainlink* strike
looks like the same question but is not: the two sit ~$67 apart, so the basis
dominates the sign and reports "up" on nearly every window.

## The journal is the deliverable

A Polymarket market's order book is **deleted at resolution**, and no endpoint
serves historical depth. The decision happens in a two-second span against a
book that will not exist minutes later, so every window the bot looks at —
traded or not — is appended to `journalPath` as it happens. The declined ones
are half the calibration: a strategy that never fires is indistinguishable from
a broken one unless you can see what it saw and why it said no.

```bash
npm run report
```

```
  MODEL — direction, over every window it committed on
    3/3 correct = 100.0%   95% CI [43.8%, 100.0%]

  CALIBRATION — model probability vs realised frequency
    model 95.0%-100.0%:  3/3 = 100.0%  CI [43.8%, 100.0%]

  TRADING
    traded 0/3 windows · 0W / 0L

  DECLINED — why no trade
       2  no YES offer
       1  no NO offer
```

**The break-even bar is not 50%.** Entries fill near 0.90, so break-even
accuracy is roughly the entry price — being right 85% of the time while paying
0.90 loses money steadily. The report prints both so they are never read apart.

**Nothing here has been shown to be profitable.** A synthetic backtest
structurally cannot test this: with a spot reference the realised average
collapses to the current price and the strategy measures its own assumption. A
backfilled tape cannot either — reconstructed book depth carries ~2¢ error, the
same order as `minEdge`. The only honest measurement is a paper run against the
real oracle, scored on the journal, over days.

---

## Venue specification — verified against the live API

| Property | Value | Where it bites |
|---|---|---|
| Series slug | `btc-updown-5m-<windowStartEpoch>` | the epoch **is** the window start, so the live market is addressable, not searchable |
| Window | `eventStartTime` → `endDate`, exactly 5 min | `startDate` is the *creation* date, often 24h earlier |
| **Settlement** | **Chainlink BTC/USD 30s-TWAP at close ≥ its value at open** | verified 10/10 against resolved markets vs 7/10 for a window-average rule. Ties resolve **Up** |
| Tick size | `0.01` while **open** | a *resolved* market reports `0.001` for the same field — but 99.96% of 1.58M recorded book levels sit on the 1¢ grid |
| Min order | `orderMinSize: 5` **shares** | not a dollar notional |
| Fees | `rate 0.07`, taker-only | `fee = shares × rate × p × (1−p)` — 1.75¢/share at 50/50, near zero in the wings where this bot trades |
| Outcomes | `["Up", "Down"]` | index 0 is YES |
| Settlement policy | `cryptoMarketConfig: {id, twapEnabled, twapLookbackSeconds}` | the venue publishes its own settlement rule per market, machine-readable |

**The settlement rule changed on 2026-08-07 00:00:00 UTC.** Window
`btc-updown-5m-1786060800` is the first carrying `btc-5m-twap-30`; the window
before it resolves against Chainlink BTC/USD **spot**. Anything earlier is a
different contract.

---

## Layout

```
src/
  lastentry/    the bot — index · bot · config · volatility · risk · journal · report
  strategy/     lockIn (E[X(T)] with the realised tail) · lateEntry (gates, sizing) · edge
  data/         binance · chainlink · polymarket · marketRegistry · tape
                settlementTracker — basis-corrected settlement underlying
  execution/    paperGateway · clobGateway
  portfolio/    inventory — positions, realised P&L, settlement
  core/         types · clock · logger · math · ring buffers
  dashboard/    server · state · history · public/ (html · css · app.js · charts.js)
  config/       venues — exchange connection, fees, tick size
tests/          170 tests across 8 files
docs/           LASTENTRY.md — the model, the guards, and what cannot validate it
```

Every module takes its collaborators by constructor injection and reads no
global state — no ambient clock, no singleton logger, no `process.env` outside
`config/`. That is what makes each one testable on its own.

---

## Known limitations

- **`ClobGateway` needs an injected signer** to place live orders. Everything
  else in the live path — auth headers, cancels, trade polling, asset-id →
  outcome resolution — is wired.
- **On startup the bot skips a window whose averaging period has already begun**:
  part of the settlement average happened at prices it never saw, and no amount
  of care recovers them. Windows whose average has not yet started have their
  strike recovered from the oracle's history. Expect up to one window of silence
  after launch.
- **The volatility floor currently binds.** `minPerSqrtSec` (2e-5) sits above
  measured BTCUSDT realised vol (1.575e-5 during a live session). That is the
  safe direction — a higher sigma trades less — but the bounds were chosen for a
  higher-priced, more volatile market.
- **Sample sizes are small.** A five-minute market yields ~288 windows a day and
  only a fraction lock in. Wilson intervals are used throughout because the
  normal approximation runs past 100% near p=1 and understates the downside.
