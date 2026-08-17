/**
 * Dashboard client.
 *
 * One websocket, one render function, no framework and no build step. The
 * server pushes a complete snapshot every `pushIntervalMs`, so there is no
 * client-side state to keep in sync with the bot — the page is a pure function
 * of the last message received.
 *
 * The token, when the bot is started with one, is read from this page's own
 * query string and passed through to the socket.
 */

import { drawChart, legend } from '/charts.js';

const $ = (id) => document.getElementById(id);
const TOKEN = new URLSearchParams(location.search).get('token');

/**
 * Write markup only when it actually differs.
 *
 * The socket pushes at 4 Hz but almost nothing in these panels changes that
 * often. Assigning `innerHTML` unconditionally destroys and rebuilds every node
 * four times a second, which the browser renders as a visible flicker and which
 * throws away focus, hover and text selection on anything inside. Comparing the
 * string first makes the steady state a no-op.
 */
const lastHtml = new Map();
function setHTML(el, html) {
  if (lastHtml.get(el.id) === html) return;
  lastHtml.set(el.id, html);
  el.innerHTML = html;
}

/** Same idea for single values. */
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

/* ── formatting ──────────────────────────────────────────────────── */
const usd = (x, dp = 2) =>
  x === null || x === undefined ? '—' : `${x < 0 ? '−' : ''}$${Math.abs(x).toFixed(dp)}`;
const pct = (x, dp = 0) => (x === null || x === undefined ? '—' : `${(x * 100).toFixed(dp)}%`);
const price = (x) => (x === null || x === undefined ? '—' : `$${x.toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
/**
 * Feed age, coarse on purpose.
 *
 * The raw millisecond age changes on every frame, which rebuilt the whole
 * health row four times a second for information nobody reads at that
 * precision. What matters is "is this feed keeping up", so sub-second ages
 * collapse to one stable label.
 */
const ms = (x) => (x < 0 ? '—' : x < 1000 ? 'fresh' : `${Math.round(x / 1000)}s`);

/* ── connection ──────────────────────────────────────────────────── */
let socket = null;
let retry = 500;
/**
 * Last chart history seen. The server only re-sends it when a new 1 Hz sample
 * exists, so most frames arrive without it and the page keeps drawing this.
 */
let series = null;
/** Bumped whenever a new history arrives, so the charts know to repaint. */
let seriesRev = 0;
/** The most recent snapshot, for handlers that fire between frames. */
let lastPayload = null;

/**
 * The last window panel that actually carried a reading.
 *
 * Readings drop out briefly — the oracle polls at 1 Hz and the tracker needs a
 * warm buffer — and blanking the verdict on every gap makes the panel flicker
 * between a number and a placeholder. So the last one is held and shown.
 *
 * Keyed by **slug**, and that is the important part: each window has its own
 * strike, so carrying a previous window's margin or standing side into a new
 * one would not be stale, it would be wrong. A new slug drops the cache.
 */
let lastReading = null;

function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const qs = TOKEN ? `?token=${encodeURIComponent(TOKEN)}` : '';
  socket = new WebSocket(`${proto}//${location.host}/ws${qs}`);

  socket.onopen = () => {
    retry = 500;
    $('conn-dot').classList.add('live');
  };
  socket.onmessage = (ev) => {
    try {
      render(JSON.parse(ev.data));
    } catch (err) {
      console.error('bad snapshot', err);
    }
  };
  socket.onclose = () => {
    $('conn-dot').classList.remove('live');
    // Backoff, capped: a bot restart should reconnect quickly, but a bot that
    // is gone for the night should not spin the browser.
    setTimeout(connect, retry);
    retry = Math.min(retry * 2, 10_000);
  };
  socket.onerror = () => socket.close();
}

/* ── render ──────────────────────────────────────────────────────── */
function render(s) {
  setText($('mode'), s.mode);
  setText($('entry-band'), `entry ${s.entryWindow.minSec}–${s.entryWindow.maxSec}s`);

  if (s.series) {
    series = s.series;
    seriesRev++;
  }
  lastPayload = s;
  renderCharts();
  renderWindow(s.window, s.entryWindow);
  renderHealth(s.health);
  renderSession(s.session);
  // Only the newest page follows the snapshot; a reader on page 3 stays there.
  if (journalPage === 0) {
    journalRows = s.journal;
    renderJournal(s.journal, s.shadowWindows);
  }
  // The total comes from the file, so it is asked for only when a window
  // resolves — never on the 4 Hz frame, which would re-read the journal
  // hundreds of times for a number that changes every five minutes.
  if (s.journal.length !== lastJournalLen) {
    lastJournalLen = s.journal.length;
    void refreshJournalTotal();
  }
  renderShadow(s.shadow, s.journal);

  const killed = s.session.killed !== null;
  $('kill').disabled = killed;
  $('kill').textContent = killed ? 'Stopped' : 'Stop new entries';
}

const COLORS = {
  btc: '#5aa9ff',      // the series the model integrates (Binance by default)
  clSpot: '#c792ea',   // Chainlink spot — what the TWAP actually averages
  twap: '#ffb340',     // Chainlink 30s TWAP — the settlement value
  strike: '#8397ae',
  book: '#e6edf6',
  model: '#5aa9ff',
};

/* ── window naming ───────────────────────────────────────────────── */
/**
 * Window naming, matching the venue.
 *
 * Polymarket labels these markets `Bitcoin Up or Down - August 11,
 * 12:55PM-1:00PM ET`, so the page uses the same wording and the same timezone.
 * A dashboard that says `16:55 → 17:00` while the site says `12:55PM-1:00PM ET`
 * makes you translate between two clocks to check you are looking at the same
 * market, which is exactly the moment a mistake gets made.
 *
 * Derived from timestamps rather than parsed out of the venue's string, so
 * resolved windows in the journal — which store only a slug — get the same
 * label as the live one.
 */
const ET = { timeZone: 'America/New_York' };
const etTime = (ts) =>
  new Date(ts)
    .toLocaleTimeString('en-US', { ...ET, hour: 'numeric', minute: '2-digit', hour12: true })
    .replace(/\s/g, '');
const etDate = (ts) => new Date(ts).toLocaleDateString('en-US', { ...ET, month: 'long', day: 'numeric' });
const windowName = (open, close) => `Bitcoin Up or Down - ${etDate(open)}, ${etTime(open)}-${etTime(close)} ET`;
/* ── charts: the live window, always ─────────────────────────────── */
/**
 * Signature of everything the canvases depend on.
 *
 * Redrawing at the socket's 4 Hz would re-rasterise both charts four times per
 * new data point — the series only advances at 1 Hz.
 */
let lastChartKey = '';

function renderCharts(force = false) {
  const s = lastPayload;
  const w = s?.window ?? null;
  if (!s || !series || series.btc.length === 0 || w === null) return;

  const key = [seriesRev, w.closeTime, $('price-chart').clientWidth, $('price-chart').clientHeight].join(':');
  if (!force && key === lastChartKey) return;
  lastChartKey = key;

  const twapSec = s.twapWindowSec ?? 30;
  const band = s.entryWindow ?? { minSec: 2.5, maxSec: 60 };
  const bands = [
    // The stretch the contract actually averages.
    { from: w.closeTime - twapSec * 1000, to: w.closeTime, fill: 'rgba(255,179,64,.07)', label: `${twapSec}s TWAP window` },
    // The slice where this bot may act.
    { from: w.closeTime - band.maxSec * 1000, to: w.closeTime - band.minSec * 1000, fill: 'rgba(90,169,255,.10)', label: 'entry' },
  ];

  // The strike is constant within a window, so it is a reference line rather
  // than a series — one flat line reads better than a step function, and it
  // pins the y-scale even when price never reached it.
  const strike = w.strike;

  const priceLines = [
    { values: series.btc, color: COLORS.btc, label: 'BTC spot — model input' },
    { values: series.clSpot ?? [], color: COLORS.clSpot, label: 'Chainlink spot' },
    { values: series.twap, color: COLORS.twap, label: 'Chainlink 30s TWAP', width: 2 },
  ].filter((l) => l.values.some((v) => v !== null));

  setHTML(
    $('price-legend'),
    legend(priceLines.map((l) => ({ color: l.color, label: l.label }))) +
      legend([{ color: COLORS.strike, label: 'strike', dash: true }]),
  );
  drawChart($('price-chart'), {
    t0: series.t0,
    dt: series.dt,
    tMin: w.openTime,
    tMax: w.closeTime,
    lines: priceLines,
    bands,
    hlines: strike === null ? [] : [{ value: strike, color: COLORS.strike, dash: [4, 4], label: 'strike' }],
    format: (v) => `$${Math.round(v).toLocaleString('en-US')}`,
    xLeftLabel: 'open',
    xRightLabel: 'close',
    emptyLabel: 'waiting for this window…',
  });

  const probLines = [
    { values: series.book, color: COLORS.book, label: 'Polymarket implied' },
    { values: series.model, color: COLORS.model, label: 'model', dash: [3, 3] },
  ];
  setHTML($('prob-legend'), legend(probLines.map((l) => ({ color: l.color, label: l.label, dash: !!l.dash }))));
  drawChart($('prob-chart'), {
    t0: series.t0,
    dt: series.dt,
    tMin: w.openTime,
    tMax: w.closeTime,
    lines: probLines,
    bands,
    hlines: [{ value: 0.5, color: '#263243' }],
    // Pinned to [0,1]: an auto-scaled probability axis makes a market sitting
    // at 0.98 look like it is swinging wildly.
    yMin: 0,
    yMax: 1,
    format: (v) => `${Math.round(v * 100)}%`,
    xLeftLabel: 'open',
    xRightLabel: 'close',
  });

  setText($('win-title'), w.question || 'Current window');
  setText($('win-sub'), `live · ${w.secondsToExpiry.toFixed(0)}s to close`);
}

// Canvas is sized in device pixels, so a resize needs an explicit redraw.
window.addEventListener('resize', () => renderCharts(true));

/* ── entry-points popup ──────────────────────────────────────────── */
/**
 * The trail is fetched on demand rather than pushed with every snapshot: it is
 * a few hundred events and only ever wanted for the one window being inspected.
 */
async function openTrail(closeTime) {
  const span = (lastPayload?.bucketSeconds ?? 300) * 1000;
  const qs = new URLSearchParams({ close: String(closeTime) });
  if (TOKEN) qs.set('token', TOKEN);
  $('trail-modal').hidden = false;
  setText($('trail-title'), `Entry points — ${windowName(closeTime - span, closeTime)}`);
  renderTrailSummary(closeTime);
  setHTML($('trail-body'), '<tr class="empty"><td colspan="7">loading…</td></tr>');
  try {
    const res = await fetch(`/api/window?${qs}`);
    if (!res.ok) {
      // A window older than the in-memory buffer is a normal answer, not a
      // fault: the journal keeps the outcome, the trail is only recent history.
      setHTML(
        $('trail-body'),
        '<tr class="empty"><td colspan="7">No trail for this window — it ran before the bot was last restarted. ' +
          'The journal above survives, but the tick-by-tick trail is held in memory only.</td></tr>',
      );
      setText($('trail-sub'), '');
      clearTrailChart();
      return;
    }
    const trail = await res.json();
    lastTrailPayload = trail;
    showTrailSide(trailSide);
    // After the table: the canvas is only measurable once the modal is shown
    // and laid out, and a zero-height canvas draws nothing.
    renderTrailChart(trail, closeTime);
  } catch {
    setHTML($('trail-body'), '<tr class="empty"><td colspan="7">could not load the trail</td></tr>');
    clearTrailChart();
  }
}

/**
 * That window's outcome, from the journal.
 *
 * The chart is fixed to the live window now, so for a past one this popup is
 * the only place its numbers appear — the resolution, what was paid, and what
 * the model had said at the moment it decided.
 */
function renderTrailSummary(closeTime) {
  // Searched in the rows actually on screen first: on an older page the
  // snapshot no longer carries that window.
  const j =
    journalRows.find((e) => e.closeTime === closeTime) ??
    (lastPayload?.journal ?? []).find((e) => e.closeTime === closeTime);
  if (!j) {
    setHTML($('trail-summary'), '');
    return;
  }
  const called = j.pUp === null ? '—' : j.pUp >= 0.5 ? 'UP' : 'DOWN';
  const winner = j.winner === 'YES' ? 'UP' : j.winner === 'NO' ? 'DOWN' : '—';
  const mark = j.tradedSideWon === null ? '' : j.tradedSideWon ? ' <span class="tick">✓</span>' : ' <span class="cross">✕</span>';
  const cells = [
    ['strike', price(j.strike)],
    ['E[X(T)]', price(j.expectedSettlement)],
    ['forecast margin', usd(j.marginUsd, 1)],
    ['flip', j.flipMoveUsd === null ? '—' : usd(Math.abs(j.flipMoveUsd), 0)],
    ['model called', called],
    ['settled', winner],
    ['position', j.traded ? `${j.shares} ${j.outcome} @ ${j.avgPrice === null ? '—' : j.avgPrice.toFixed(2)}${mark}` : 'none'],
    ['P&L', j.traded ? usd(j.pnlUsd) : '—'],
  ];
  setHTML($('trail-summary'), cells.map(([k, v]) => `<span><span class="k">${k}</span>${v}</span>`).join(''));
}

/**
 * Blank the popup chart.
 *
 * Required on every path that does not draw: the canvas keeps its last frame,
 * so reopening the popup on a window with no retained trail would otherwise
 * show the *previous* window's prices under the new window's title.
 */
function clearTrailChart() {
  const c = $('trail-chart');
  const ctx = c.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, c.width, c.height);
  setHTML($('trail-legend'), '');
}

/**
 * The window's Polymarket price path, drawn from the trail.
 *
 * The trail is the only per-window price record that survives: the live chart
 * follows the current window and the venue deletes the book at resolution, so
 * for a past window this is the last copy of what UP and DOWN were quoted at.
 *
 * DOWN is drawn as `1 - UP` rather than as a second quote. `book` is already
 * the reconciled implied price — a blend of the YES mid and one minus the NO
 * mid — so the two legs are one statistic seen from either side, and drawing
 * them as independent series would imply a second measurement that is not
 * there. The legend says so.
 *
 * Orders and fills are marked at the price they went out at, which is the
 * point of the popup: it shows whether the bot bought the cheap side, and
 * where on the path it decided to.
 */
function renderTrailChart(trail, closeTime) {
  const canvas = $('trail-chart');
  const ev = trail.events ?? [];
  // The axis covers what is recorded, not the whole window: the trail keeps the
  // final minute, and stretching the chart across all five would leave four
  // fifths of it blank and read as a dead feed rather than as a design choice.
  // The full window, from the venue's own open. The price series is recorded
  // for all five minutes even though the decision trail keeps only the last
  // one, so the chart is not limited to the entry band.
  const bucket = (lastPayload?.bucketSeconds ?? 300) * 1000;
  const openTime = trail.openTime ?? closeTime - bucket;
  const span = closeTime - openTime;
  const dt = 1000;
  const n = Math.max(1, Math.round(span / dt) + 1);
  const blank = () => new Array(n).fill(null);
  const up = blank();
  const upTop = blank();
  const upLow = blank();
  const down = blank();
  const downTop = blank();
  const downLow = blank();

  const mid = (bid, ask) => {
    const b = Number.isFinite(bid) ? bid : null;
    const a = Number.isFinite(ask) ? ask : null;
    if (b !== null && a !== null) return (b + a) / 2;
    // One-sided legs are normal near the end of a window, and a leg quoted on
    // one side only still has a price — dropping it would gap the line exactly
    // where the bot was deciding.
    return b ?? a;
  };

  // Samples are ~1 Hz but not aligned to a grid, so each is dropped into its
  // second. Untouched cells stay null and draw as gaps — a gap is drawn as a
  // gap, never as a straight line across it.
  const put = (ts, ub, ua, db, da) => {
    const i = Math.round((ts - openTime) / dt);
    if (i < 0 || i >= n) return;
    const u = mid(ub, ua);
    const d = mid(db, da);
    if (u === null && d === null) return;
    up[i] = u;
    down[i] = d;
    upLow[i] = Number.isFinite(ub) ? ub : u;
    upTop[i] = Number.isFinite(ua) ? ua : u;
    downLow[i] = Number.isFinite(db) ? db : d;
    downTop[i] = Number.isFinite(da) ? da : d;
  };

  // `prices` covers the whole window: [ts, upBid, upAsk, downBid, downAsk].
  for (const p of trail.prices ?? []) put(p[0], p[1], p[2], p[3], p[4]);

  // Trails written before the price series existed carry quotes only on their
  // look events, and older ones only the blended `book`. Filling those in
  // afterwards keeps archived windows chartable instead of blank; on a current
  // window they land on cells the price series already wrote identically.
  for (const e of ev) {
    if (e.kind !== 'look') continue;
    if (e.upBid != null || e.upAsk != null || e.downBid != null || e.downAsk != null) {
      put(e.ts, e.upBid, e.upAsk, e.downBid, e.downAsk);
    } else if (e.book !== null && e.book !== undefined) {
      const i = Math.round((e.ts - openTime) / dt);
      // DOWN really is 1 - UP here, because a blend is all the record holds.
      if (i >= 0 && i < n && up[i] === null) {
        up[i] = e.book;
        down[i] = 1 - e.book;
      }
    }
  }

  const marks = [];
  // The shadow's entries, drawn first so a live fill on the same tick sits on
  // top. Squares rather than circles: the two strategies buy opposite legs, so
  // the marks land on different lines and shape is what tells them apart when
  // one is scrolled out of view.
  for (const f of trail.shadowFills ?? []) {
    if (!Number.isFinite(f.price)) continue;
    marks.push({
      t: f.ts,
      value: f.price,
      color: '#c792ea',
      r: 3.5,
      square: true,
      label: `${f.outcome === 'YES' ? 'UP' : 'DOWN'} ${f.price.toFixed(2)}`,
    });
  }
  for (const e of ev) {
    if (e.kind !== 'order' && e.kind !== 'fill') continue;
    if (!Number.isFinite(e.price)) continue;
    // The price paid plots on that outcome's own line, and should land on or
    // just above it: the bot pays the ask while the line is the mid, so the
    // offset is the spread it crossed.
    marks.push({
      t: e.ts,
      value: e.price,
      color: e.kind === 'fill' ? '#4ade80' : '#fbbf24',
      r: e.kind === 'fill' ? 4 : 3,
      label: e.kind === 'fill' ? `${e.outcome} ${e.price.toFixed(2)}` : undefined,
    });
  }

  // Bid and ask are drawn thin around each mid, so the band between them is
  // the spread that side is quoting — the cost of entering it, visible rather
  // than inferred. Drawn before the mids so the mids sit on top.
  const lines = [
    { values: upLow, color: 'rgba(56,189,248,.35)', label: '', width: 1 },
    { values: upTop, color: 'rgba(56,189,248,.35)', label: '', width: 1 },
    { values: downLow, color: 'rgba(244,114,182,.35)', label: '', width: 1 },
    { values: downTop, color: 'rgba(244,114,182,.35)', label: '', width: 1 },
    { values: up, color: '#38bdf8', label: 'UP (YES)', width: 1.8 },
    { values: down, color: '#f472b6', label: 'DOWN (NO)', width: 1.8 },
  ];
  drawChart(canvas, {
    t0: openTime,
    dt,
    now: closeTime,
    tMin: openTime,
    tMax: closeTime,
    lines,
    // Scaled to the quotes, not pinned to 0–1.
    //
    // The two legs are complements, so a fixed full-range axis spends most of
    // its height on prices the market never showed and flattens the whole
    // window into two lines against the frame. Letting the range follow the
    // book turns a 0.37/0.63 window into a readable chart, and the even line
    // is kept in the scale so the axis can never drift somewhere that hides
    // which side was favoured.
    hlines: [{ value: 0.5, color: '#2b3648', dash: [3, 3], label: 'even' }],
    marks,
    format: (v) => v.toFixed(2),
    xLeftLabel: 'open',
    xRightLabel: 'close',
    emptyLabel: 'no book recorded for this window',
  });
  setHTML(
    $('trail-legend'),
    legend([
      { color: '#38bdf8', label: 'UP (YES) mid' },
      { color: '#f472b6', label: 'DOWN (NO) mid' },
      { color: 'rgba(255,255,255,.35)', label: 'bid–ask each side' },
      { color: '#fbbf24', label: 'live order' },
      { color: '#4ade80', label: 'live fill' },
      { color: '#c792ea', label: 'shadow entry' },
    ]),
  );
}

/**
 * The trail payload for the window being inspected, and which side is shown.
 *
 * Kept so the tabs can switch between them without re-fetching: both trails
 * arrive together, and a refetch on every click would make the popup feel
 * like it was loading rather than toggling.
 */
let lastTrailPayload = null;
let trailSide = 'live';

function showTrailSide(side) {
  trailSide = side;
  $('tab-live').classList.toggle('on', side === 'live');
  $('tab-shadow').classList.toggle('on', side === 'shadow');
  const p = lastTrailPayload;
  if (!p) return;
  const t = side === 'shadow' ? p.shadowTrail : p;
  if (side === 'shadow' && !t) {
    setHTML($('trail-body'), '<tr class="empty"><td colspan="7">No shadow trail for this window — it ran before the shadow kept one, or the shadow never saw it.</td></tr>');
    setText($('trail-tab-note'), '');
    return;
  }
  setText(
    $('trail-tab-note'),
    side === 'shadow'
      ? 'what the alternative configuration decided, tick by tick — it never traded'
      : 'what the bot actually did with money',
  );
  renderTrail(t ?? { events: [] });
}

$('tab-live').addEventListener('click', () => showTrailSide('live'));
$('tab-shadow').addEventListener('click', () => showTrailSide('shadow'));

function renderTrail(trail) {
  const ev = trail.events ?? [];
  const orders = ev.filter((e) => e.kind === 'order').length;
  const fills = ev.filter((e) => e.kind === 'fill');
  const filled = fills.reduce((a, e) => a + (e.shares ?? 0), 0);
  setText(
    $('trail-sub'),
    `${ev.length} recorded moments · ${orders} order${orders === 1 ? '' : 's'} sent · ` +
      `${filled} share${filled === 1 ? '' : 's'} filled` +
      (orders === 0 ? ' — the bot watched this window without entering' : ''),
  );

  const label = { look: 'look', order: 'ORDER', fill: 'FILL', settle: 'SETTLED' };
  setHTML(
    $('trail-body'),
    ev
      .slice()
      .reverse()
      .map((e) => {
        let what;
        if (e.kind === 'order') {
          what = `sent BUY ${e.shares} ${e.outcome} @ ${(e.price * 100).toFixed(0)}c — ${escapeHtml(e.reason ?? '')}`;
        } else if (e.kind === 'fill') {
          what = `filled ${e.shares} ${e.outcome} @ ${(e.price * 100).toFixed(0)}c (fee ${usd(e.feeUsd ?? 0)})`;
        } else if (e.kind === 'settle') {
          what = `settled ${e.winner === 'YES' ? 'UP' : 'DOWN'} · P&L ${usd(e.pnlUsd ?? 0)}`;
        } else {
          what = escapeHtml(e.blockedBy ?? 'would enter');
        }
        return `<tr class="ev-${e.kind}${e.qualified ? ' qualified' : ''}">
          <td>${e.tau === undefined ? '—' : `${e.tau.toFixed(1)}s`}</td>
          <td class="ev">${label[e.kind] ?? e.kind}</td>
          <td class="num">${e.marginUsd === undefined ? '' : usd(e.marginUsd, 1)}</td>
          <td class="num">${e.flipMoveUsd === undefined || e.flipMoveUsd === null ? '' : usd(Math.abs(e.flipMoveUsd), 0)}</td>
          <td class="num">${e.pUp === undefined ? '' : pct(e.pUp)}</td>
          <td class="num">${e.book === undefined || e.book === null ? '' : pct(e.book)}</td>
          <td>${what}</td>
        </tr>`;
      })
      .join(''),
  );
}

// Every row in the resolved-windows table opens its own entry points. This is
// the only window selector: the chart is fixed to the window in progress, so
// history is inspected here rather than by paging the chart backwards.
$('journal-body').addEventListener('click', (ev) => {
  const row = ev.target.closest('tr.pick');
  if (row) void openTrail(Number(row.dataset.close));
});

const closeTrail = () => {
  $('trail-modal').hidden = true;
};
$('trail-close').addEventListener('click', closeTrail);
// Click-outside and Escape both dismiss — a modal over a live trading page must
// never be something you have to hunt to get rid of.
$('trail-modal').addEventListener('click', (ev) => {
  if (ev.target === $('trail-modal')) closeTrail();
});
window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') closeTrail();
});

// Canvas is sized in device pixels, so a resize needs an explicit redraw.
window.addEventListener('resize', () => renderCharts(true));



function renderWindow(w, band) {
  const empty = $('hero-empty');
  const body = $('hero-body');
  if (!w) {
    empty.hidden = false;
    body.hidden = true;
    $('hero').classList.remove('entry');
    return;
  }
  empty.hidden = true;
  body.hidden = false;

  // The border lights up only inside the entry band — the one interval where
  // the bot can actually act.
  $('hero').classList.toggle('entry', w.inEntryWindow);

  // Hold the last reading through a gap rather than blanking the panel, but
  // only within the same window — a different slug has a different strike, so
  // carrying the numbers across would be wrong, not merely stale.
  if (w.hasReading) {
    lastReading = { slug: w.slug, at: lastPayload?.ts ?? Date.now(), panel: w };
  } else if (lastReading && lastReading.slug !== w.slug) {
    lastReading = null;
  }
  const shown = w.hasReading ? w : lastReading?.panel ?? null;
  const staleMs = w.hasReading ? 0 : (lastPayload?.ts ?? 0) - (lastReading?.at ?? 0);


  // The venue's exact string, so there is never a question of which market.
  setText($('slug'), w.question || w.slug);
  setText($('tau'), w.secondsToExpiry.toFixed(0));

  const banked = (w.hasReading ? w.lockedFraction : lastReading?.panel.lockedFraction) ?? 0;
  $('banked-bar').style.width = `${Math.min(100, banked * 100)}%`;
  setText($('banked-pct'), shown === null || shown.lockedFraction === null ? '—' : pct(banked));

  // Coverage qualifies everything above it: a 97% lock-in on 60% coverage is
  // not a 97% lock-in, so it is shown next to the number it undermines.
  const cov = shown?.coverage ?? null;
  const covEl = $('coverage-note');
  if (cov === null) {
    covEl.textContent = '';
  } else if (cov >= 0.98) {
    covEl.textContent = `coverage ${pct(cov)}`;
    covEl.className = 'muted';
  } else {
    covEl.textContent = `coverage ${pct(cov)} — realised window has gaps`;
    covEl.className = '';
    covEl.style.color = 'var(--warn)';
  }

  $('verdict').hidden = shown === null;
  $('versus').hidden = shown === null;
  $('no-reading').hidden = shown !== null;

  const side = $('side');
  side.textContent = shown?.standing ?? '—';
  side.className = `side ${shown?.standing === 'UP' ? 'up' : shown?.standing === 'DOWN' ? 'down' : ''}`;

  // A genuinely infinite flip move only happens at the close, where the window
  // is settling and there is nothing left to enter.
  const flip = shown?.flipMoveUsd ?? null;
  setText($('flip'), shown === null ? '—' : flip === null ? '—' : usd(Math.abs(flip), 0));
  setText(
    $('flip-label'),
    shown === null
      ? 'average move needed to flip it'
      : flip === null
        ? 'settling — nothing can flip it now'
        : staleMs > 0
          ? `average move needed to flip it · last reading ${(staleMs / 1000).toFixed(0)}s ago`
          : 'average move needed to flip it',
  );
  // The whole verdict dims while it is being held, so a carried-over number can
  // never be read as a live one.
  const dim = shown !== null && staleMs > 0;
  $('verdict').classList.toggle('stale', dim);
  $('versus').classList.toggle('stale', dim);

  const model = shown?.pUp ?? null;
  const book = w.marketImplied;
  $('model-bar').style.width = `${(model ?? 0) * 100}%`;
  $('book-bar').style.width = `${(book ?? 0) * 100}%`;
  setText($('model-val'), pct(model, 1));
  setText($('book-val'), pct(book, 1));

  setText($('strike'), price(w.strike));
  setText($('expected'), price(shown?.expectedSettlement ?? null));
  setText($('margin'), shown === null ? '—' : usd(shown.marginUsd, 1));

  // Both margins are measured the same way — current minus open, each on its
  // own series — so the gap between them is the TWAP's lag and nothing else. A
  // disagreement in sign is the setup the whole strategy is built on, so it is
  // called out rather than left to be spotted by comparing two minus signs.
  const spotM = w.spotMarginUsd;
  const twapM = w.twapMarginUsd;
  setText($('spot-margin'), spotM === null ? '—' : usd(spotM, 1));
  setText($('twap-margin'), twapM === null ? '—' : usd(twapM, 1));
  const gapEl = $('margin-gap');
  if (spotM === null || twapM === null) {
    setText(gapEl, '—');
    gapEl.className = '';
  } else if (spotM >= 0 !== twapM >= 0) {
    setText(gapEl, `${usd(spotM - twapM, 1)}  ⚠ sign split`);
    gapEl.className = 'split';
  } else {
    setText(gapEl, usd(spotM - twapM, 1));
    gapEl.className = '';
  }
  setText($('held'), w.heldShares > 0 ? `${w.heldShares} ${w.heldOutcome}` : 'flat');

  const status = $('status');
  if (w.suspect) {
    status.textContent = `refused as implausible — ${w.blockedBy}`;
    status.className = 'status warn';
  } else if (w.heldShares > 0) {
    status.textContent = `holding ${w.heldShares} ${w.heldOutcome} to settlement`;
    status.className = 'status hold';
  } else if (w.blockedBy === null) {
    status.textContent = 'entering';
    status.className = 'status go';
  } else {
    status.textContent = w.blockedBy;
    status.className = 'status';
  }
}

function renderHealth(h) {
  // Precision here is deliberately coarse. These are *state* indicators — is
  // the basis slow-moving, are the feeds keeping up — and rendering them to the
  // cent and the millisecond rebuilt the whole row on every frame for digits
  // that change faster than anyone can read them.
  const chips = [
    { k: 'basis', v: usd(h.basisUsd, 0), ok: true },
    { k: 'basis drift', v: h.basisMadUsd < 0 ? '—' : usd(h.basisMadUsd, 1), ok: h.basisMadUsd >= 0 && h.basisMadUsd < 3 },
    { k: 'binance', v: ms(h.forecastAgeMs), ok: h.forecastAgeMs >= 0 && h.forecastAgeMs < 1500 },
    { k: 'chainlink', v: ms(h.settlementAgeMs), ok: h.settlementAgeMs >= 0 && h.settlementAgeMs < 5000 },
    { k: 'tracker', v: h.trackerReady ? 'ready' : 'warming', ok: h.trackerReady },
    { k: 'volatility', v: h.volatilityReady ? 'ready' : 'warming', ok: h.volatilityReady },
  ];
  setHTML(
    $('health'),
    chips
      .map((c) => `<span class="chip ${c.ok ? 'ok' : 'bad'}"><span class="k">${c.k}</span><span>${c.v}</span></span>`)
      .join(''),
  );
}

/**
 * The live strategy and its shadow, on one comparison.
 *
 * Both rows are scored the same way and on the same windows, so the columns are
 * directly comparable — which is the only reason to show a shadow at all.
 *
 * The live row's break-even comes from the journal rather than from the session
 * totals, because average price is a per-trade quantity: dividing session P&L
 * by session stake would weight a $150 window the same as a $15 one.
 */
function renderShadow(shadow, journal) {
  const panel = $('shadow-panel');
  if (!shadow) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  setText($('shadow-label'), `— ${shadow.label}`);

  // Taken from the server's full-journal totals rather than from the snapshot's
  // journal: that list is capped at 60 rows, so the live row was computed over
  // a different window set than the shadow sitting beside it. Net of fees on
  // both sides — the journal stores resolution P&L gross and the fee
  // separately, so a raw sum would show the live side its winnings without its
  // costs.
  const lt = lastPayload?.liveTotals ?? {
    trades: 0, wins: 0, losses: 0, shares: 0, stakedUsd: 0, feesUsd: 0,
    netPnlUsd: 0, avgPrice: null, winRate: null,
  };

  // The live row is named for what it *does*, not for the fact that it trades.
  // "live" alone was ambiguous the moment the strategy could be inverted: the
  // word means "whichever one is trading", and that changed underneath the
  // label once already.
  const liveName = lastPayload?.liveLabel ?? 'live';
  const rows = [
    {
      name: liveName,
      traded: lt.trades,
      wins: lt.wins,
      losses: lt.losses,
      winRate: lt.winRate,
      breakEven: lt.avgPrice,
      fees: lt.feesUsd,
      pnl: lt.netPnlUsd,
    },
    {
      name: shadow.label,
      traded: shadow.traded,
      wins: shadow.wins,
      losses: shadow.losses,
      winRate: shadow.winRate,
      breakEven: shadow.avgPrice,
      fees: shadow.feesUsd,
      pnl: shadow.pnlUsd,
    },
  ];

  setHTML(
    $('shadow-body'),
    rows
      .map((r) => {
        // In contested mode the price paid *is* the accuracy the position must
        // beat, so the edge is the one number that says whether it is working.
        const edge = r.winRate === null || r.breakEven === null ? null : r.winRate - r.breakEven;
        const cls = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
        return (
          `<tr><td>${r.name}</td>` +
          `<td class="num">${r.traded}</td>` +
          `<td class="num">${r.wins}W / ${r.losses}L</td>` +
          `<td class="num">${pct(r.winRate, 1)}</td>` +
          `<td class="num">${pct(r.breakEven, 1)}</td>` +
          `<td class="num ${edge === null ? '' : cls(edge)}">${
            edge === null ? '—' : `${edge > 0 ? '+' : ''}${(edge * 100).toFixed(1)} pts`
          }</td>` +
          `<td class="num">${usd(r.fees)}</td>` +
          `<td class="num ${cls(r.pnl)}">${usd(r.pnl)}</td></tr>`
        );
      })
      .join(''),
  );

  setText(
    $('shadow-note'),
    `Both rows cover every resolved window on file (${lt.trades} live trades, ${shadow.traded} shadow). ` +
      'The shadow never trades: it is scored on the same windows with ' +
      `${shadow.label} and fills in full at its own limit, so it is flattered ` +
      'by the spread the live side actually crosses. Treat a small lead as noise.',
  );
}

function renderSession(s) {
  const acc = s.modelAccuracy;
  const stats = [
    { label: 'windows', value: `${s.traded}/${s.windows}`, cls: '' },
    { label: 'record', value: `${s.wins}W / ${s.losses}L`, cls: '' },
    // Gross, fees and net together. `pnlUsd` is already net; showing it beside
    // a fee figure without saying so is what let a gross number be read as net
    // for as long as it was.
    { label: 'gross P&L', value: usd(s.pnlUsd + s.feesUsd), cls: '' },
    { label: 'fees paid', value: `−${usd(s.feesUsd).replace('−', '')}`, cls: s.feesUsd > 0 ? 'neg' : '' },
    { label: 'P&L after fees', value: usd(s.pnlUsd), cls: s.pnlUsd > 0 ? 'pos' : s.pnlUsd < 0 ? 'neg' : '' },
    { label: 'equity', value: usd(s.equityUsd), cls: '' },
    { label: `model (${s.lockedWindows})`, value: acc === null ? '—' : pct(acc, 1), cls: '' },
    { label: 'loss streak', value: String(s.consecutiveLosses), cls: s.consecutiveLosses > 0 ? 'neg' : '' },
  ];
  if (s.pausedMs > 0) {
    stats.push({ label: 'paused', value: `${Math.ceil(s.pausedMs / 60000)}m`, cls: 'neg' });
  }
  setHTML(
    $('session'),
    stats
      .map((x) => `<div class="stat"><span class="label">${x.label}</span><span class="value ${x.cls}">${x.value}</span></div>`)
      .join(''),
  );

  // Accuracy alone is misleading at these prices, so the bar it has to clear is
  // printed next to it rather than left for the reader to work out.
  setText($('breakeven'),
    s.traded === 0
      ? 'No fills yet. Model accuracy is scored over every window the model committed on, traded or not.'
      : `Settlement pays gross; the venue's fee (shares × 0.07 × p × (1−p)) is charged at fill. ` +
        `${usd(s.pnlUsd + s.feesUsd)} gross − ${usd(s.feesUsd)} fees = ${usd(s.pnlUsd)} net, over ${s.traded} traded windows. ` +
        'Break-even accuracy is roughly the entry price, not 50%.');
}

/**
 * Which page of the journal the table is showing, and the rows on it.
 *
 * Page 0 comes from the snapshot so it updates as windows resolve. Any other
 * page is fetched and then left alone — re-rendering it from the snapshot on
 * the next frame would throw the reader back to the newest rows mid-scroll.
 */
let journalPage = 0;
let journalTotal = 0;
let journalRows = [];
let lastJournalLen = -1;
const JOURNAL_PAGE_SIZE = 60;

/** Ask the file how many windows exist, so the pager knows its bounds. */
async function refreshJournalTotal() {
  const qs = new URLSearchParams({ offset: '0', limit: '1' });
  if (TOKEN) qs.set('token', TOKEN);
  try {
    const res = await fetch(`/api/journal?${qs}`);
    if (!res.ok) return;
    const body = await res.json();
    journalTotal = body.total ?? 0;
    renderPager();
  } catch {
    /* the pager keeps its last known bounds */
  }
}

function renderPager() {
  const pages = Math.max(1, Math.ceil(journalTotal / JOURNAL_PAGE_SIZE));
  const from = journalPage * JOURNAL_PAGE_SIZE;
  setText(
    $('jrn-page'),
    journalTotal === 0
      ? 'no windows yet'
      : `${from + 1}–${Math.min(from + JOURNAL_PAGE_SIZE, journalTotal)} of ${journalTotal}`,
  );
  $('jrn-first').disabled = journalPage === 0;
  $('jrn-prev').disabled = journalPage === 0;
  $('jrn-next').disabled = journalPage >= pages - 1;
}

async function gotoJournalPage(page) {
  journalPage = Math.max(0, page);
  if (journalPage === 0) {
    // Back on the live page: the next snapshot repaints it.
    journalRows = lastPayload?.journal ?? [];
    journalTotal = Math.max(journalTotal, journalRows.length);
    renderJournal(journalRows, lastPayload?.shadowWindows);
    renderPager();
    return;
  }
  const qs = new URLSearchParams({ offset: String(journalPage * JOURNAL_PAGE_SIZE), limit: String(JOURNAL_PAGE_SIZE) });
  if (TOKEN) qs.set('token', TOKEN);
  try {
    const res = await fetch(`/api/journal?${qs}`);
    if (!res.ok) return;
    const body = await res.json();
    journalRows = body.rows ?? [];
    journalTotal = body.total ?? journalRows.length;
    // Older pages carry no shadow rows: those live in memory for the recent
    // windows only, so the columns show "—" rather than a stale match.
    renderJournal(journalRows, []);
    renderPager();
  } catch {
    /* leave the page as it is rather than blanking it */
  }
}

$('jrn-first').addEventListener('click', () => void gotoJournalPage(0));
$('jrn-prev').addEventListener('click', () => void gotoJournalPage(journalPage - 1));
$('jrn-next').addEventListener('click', () => void gotoJournalPage(journalPage + 1));

function renderJournal(rows, shadowWindows) {
  const body = $('journal-body');
  if (!rows.length) {
    setHTML(body, '<tr class="empty"><td colspan="13">No window has resolved yet.</td></tr>');
    return;
  }
  // Matched by close time, which is how both sides identify a window. A row
  // with no match shows "—" rather than a blank: the shadow having no opinion
  // and the shadow having declined are different things.
  const byClose = new Map((shadowWindows ?? []).map((w) => [w.closeTime, w]));
  setHTML(body, rows
    .map((e) => {
      const called = e.pUp === null ? '—' : e.pUp >= 0.5 ? 'UP' : 'DOWN';
      const calledTag = e.pUp === null ? '—' : `<span class="tag ${called === 'UP' ? 'up' : 'down'}">${called}</span>`;
      const winner = e.winner === 'YES' ? 'UP' : e.winner === 'NO' ? 'DOWN' : '—';
      const mark =
        e.modelCorrect === null ? '<span class="muted">—</span>'
          : e.modelCorrect ? '<span class="tick">✓</span>'
          : '<span class="cross">✕</span>';
      const net = e.pnlUsd - (e.feesUsd ?? 0);
      const pnlCls = net > 0 ? 'tick' : net < 0 ? 'cross' : 'muted';
      const note = e.traded
        ? `${e.shares} @ ${e.avgPrice === null ? '—' : e.avgPrice.toFixed(2)} · fee ${usd(e.feesUsd ?? 0)}`
        : (e.blockedBy ?? '');

      const sw = byClose.get(e.closeTime);
      let shadowCell = '<span class="muted">—</span>';
      let shadowPnl = '<span class="muted">—</span>';
      if (sw && sw.traded) {
        const tick = sw.won === null ? '' : sw.won ? ' <span class="tick">✓</span>' : ' <span class="cross">✕</span>';
        const side = sw.outcome === 'YES' ? 'UP' : 'DOWN';
        shadowCell = `<span class="tag ${sw.outcome === 'YES' ? 'up' : 'down'}">${side}</span> ` +
          `${sw.avgPrice === null ? '' : sw.avgPrice.toFixed(2)}${tick}`;
        shadowPnl = `<span class="${sw.pnlUsd > 0 ? 'tick' : sw.pnlUsd < 0 ? 'cross' : 'muted'}">${usd(sw.pnlUsd)}</span>`;
      } else if (sw) {
        // It saw the window and stood down; saying why is the whole point of
        // showing a row the shadow did not trade.
        shadowCell = `<span class="muted">${escapeHtml(sw.blockedBy ?? 'no entry')}</span>`;
      }
      return `<tr class="pick" data-close="${e.closeTime}">
        <td class="muted">${etTime(e.closeTime - 300_000)}-${etTime(e.closeTime)}</td>
        <td>${e.decidedAtTau === null ? '—' : e.decidedAtTau.toFixed(1) + 's'}</td>
        <td>${e.lockedFraction === null ? '—' : pct(e.lockedFraction)}</td>
        <td class="num">${usd(e.marginUsd, 1)}</td>
        <td class="num">${e.flipMoveUsd === null ? '—' : usd(Math.abs(e.flipMoveUsd), 0)}</td>
        <td class="num">${pct(e.pUp, 0)}</td>
        <td class="num">${pct(e.marketImplied, 0)}</td>
        <td>${calledTag}</td>
        <td>${winner} ${mark}</td>
        <td class="num ${pnlCls}">${e.traded ? usd(e.pnlUsd - (e.feesUsd ?? 0)) : '—'}</td>
        <td class="shadow-col">${shadowCell}</td>
        <td class="num shadow-col">${shadowPnl}</td>
        <td class="muted">${escapeHtml(note)}</td>
      </tr>`;
    })
    .join(''));
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/* ── the one control ─────────────────────────────────────────────── */
$('kill').addEventListener('click', async () => {
  if (!confirm('Stop opening new positions? Existing ones still settle.')) return;
  await fetch('/api/command' + (TOKEN ? `?token=${encodeURIComponent(TOKEN)}` : ''), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'kill' }),
  });
});

connect();
