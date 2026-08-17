/**
 * Minimal canvas line charts.
 *
 * No library and no build step — the bot serves three static files, and adding
 * a charting dependency would mean a bundler, a CSP exception, or a CDN the
 * page cannot reach. The whole renderer is one function.
 *
 * Two conventions carry meaning:
 *
 *  - **`null` breaks the line.** A gap in the data is drawn as a gap, never as
 *    a straight segment across it. A dead feed must not look like a flat price.
 *  - **The x domain is given, not inferred.** The page draws one market window
 *    at a time, so the axis runs from that window's open to its close even
 *    where data is missing at either end. Letting the data define the domain
 *    would silently rescale every window to a different width and make two
 *    windows impossible to compare by eye.
 */

const AXIS = '#8397ae';
const GRID = '#1d2634';
const BOUNDARY = '#2b3648';

/**
 * @param {HTMLCanvasElement} canvas
 * @param {{
 *   t0:number, dt:number, now:number,
 *   lines: {values:(number|null)[], color:string, width?:number, dash?:number[], label:string, step?:boolean}[],
 *   closes?: number[],
 *   bands?: {from:number, to:number, fill:string, label?:string}[],
 *   hlines?: {value:number, color:string, dash?:number[], label?:string}[],
 *   marks?: {t:number, value:number, color:string, r?:number, label?:string, square?:boolean}[],
 *   tMin?: number, tMax?: number,
 *   format: (v:number)=>string,
 *   yMin?: number, yMax?: number,
 * }} cfg
 */
export function drawChart(canvas, cfg) {
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth;
  const cssH = canvas.clientHeight;
  if (cssW === 0 || cssH === 0) return;
  if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
    canvas.width = cssW * dpr;
    canvas.height = cssH * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const padL = 58;
  const padR = 8;
  const padT = 10;
  const padB = 20;
  const w = cssW - padL - padR;
  const h = cssH - padT - padB;
  if (w <= 0 || h <= 0) return;

  // ── y range over every finite point in every series ──────────────
  const n = Math.max(...cfg.lines.map((l) => l.values.length), 1);
  const tAt = (i) => cfg.t0 + i * cfg.dt;
  const tStart = cfg.tMin ?? cfg.t0;
  const tEnd = Math.max(cfg.tMax ?? tAt(n - 1), tStart + cfg.dt);

  let lo = cfg.yMin ?? Infinity;
  let hi = cfg.yMax ?? -Infinity;
  if (cfg.yMin === undefined || cfg.yMax === undefined) {
    // Only points inside the visible window may set the scale, or one window's
    // chart would be squashed by a spike in a neighbouring one.
    for (const line of cfg.lines) {
      for (let i = 0; i < line.values.length; i++) {
        const v = line.values[i];
        if (v === null || !Number.isFinite(v)) continue;
        const t = tAt(i);
        if (t < tStart || t > tEnd) continue;
        if (cfg.yMin === undefined && v < lo) lo = v;
        if (cfg.yMax === undefined && v > hi) hi = v;
      }
    }
    for (const hl of cfg.hlines ?? []) {
      // The strike belongs on the scale even when price never reached it.
      if (cfg.yMin === undefined && hl.value < lo) lo = hl.value;
      if (cfg.yMax === undefined && hl.value > hi) hi = hl.value;
    }
    // Marks set the scale too, or they are silently culled for falling outside
    // it. An entry is always at the *ask* while the line it belongs to is the
    // *mid*, so a mark sits just outside the series by construction — and the
    // one that vanishes is the trade, which is the thing worth seeing.
    for (const m of cfg.marks ?? []) {
      if (!Number.isFinite(m.value)) continue;
      if (m.t < tStart || m.t > tEnd) continue;
      if (cfg.yMin === undefined && m.value < lo) lo = m.value;
      if (cfg.yMax === undefined && m.value > hi) hi = m.value;
    }
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    ctx.fillStyle = AXIS;
    ctx.font = '12px system-ui, sans-serif';
    ctx.fillText(cfg.emptyLabel ?? 'waiting for data…', padL, padT + h / 2);
    return;
  }
  if (hi - lo < 1e-9) {
    // A flat series still deserves a readable axis rather than a divide by zero.
    const pad = Math.max(Math.abs(hi) * 1e-4, 0.5);
    lo -= pad;
    hi += pad;
  } else {
    const pad = (hi - lo) * 0.08;
    lo -= pad;
    hi += pad;
  }

  const x = (t) => padL + ((t - tStart) / (tEnd - tStart)) * w;
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * h;

  // ── shaded regions (the averaging window, the entry band) ────────
  for (const band of cfg.bands ?? []) {
    const x0 = Math.max(padL, x(band.from));
    const x1 = Math.min(padL + w, x(band.to));
    if (x1 <= x0) continue;
    ctx.fillStyle = band.fill;
    ctx.fillRect(x0, padT, x1 - x0, h);
    if (band.label) {
      ctx.fillStyle = AXIS;
      ctx.font = '9px ui-monospace, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(band.label, x0 + 3, padT + 2);
    }
  }

  // ── horizontal grid + y labels ───────────────────────────────────
  ctx.font = '10px ui-monospace, monospace';
  ctx.textBaseline = 'middle';
  for (let k = 0; k <= 4; k++) {
    const v = lo + ((hi - lo) * k) / 4;
    const yy = Math.round(y(v)) + 0.5;
    ctx.strokeStyle = GRID;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, yy);
    ctx.lineTo(padL + w, yy);
    ctx.stroke();
    ctx.fillStyle = AXIS;
    ctx.textAlign = 'right';
    ctx.fillText(cfg.format(v), padL - 6, yy);
  }

  // ── window boundaries ────────────────────────────────────────────
  for (const c of cfg.closes ?? []) {
    if (c < tStart || c > tEnd) continue;
    const xx = Math.round(x(c)) + 0.5;
    ctx.strokeStyle = BOUNDARY;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(xx, padT);
    ctx.lineTo(xx, padT + h);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // ── horizontal reference lines ───────────────────────────────────
  for (const hl of cfg.hlines ?? []) {
    if (hl.value < lo || hl.value > hi) continue;
    const yy = Math.round(y(hl.value)) + 0.5;
    ctx.strokeStyle = hl.color;
    ctx.lineWidth = 1;
    ctx.setLineDash(hl.dash ?? []);
    ctx.beginPath();
    ctx.moveTo(padL, yy);
    ctx.lineTo(padL + w, yy);
    ctx.stroke();
    ctx.setLineDash([]);
    if (hl.label) {
      ctx.fillStyle = hl.color;
      ctx.font = '9px ui-monospace, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(hl.label, padL + 4, yy - 2);
    }
  }

  // ── the series ───────────────────────────────────────────────────
  for (const line of cfg.lines) {
    ctx.strokeStyle = line.color;
    ctx.lineWidth = line.width ?? 1.5;
    ctx.setLineDash(line.dash ?? []);
    ctx.lineJoin = 'round';
    ctx.beginPath();
    let drawing = false;
    let prevY = 0;
    for (let i = 0; i < line.values.length; i++) {
      const v = line.values[i];
      const t = tAt(i);
      if (t < tStart || t > tEnd) {
        drawing = false;
        continue;
      }
      if (v === null || !Number.isFinite(v)) {
        drawing = false; // a gap is a gap
        continue;
      }
      const xx = x(t);
      const yy = y(v);
      if (!drawing) {
        ctx.moveTo(xx, yy);
        drawing = true;
      } else if (line.step) {
        // The strike is constant within a window and jumps at the boundary;
        // interpolating between windows would draw a ramp that never happened.
        ctx.lineTo(xx, prevY);
        ctx.lineTo(xx, yy);
      } else {
        ctx.lineTo(xx, yy);
      }
      prevY = yy;
    }
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // ── point markers ────────────────────────────────────────────────
  // Drawn last so an order sitting on the price line is never hidden by it.
  // These are single moments, not a series: an order went out *here*, at this
  // price. Interpolating them into a line would invent events between them.
  for (const m of cfg.marks ?? []) {
    if (!Number.isFinite(m.value) || m.t < tStart || m.t > tEnd) continue;
    if (m.value < lo || m.value > hi) continue;
    const xx = x(m.t);
    const yy = y(m.value);
    ctx.beginPath();
    // A square reads as a different series at a glance, which a second colour
    // alone does not once several marks overlap.
    if (m.square) {
      const r = m.r ?? 3.5;
      ctx.rect(xx - r, yy - r, r * 2, r * 2);
    } else {
      ctx.arc(xx, yy, m.r ?? 3.5, 0, Math.PI * 2);
    }
    ctx.fillStyle = m.color;
    ctx.fill();
    // A ring keeps the dot legible where it overlaps a line of similar colour.
    ctx.strokeStyle = '#0d131c';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    if (m.label) {
      ctx.fillStyle = m.color;
      ctx.font = '9px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(m.label, xx, yy - 5);
    }
  }

  // ── time axis: minutes ago ───────────────────────────────────────
  ctx.fillStyle = AXIS;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.fillText(cfg.xLeftLabel ?? `${Math.round((tEnd - tStart) / 60000)}m ago`, padL, padT + h + 5);
  ctx.textAlign = 'right';
  ctx.fillText(cfg.xRightLabel ?? 'now', padL + w, padT + h + 5);
}

/** Legend markup for a chart, matching the line styles. */
export function legend(entries) {
  return entries
    .map(
      (e) =>
        `<span class="leg"><i style="background:${e.color};${e.dash ? 'opacity:.9;height:0;border-top:2px dashed ' + e.color : ''}"></i>${e.label}</span>`,
    )
    .join('');
}
