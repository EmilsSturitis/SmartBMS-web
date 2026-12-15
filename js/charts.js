// charts.js - small canvas charts (no dependencies, works offline).
import { COLORS } from "./model.js";

const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";

function setup(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return null;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function niceStep(span, target) {
  const raw = span / Math.max(1, target), mag = 10 ** Math.floor(Math.log10(raw || 1));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * mag >= raw) return m * mag;
  return 10 * mag;
}

const TIME_STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600].map((s) => s * 1000);
const pad2 = (n) => String(n).padStart(2, "0");
function timeLabel(t, step) {
  const d = new Date(t);
  return step < 60000 ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}` : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function message(ctx, w, h, text) {
  ctx.fillStyle = COLORS.muted;
  ctx.font = `13px ${FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, w / 2, h / 2);
}

/**
 * series: [{name, color, t: [ms], y: [number|null]}]
 * opts: {unit, zero: bool, windowMs, legend: bool}
 */
export function lineChart(canvas, series, opts = {}) {
  const c = setup(canvas);
  if (!c) return;
  const { ctx, w, h } = c;
  const windowMs = opts.windowMs ?? 2 * 3600e3;
  const tEnd = Math.max(...series.map((s) => s.t[s.t.length - 1] ?? -Infinity));
  const lines = [];
  for (const s of series) {
    const pts = [];
    for (let k = 0; k < s.t.length; k++) if (s.t[k] >= tEnd - windowMs) pts.push([s.t[k], s.y[k]]);
    if (pts.length >= 2) lines.push({ ...s, pts });
  }
  if (!lines.length) return message(ctx, w, h, "collecting…");

  let t0 = Infinity, t1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const l of lines) for (const [t, y] of l.pts) {
    t0 = Math.min(t0, t); t1 = Math.max(t1, t);
    if (y != null && Number.isFinite(y)) { y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  }
  if (!Number.isFinite(y0)) return message(ctx, w, h, "no values");
  if (opts.zero) { y0 = Math.min(y0, 0); y1 = Math.max(y1, 0); }
  if (y1 - y0 < 1e-9) { y0 -= 0.5; y1 += 0.5; }
  const ypad = (y1 - y0) * 0.08;
  y0 -= ypad; y1 += ypad;

  const showEnds = lines.length >= 2 && lines.length <= 4;
  const left = 44, right = showEnds ? 54 : 10, top = opts.legend && lines.length >= 2 ? 22 : 8, bottom = 20;
  const pw = w - left - right, ph = h - top - bottom;
  const X = (t) => left + ((t - t0) / Math.max(1, t1 - t0)) * pw;
  const Y = (y) => top + (1 - (y - y0) / (y1 - y0)) * ph;

  ctx.font = `11px ${FONT}`;
  ctx.lineWidth = 1;
  // y grid
  const ys = niceStep(y1 - y0, Math.max(2, Math.floor(ph / 40)));
  const ydec = Math.max(0, -Math.floor(Math.log10(ys) + 1e-9));
  ctx.textAlign = "right"; ctx.textBaseline = "middle";
  for (let y = Math.ceil(y0 / ys) * ys; y <= y1; y += ys) {
    ctx.strokeStyle = COLORS.grid;
    ctx.beginPath(); ctx.moveTo(left, Y(y)); ctx.lineTo(left + pw, Y(y)); ctx.stroke();
    ctx.fillStyle = COLORS.muted;
    ctx.fillText(y.toFixed(Math.min(ydec, 3)), left - 5, Y(y));
  }
  if (opts.unit) { ctx.textAlign = "left"; ctx.textBaseline = "top"; ctx.fillText(opts.unit, 2, 2); }
  // time grid
  const span = t1 - t0, maxTicks = Math.max(2, Math.floor(pw / 70));
  const step = TIME_STEPS.find((s) => span / s <= maxTicks) ?? TIME_STEPS[TIME_STEPS.length - 1];
  ctx.textAlign = "center"; ctx.textBaseline = "top";
  const tz = new Date().getTimezoneOffset() * 60000;
  for (let t = Math.ceil((t0 - tz) / step) * step + tz; t <= t1; t += step) {
    ctx.strokeStyle = COLORS.grid;
    ctx.beginPath(); ctx.moveTo(X(t), top); ctx.lineTo(X(t), top + ph); ctx.stroke();
    ctx.fillStyle = COLORS.muted;
    ctx.fillText(timeLabel(t, step), X(t), top + ph + 4);
  }
  if (opts.zero && y0 < 0 && y1 > 0) {
    ctx.strokeStyle = COLORS.muted;
    ctx.beginPath(); ctx.moveTo(left, Y(0)); ctx.lineTo(left + pw, Y(0)); ctx.stroke();
  }
  // lines (thinned to ~1 point per pixel)
  ctx.lineWidth = 2; ctx.lineJoin = "round";
  const ends = [];
  for (const l of lines) {
    const stride = Math.max(1, Math.floor(l.pts.length / pw));
    ctx.strokeStyle = l.color;
    ctx.beginPath();
    let pen = false, last = null;
    for (let k = 0; k < l.pts.length; k += stride) {
      const [t, y] = l.pts[Math.min(k, l.pts.length - 1)];
      if (y == null || !Number.isFinite(y)) { pen = false; continue; }
      pen ? ctx.lineTo(X(t), Y(y)) : ctx.moveTo(X(t), Y(y));
      pen = true;
    }
    for (let k = l.pts.length - 1; k >= 0; k--) if (l.pts[k][1] != null) { last = l.pts[k]; break; }
    if (last && pen) ctx.lineTo(X(last[0]), Y(last[1]));
    ctx.stroke();
    if (last) ends.push({ y: Y(last[1]), name: l.name, color: l.color });
  }
  // direct end labels, nudged apart so they never overlap
  if (showEnds) {
    ends.sort((a, b) => a.y - b.y);
    const gap = 13, ys2 = [];
    for (const e of ends) ys2.push(Math.max(e.y, ys2.length ? ys2[ys2.length - 1] + gap : -Infinity));
    const over = ys2[ys2.length - 1] - (h - 6); // pushed past the bottom: shift the stack up
    for (let k = ys2.length - 1; over > 0 && k >= 0; k--) ys2[k] = Math.min(ys2[k], k === ys2.length - 1 ? h - 6 : ys2[k + 1] - gap);
    ctx.font = `11px ${FONT}`; ctx.textAlign = "left"; ctx.textBaseline = "middle";
    ends.forEach((e, k) => { ctx.fillStyle = COLORS.text; ctx.fillText(e.name, left + pw + 6, Math.max(6, ys2[k])); });
  }
  if (opts.legend && lines.length >= 2) {
    let x = left;
    ctx.font = `11px ${FONT}`; ctx.textBaseline = "middle"; ctx.textAlign = "left";
    for (const l of lines) {
      ctx.fillStyle = l.color; ctx.fillRect(x, 7, 12, 4);
      ctx.fillStyle = COLORS.text; ctx.fillText(l.name, x + 16, 9);
      x += 26 + ctx.measureText(l.name).width;
      if (x > w - 40) break;
    }
  }
}

/** Cell voltage bars; balancing cells get a white outline. */
export function cellBars(canvas, cells, balancing = [], color = "#338ced") {
  const c = setup(canvas);
  if (!c) return;
  const { ctx, w, h } = c;
  if (!cells.length) return message(ctx, w, h, "no cell data");
  const n = cells.length, vmin = Math.min(...cells), vmax = Math.max(...cells);
  const avg = cells.reduce((a, b) => a + b, 0) / n;
  const span = Math.max(vmax - vmin, 0.02), lo = vmin - span * 1.2, hi = vmax + span * 1.6;
  const left = 4, right = 4, top = 4, bottom = 18, pw = w - left - right, ph = h - top - bottom;
  const Y = (v) => top + (1 - (v - lo) / (hi - lo)) * ph;
  const bw = pw / n;
  const vertical = bw < 34;
  ctx.strokeStyle = COLORS.muted; ctx.setLineDash([4, 3]); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(left, Y(avg)); ctx.lineTo(left + pw, Y(avg)); ctx.stroke();
  ctx.setLineDash([]);
  cells.forEach((v, k) => {
    const x = left + k * bw + bw * 0.15, bwi = bw * 0.7;
    ctx.fillStyle = color;
    ctx.fillRect(x, Y(v), bwi, top + ph - Y(v));
    if (balancing.includes(k + 1)) { ctx.strokeStyle = COLORS.text; ctx.lineWidth = 2; ctx.strokeRect(x + 1, Y(v) + 1, bwi - 2, top + ph - Y(v) - 2); }
    const isMax = vmax !== vmin && v === vmax, isMin = vmax !== vmin && v === vmin;
    ctx.fillStyle = isMax ? COLORS.warn : isMin ? COLORS.serious : COLORS.text;
    ctx.font = `${isMax || isMin ? "bold " : ""}${vertical ? 10 : 11}px ${FONT}`;
    const label = v.toFixed(3);
    if (vertical) {
      ctx.save(); ctx.translate(x + bwi / 2, Y(v) - 4); ctx.rotate(-Math.PI / 2);
      ctx.textAlign = "left"; ctx.textBaseline = "middle"; ctx.fillText(label, 0, 0); ctx.restore();
    } else {
      ctx.textAlign = "center"; ctx.textBaseline = "bottom"; ctx.fillText(label, x + bwi / 2, Y(v) - 3);
    }
    ctx.fillStyle = COLORS.muted; ctx.font = `10px ${FONT}`; ctx.textAlign = "center"; ctx.textBaseline = "top";
    if (n <= 24 || k % 2 === 0) ctx.fillText(String(k + 1), x + bwi / 2, top + ph + 4);
  });
}

/** shares: [{name, color, actual, expected}] in fractions */
export function shareBars(canvas, shares) {
  const c = setup(canvas);
  if (!c) return;
  const { ctx, w, h } = c;
  if (!shares.length) return message(ctx, w, h, "shown while 2+ packs share a discharge load");
  const left = 70, right = 46, rowH = Math.min(34, (h - 10) / shares.length);
  ctx.translate(0, Math.max(0, (h - 10 - rowH * shares.length) / 2)); // centre the rows
  const maxv = Math.max(...shares.flatMap((s) => [s.actual, s.expected])) * 1.1 || 1;
  const X = (v) => left + (v / maxv) * (w - left - right);
  ctx.font = `12px ${FONT}`; ctx.textBaseline = "middle";
  shares.forEach((s, k) => {
    const y = 5 + k * rowH + rowH / 2;
    ctx.fillStyle = COLORS.text; ctx.textAlign = "right";
    ctx.fillText(s.name, left - 8, y);
    ctx.fillStyle = s.color;
    ctx.fillRect(left, y - rowH * 0.28, Math.max(0, X(s.actual) - left), rowH * 0.56);
    ctx.strokeStyle = COLORS.text; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(X(s.expected), y - rowH * 0.42); ctx.lineTo(X(s.expected), y + rowH * 0.42); ctx.stroke();
    ctx.fillStyle = COLORS.text; ctx.textAlign = "left";
    ctx.fillText(`${(s.actual * 100).toFixed(0)} %`, Math.max(X(s.actual), X(s.expected)) + 6, y);
  });
}
