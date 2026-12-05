'use strict';

// Heating curve page (/curve). Hourly summaries from the server (data/hourly.jsonl), grouped and
// fitted by lib/model.js. Only measurements are drawn; a what-if line appears only once
// deriveCurveModel accepts a model from the recorded settings.

const M = window.Model;
let state = null;

function setting(name) {
  const s = state && state.settings && state.settings[name];
  return s ? s.value : null;
}

function isWritable(name) {
  const s = state && state.settings && state.settings[name];
  return !!(s && s.writable && state.online);
}

// ---------- rendering ----------

let hourlyData = [];
let curveCache = '';
let whatIf = null; // { curve, shift } typed by the user
const GROUP_COLORS = ['--s-c2', '--s-outdoor', '--s-buffer', '--s-c3', '--s-hp', '--s-c1', '--s-dhw'];
const fmtSigned = (v, d = 1) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(d)}`;

function groupLabel(g) {
  if (!g.set) return 'Settings not recorded';
  return `Curve ${g.set.Circuit2CurveFloor}, shift ${g.set.Circuit2Curveshift > 0 ? '+' : ''}${g.set.Circuit2Curveshift}`;
}

function scatterFrame(svgId, W, H, xs, ys) {
  const svg = $(svgId);
  svg.replaceChildren();
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('height', H);
  const m = { left: 36, right: 12, top: 10, bottom: 26 };
  const iw = W - m.left - m.right;
  const ih = H - m.top - m.bottom;
  let x0 = Math.min(...xs); let x1 = Math.max(...xs);
  if (x1 - x0 < 4) { const c = (x0 + x1) / 2; x0 = c - 2; x1 = c + 2; }
  let y0 = Math.min(...ys); let y1 = Math.max(...ys);
  if (y1 - y0 < 2) { const c = (y0 + y1) / 2; y0 = c - 1; y1 = c + 1; }
  const xs_ = niceStep(x1 - x0, narrowScreen() ? 4 : 6);
  const ys_ = niceStep(y1 - y0, 4);
  x0 = Math.floor(x0 / xs_) * xs_; x1 = Math.ceil(x1 / xs_) * xs_;
  y0 = Math.floor(y0 / ys_) * ys_; y1 = Math.ceil(y1 / ys_) * ys_;
  const x = (v) => m.left + ((v - x0) / (x1 - x0)) * iw;
  const y = (v) => m.top + (1 - (v - y0) / (y1 - y0)) * ih;
  drawYGrid(svg, { m, iw }, y, y0, y1, ys_, (v) => `${+v.toFixed(1)}°`);
  for (let v = x0; v <= x1 + 1e-9; v += xs_) {
    const t = svgEl('text', { class: 'tick', x: x(v), y: H - 8, 'text-anchor': 'middle' });
    t.textContent = `${+v.toFixed(1)}°`;
    svg.append(t);
  }
  return { svg, x, y, x0, x1, y0, y1 };
}
const narrowScreen = () => ($('curveBlock').clientWidth || 600) < 520;

function drawFit(fr, fit, color, dashed) {
  if (!fit) return;
  fr.svg.append(svgEl('line', {
    x1: fr.x(fit.xMin), y1: fr.y(fit.a + fit.b * fit.xMin), x2: fr.x(fit.xMax), y2: fr.y(fit.a + fit.b * fit.xMax),
    stroke: color, 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-dasharray': dashed ? '5 4' : 'none',
  }));
}

// ---------- the manual's chart, with where the controller is now ----------
// Lines traced from the HPCU360iCMP manual (p.20) into public/manual-curves.json; the red dot is
// the controller's calculated flow temperature (#62) at today's outdoor temperature, the ring the
// measured Circuit 2 flow. The two lines either side of the current curve setting are bold.

let manualData = null;
let manualCache = '';

function renderManual() {
  if (!state || !manualData) return;
  const v = state.values || {};
  const out = M.reading(v.TempWthr);
  const live = state.live && state.live[M.LIVE.C2_TARGET];
  const target = live ? M.reading(live.v) : null;
  const flow = M.valueOf('TempCircuit2', v.TempCircuit2);
  const k = setting('Circuit2CurveFloor');
  const shift = setting('Circuit2Curveshift');
  const W = $('manualSvg').parentElement.clientWidth - 20;
  const sig = JSON.stringify([out, target, flow, k, shift, W, hourlyData.length]);
  if (sig === manualCache || W <= 0) return;
  manualCache = sig;

  const svg = $('manualSvg');
  svg.replaceChildren();
  const H = Math.round(Math.min(420, Math.max(260, W * 0.62)));
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('height', H);
  const m = { left: 34, right: 34, top: 10, bottom: 26 };
  const iw = W - m.left - m.right;
  const ih = H - m.top - m.bottom;
  const [o0, o1] = manualData.axes.outdoor; // 20 .. -30, left to right as in the manual
  const [f0, f1] = manualData.axes.flow;    // 20 .. 90
  const x = (o) => m.left + ((o0 - o) / (o0 - o1)) * iw;
  const y = (f) => m.top + (1 - (f - f0) / (f1 - f0)) * ih;

  // Grid as in the manual: every 5 °C outdoor, every 10 °C flow.
  drawYGrid(svg, { m, iw }, y, f0, f1, 10, (val) => `${val}`);
  for (let o = o0; o >= o1; o -= 5) {
    svg.append(svgEl('line', { class: 'grid', x1: x(o), x2: x(o), y1: m.top, y2: m.top + ih }));
    const t = svgEl('text', { class: 'tick', x: x(o), y: H - 8, 'text-anchor': 'middle' });
    t.textContent = `${o}`;
    svg.append(t);
  }

  // The manual's lines. Bold: the ones either side of the current curve (or the one it equals).
  const step = 0.2;
  const near = new Set();
  if (typeof k === 'number') {
    const lo = Math.round(Math.floor(k / step + 1e-9) * step * 10) / 10;
    const hi = Math.round(Math.ceil(k / step - 1e-9) * step * 10) / 10;
    near.add(lo); near.add(hi);
  }
  const clipTop = (pts) => {
    const res = [];
    for (let i = 0; i < pts.length; i++) {
      const [o, f] = pts[i];
      if (f <= f1) { res.push([o, f]); continue; }
      const prev = pts[i - 1];
      if (prev && prev[1] < f1) res.push([prev[0] + ((o - prev[0]) * (f1 - prev[1])) / (f - prev[1]), f1]);
      break;
    }
    return res;
  };
  for (const kk of manualData.curves) {
    const pts = clipTop(manualData.shape.map(([o, g]) => [o, 20 + kk * g]));
    if (pts.length < 2) continue;
    const bold = near.has(kk);
    svg.append(svgEl('path', {
      d: pts.map(([o, f], i) => `${i ? 'L' : 'M'}${x(o).toFixed(1)},${y(f).toFixed(1)}`).join(''),
      fill: 'none', stroke: cssVar(bold ? '--ink' : '--ink-3'), 'stroke-width': bold ? 2.4 : 1, 'stroke-opacity': bold ? 1 : 0.7,
    }));
    const [lo, lf] = pts[pts.length - 1];
    const atTop = lf >= f1 - 0.01;
    const t = svgEl('text', {
      class: 'tick', x: atTop ? x(lo) : m.left + iw + 4, y: atTop ? m.top - 1 : y(lf) + 4,
      'text-anchor': atTop ? 'middle' : 'start', fill: bold ? cssVar('--ink') : undefined, 'font-weight': bold ? 600 : 400,
    });
    if (atTop && !bold && kk > 1.4 && Math.round(kk * 10) % 4 !== 0) continue; // every other label along the crowded top edge
    t.textContent = kk.toFixed(1);
    svg.append(t);
  }

  // Dashed: the current curve moved up by the shift. The manual says the shift moves the curve in
  // parallel (p.27) but not its unit; one step is drawn as 1 °C. Every manual line is
  // 20 + k * shape(outdoor), so the current curve's own line follows from the traced shape.
  if (typeof k === 'number' && typeof shift === 'number') {
    const pts = manualData.shape.map(([o, g]) => [o, 20 + k * g + shift]).filter(([, f]) => f >= f0 && f <= f1);
    if (pts.length > 1) {
      svg.append(svgEl('path', {
        d: pts.map(([o, f], i) => `${i ? 'L' : 'M'}${x(o).toFixed(1)},${y(f).toFixed(1)}`).join(''),
        fill: 'none', stroke: cssVar('--s-c2'), 'stroke-width': 2.2, 'stroke-dasharray': '7 5',
      }));
      const [lo, lf] = pts[pts.length - 1];
      const t = svgEl('text', { class: 'tick', x: lo <= o1 + 0.5 ? m.left + iw + 4 : x(lo), y: y(lf) + 4, fill: cssVar('--s-c2'), 'font-weight': 600 });
      t.textContent = `${k}${shift >= 0 ? '+' : '−'}${Math.abs(shift)}`;
      svg.append(t);
    }
  }

  // Where the controller is now.
  const inChart = (o, f) => o != null && f != null && o <= o0 && o >= o1 && f >= f0 && f <= f1;
  if (inChart(out, flow)) svg.append(svgEl('circle', { cx: x(out), cy: y(flow), r: 6, fill: 'none', stroke: cssVar('--ink'), 'stroke-width': 2 }));
  if (inChart(out, target)) svg.append(svgEl('circle', { cx: x(out), cy: y(target), r: 5.5, fill: cssVar('--crit'), stroke: cssVar('--panel'), 'stroke-width': 1.5 }));

  // How far above the current curve's line the controller's calculated flow actually ran, over
  // the recorded hours with today's curve and shift.
  let measured = '';
  if (typeof k === 'number' && typeof shift === 'number') {
    const diffs = hourlyData
      .filter((h) => h.set && h.setFrom === 'samples' && h.set.Circuit2CurveFloor === k && h.set.Circuit2Curveshift === shift && h.cover >= M.MIN_COVER && h.out != null && h.target != null)
      .map((h) => h.target - M.manualCurveFlow(manualData.shape, k, h.out))
      .filter((d) => Number.isFinite(d))
      .sort((a, b) => a - b);
    if (diffs.length) {
      const med = diffs[diffs.length >> 1];
      measured = ` Over ${diffs.length} recorded hour${diffs.length === 1 ? '' : 's'} with these settings, the calculated flow ran ${med.toFixed(1)}${C} above the ${k} line (half the hours within ${diffs[Math.floor(diffs.length / 4)].toFixed(1)} to ${diffs[Math.floor((diffs.length * 3) / 4)].toFixed(1)}${C}).`;
    }
  }
  $('manualSub').textContent = 'Flow temperature (°C) against outdoor temperature (°C). Lines traced from the chart in the controller manual (HPCU360iCMP, p.20), within about 1 °C. '
    + (typeof k === 'number' && typeof shift === 'number'
      ? `Dashed: your curve ${k} moved up by its shift ${shift >= 0 ? '+' : '−'}${Math.abs(shift)}, drawn as 1 °C per step (the manual says the shift moves the curve in parallel, p.27, but not by how much).${measured}`
      : 'The manual doesn\'t say which curve shift its lines are drawn for.');
  const parts = [];
  if (out != null) parts.push(`Outdoor <b>${out.toFixed(1)}${C}</b>`);
  parts.push(`<span class="dot target"></span>calculated flow <b>${target != null ? `${target.toFixed(1)}${C}` : '—'}</b>`);
  parts.push(`<span class="dot flow"></span>Circuit 2 flow <b>${flow != null ? `${flow.toFixed(1)}${C}` : '—'}</b>`);
  if (typeof k === 'number') parts.push(`curve <b>${k}</b>, shift <b>${typeof shift === 'number' ? `${shift > 0 ? '+' : ''}${shift}` : '—'}</b>`);
  setHTML($('manualNow'), parts.join(' · '));
}

// Which settings stretches the recorded charts show: the last two (default, so the current settings
// sit next to the previous ones), all of them, or the ones picked in the list (keyed by start time).
let groupView = 'last2';
let groupPicked = new Set();
// Deleting a stretch: which one is asking for confirmation, and the last result.
let deleteAsk = null;
let deleteMsg = '';
const groupShown = (g, k, n) => (groupView === 'all' ? true : groupView === 'last2' ? k >= n - 2 : groupPicked.has(g.from));
// A fitted line needs the stretch to cover some outdoor range; over 1 °C a slope means nothing.
const fitDrawable = (f) => f && f.n >= 3 && f.xMax - f.xMin >= M.MIN_GROUP_SPAN;

function renderCurve() {
  renderManual();
  if (!state) return;
  const set = Object.fromEntries(M.CURVE_SETTINGS.map((k) => [k, setting(k)]));
  const sig = JSON.stringify([hourlyData.length, hourlyData.length && hourlyData[hourlyData.length - 1].t, set, whatIf, $('curveBlock').clientWidth, groupView, [...groupPicked], deleteAsk, deleteMsg, state.readOnly,
    setting('Circuit2MinSetTempFloor'), setting('Circuit2MaxSetTempFloor'), M.CURVE_SETTINGS.map((k) => isWritable(k))]);
  if (sig === curveCache) return;
  curveCache = sig;

  const groups = M.curveGroups(hourlyData);
  const usable = (h) => h.cover >= M.MIN_COVER && h.out != null;
  // Newest group gets Circuit 2's colour; older ones the next colours back in time.
  groups.forEach((g, k) => {
    g.color = cssVar(GROUP_COLORS[(groups.length - 1 - k) % GROUP_COLORS.length]);
    g.shown = groupShown(g, k, groups.length);
  });
  const shown = groups.filter((g) => g.shown);
  const pts = shown.flatMap((g) => g.hours.filter(usable));
  for (const b of document.querySelectorAll('[data-groupview]')) b.setAttribute('aria-pressed', String(b.dataset.groupview === groupView));

  const W = $('curveBlock').querySelector('.chart-card').clientWidth - 20;
  if (pts.length < 2 || W <= 0) {
    $('curveSvg').replaceChildren(); $('roomSvg').replaceChildren();
    $('curveSub').textContent = shown.length < groups.length && groups.some((g) => g.hours.some(usable))
      ? 'Nothing selected to show. Pick settings in the list below, or choose All.'
      : `Not enough hourly data yet (${pts.length} hour${pts.length === 1 ? '' : 's'}). A point is added every hour.`;
    $('roomSub').textContent = '';
    renderGroupList(groups);
    setHTML($('curveWhatIf'), '');
    renderCurveSettings();
    return;
  }

  const current = M.CURVE_SETTINGS.every((k) => typeof set[k] === 'number') ? set : null;
  const model = M.deriveCurveModel(groups, current);
  const minF = setting('Circuit2MinSetTempFloor');
  const maxF = setting('Circuit2MaxSetTempFloor');
  const clamp = (v) => Math.min(maxF != null ? maxF : Infinity, Math.max(minF != null ? minF : -Infinity, v));

  // Flow: target (filled) and actual flow (ring) per hour, fitted target line per group.
  const flowYs = pts.flatMap((h) => [h.target, h.flow]).filter((v) => v != null);
  const xs = pts.map((h) => h.out);
  let wi = null;
  if (model.ok && whatIf) {
    const line = model.line(whatIf.curve, whatIf.shift);
    wi = { a: line.a, b: line.b };
    const xmin = Math.min(...xs); const xmax = Math.max(...xs);
    flowYs.push(clamp(wi.a + wi.b * xmin), clamp(wi.a + wi.b * xmax));
  }
  const fr = scatterFrame('curveSvg', W, 220, xs, flowYs);
  for (const g of shown) {
    for (const h of g.hours.filter(usable)) {
      if (h.flow != null) fr.svg.append(svgEl('circle', { cx: fr.x(h.out), cy: fr.y(h.flow), r: 3, fill: 'none', stroke: g.color, 'stroke-opacity': 0.6 }));
      if (h.target != null) fr.svg.append(svgEl('circle', { cx: fr.x(h.out), cy: fr.y(h.target), r: 3.2, fill: g.color }));
    }
    if (fitDrawable(g.fit.target)) drawFit(fr, g.fit.target, g.color, false);
  }
  if (wi) {
    const n = 24;
    let d = '';
    for (let i = 0; i <= n; i++) {
      const xo = fr.x0 + ((fr.x1 - fr.x0) * i) / n;
      d += `${i ? 'L' : 'M'}${fr.x(xo).toFixed(1)},${fr.y(clamp(wi.a + wi.b * xo)).toFixed(1)}`;
    }
    fr.svg.append(svgEl('path', { d, fill: 'none', stroke: cssVar('--ink'), 'stroke-width': 2, 'stroke-dasharray': '6 4' }));
  }
  $('curveSub').textContent = 'Flow temperature (°C) against outdoor (°C). Filled dot: the controller\'s calculated flow temperature (#62). Ring: the measured Circuit 2 flow.'
    + (wi ? ' Dashed: the what-if setting.' : '');

  // Room 2 against outdoor, with the latest shown group's comfort and eco setpoints.
  const roomPts = pts.filter((h) => h.room != null);
  const last = shown[shown.length - 1];
  if (roomPts.length >= 2) {
    const refs = last.set ? [last.set.Circuit2ComfortTemp, last.set.Circuit2EcoTemp] : [];
    const rr = scatterFrame('roomSvg', W, 160, roomPts.map((h) => h.out), [...roomPts.map((h) => h.room), ...refs]);
    refs.forEach((v, i) => {
      rr.svg.append(svgEl('line', { class: 'lim', x1: rr.x(rr.x0), x2: rr.x(rr.x1), y1: rr.y(v), y2: rr.y(v) }));
      const t = svgEl('text', { class: 'limtxt', x: rr.x(rr.x0) + 4, y: rr.y(v) - 4 });
      t.textContent = `${i ? 'Eco' : 'Comfort'} ${v}°`;
      rr.svg.append(t);
    });
    for (const g of shown) {
      for (const h of g.hours.filter((x) => usable(x) && x.room != null)) rr.svg.append(svgEl('circle', { cx: rr.x(h.out), cy: rr.y(h.room), r: 3.2, fill: g.color }));
      if (fitDrawable(g.fit.room)) drawFit(rr, g.fit.room, g.color, false);
    }
    $('roomSub').textContent = 'Room 2 (°C) against outdoor (°C), with the comfort and eco room setpoints.';
  } else {
    $('roomSvg').replaceChildren();
    $('roomSub').textContent = 'No Room 2 readings yet.';
  }

  renderGroupList(groups);

  // What-if: only with a model the recorded data supports.
  if (model.ok) {
    const cs = state.settings.Circuit2CurveFloor;
    const ss = state.settings.Circuit2Curveshift;
    const cur = whatIf || { curve: set.Circuit2CurveFloor, shift: set.Circuit2Curveshift };
    setHTML($('curveWhatIf'), `<p><b>What-if</b> ${model.exact ? 'Fitted exactly from the recorded settings, with no spare setting to cross-check it.' : 'Checked against every recorded setting.'}</p>
      <div class="curve-inputs">
        ${model.varies.curve ? `<label>Curve <input type="number" id="wiCurve" min="${cs.min}" max="${cs.max}" step="${cs.step}" value="${cur.curve}"></label>` : ''}
        ${model.varies.shift ? `<label>Shift <input type="number" id="wiShift" min="${ss.min}" max="${ss.max}" step="${ss.step}" value="${cur.shift}"></label>` : ''}
      </div>
      <p class="quiet small">Only what the recorded data varied can be changed here${minF != null && maxF != null ? `; the line is clamped to the ${minF} to ${maxF}${C} min/max flow` : ''}.</p>`);
  } else {
    setHTML($('curveWhatIf'), `<p class="quiet small">No what-if line yet: ${esc(model.reason)}.</p>`);
  }
  renderCurveSettings();
}

// Per-group summary: settings, time span, fitted line and how the room moved. Each entry is a
// toggle for showing that stretch in the charts.
function renderGroupList(groups) {
  const day = (t) => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  setHTML($('curveGroups'), [...groups].reverse().map((g) => {
    const f = g.fit.target;
    const r = g.fit.room;
    const lines = [];
    if (fitDrawable(f)) {
      lines.push(`Calculated flow ≈ ${f.a.toFixed(1)} ${f.b >= 0 ? '+' : '−'} ${Math.abs(f.b).toFixed(2)} × outdoor (${f.n} h, outdoor ${f.xMin.toFixed(1)} to ${f.xMax.toFixed(1)}${C}, typically within ${f.rms.toFixed(1)}${C})`);
      if (fitDrawable(r)) lines.push(`Room 2 moved ${fmtSigned(-r.b, 2)}${C} per 1${C} drop outdoors`);
    } else if (f) {
      lines.push(`${f.n} h over outdoor ${f.xMin.toFixed(1)} to ${f.xMax.toFixed(1)}${C}: too narrow a range for a line (needs ${M.MIN_GROUP_SPAN}${C})`);
    } else {
      lines.push(`${g.hours.length} h, not enough readings for a line`);
    }
    const note = g.setFrom === 'current' ? '<small>Settings for these hours weren\'t recorded; shown with the settings read now.</small>' : '';
    let del = '';
    if (!state.readOnly) {
      del = deleteAsk === g.from
        ? `<div class="grp-del-ask">Delete these ${g.hours.length} hour${g.hours.length === 1 ? '' : 's'}? They are moved to hourly-deleted.jsonl on the Pi.
            <button type="button" class="btn slim danger" data-del-yes="${g.from}" data-del-to="${g.to}">Delete</button>
            <button type="button" class="btn slim" data-del-no="1">Cancel</button></div>`
        : `<button type="button" class="inline-link grp-del" data-del="${g.from}">Delete</button>`;
    }
    return `<li style="--c:${g.color}"${g.shown ? '' : ' class="off"'}><button type="button" class="grp" data-grp="${g.from}" aria-pressed="${g.shown}" aria-label="${g.shown ? 'Hide' : 'Show'} ${esc(groupLabel(g))}, ${day(g.from)}"><i></i></button>
      <div><b>${esc(groupLabel(g))}</b><span>${day(g.from)} to ${day(g.to)}</span>
      ${lines.map((l) => `<p>${esc(l)}</p>`).join('')}${note}${del}</div></li>`;
  }).join('') + (deleteMsg ? `<li class="grp-msg"><p>${esc(deleteMsg)}</p></li>` : ''));
}

async function reloadHourly() {
  try { hourlyData = await (await fetch('/api/hourly')).json(); } catch { /* keep what we have */ }
  renderStatus();
  renderCurve();
}

async function deleteGroup(from, to) {
  deleteAsk = null;
  deleteMsg = 'Deleting…';
  renderCurve();
  try {
    const res = await fetch('/api/hourly/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from, to }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    deleteMsg = `Deleted ${data.deleted} hour${data.deleted === 1 ? '' : 's'}. They are in hourly-deleted.jsonl on the Pi if you need them back.`;
  } catch (e) {
    deleteMsg = `Not deleted: ${e.message}`;
  }
  await reloadHourly();
}

document.addEventListener('click', (ev) => {
  const ask = ev.target.closest('[data-del]');
  if (ask) { deleteAsk = Number(ask.dataset.del); deleteMsg = ''; renderCurve(); return; }
  if (ev.target.closest('[data-del-no]')) { deleteAsk = null; renderCurve(); return; }
  const yes = ev.target.closest('[data-del-yes]');
  if (yes) { deleteGroup(Number(yes.dataset.delYes), Number(yes.dataset.delTo)); return; }
  const view = ev.target.closest('[data-groupview]');
  if (view) { groupView = view.dataset.groupview; renderCurve(); return; }
  const btn = ev.target.closest('[data-grp]');
  if (!btn) return;
  const id = Number(btn.dataset.grp);
  if (groupView !== 'custom') {
    // Start the custom pick from what is on screen now.
    groupPicked = new Set([...document.querySelectorAll('[data-grp][aria-pressed="true"]')].map((b) => Number(b.dataset.grp)));
    groupView = 'custom';
  }
  if (groupPicked.has(id)) groupPicked.delete(id); else groupPicked.add(id);
  renderCurve();
});

// Settings are changed on the dashboard, through its one editor and its range/step checks:
// each row links to /#edit=<name>, which opens that editor.
function settingRow(name, label) {
  const s = state && state.settings && state.settings[name];
  if (!s) return '';
  const lbl = `<span class="lbl">${esc(label)}</span>`;
  const val = `<span class="v">${esc(fmtParam(name, s.value))}</span>`;
  return isWritable(name)
    ? `<li><a class="set-row" href="/#edit=${encodeURIComponent(name)}">${lbl}${val}<span class="go">Change</span></a></li>`
    : `<li><div class="set-row">${lbl}${val}</div></li>`;
}

function renderCurveSettings() {
  setHTML($('curveSettings'), [
    settingRow('Circuit2CurveFloor', 'Heating curve'),
    settingRow('Circuit2Curveshift', 'Heating curve shift'),
    settingRow('Circuit2ComfortTemp', 'Comfort room temperature'),
    settingRow('Circuit2EcoTemp', 'Eco room temperature'),
    settingRow('Circuit2MinSetTempFloor', 'Min flow temperature'),
    settingRow('Circuit2MaxSetTempFloor', 'Max flow temperature'),
  ].join(''));
}

document.addEventListener('input', (ev) => {
  if (ev.target.id !== 'wiCurve' && ev.target.id !== 'wiShift') return;
  const c = $('wiCurve');
  const s = $('wiShift');
  whatIf = {
    curve: c ? Number(c.value) : setting('Circuit2CurveFloor'),
    shift: s ? Number(s.value) : setting('Circuit2Curveshift'),
  };
  if (!Number.isFinite(whatIf.curve) || !Number.isFinite(whatIf.shift)) return;
  const focus = ev.target.id;
  renderCurve();
  const el = $(focus);
  if (el) { el.focus(); const n = el.value.length; try { el.setSelectionRange(n, n); } catch { /* number inputs */ } }
});


// ---------- status line ----------

function renderStatus() {
  const n = hourlyData.length;
  const parts = [];
  if (n) parts.push(`${n} hour${n === 1 ? '' : 's'} recorded since ${fmtDateTime(hourlyData[0].t)}`);
  else parts.push('No hourly data yet');
  $('subtitle').textContent = parts.join(', ');
  const off = $('offlineBanner');
  off.hidden = !(state && !state.online && state.error);
  if (!off.hidden) off.textContent = `Can't reach the controller: ${state.error}. Settings can't be changed until it's back.`;
}

// ---------- live connection ----------

let uiVersion = null;
function connect() {
  const es = new EventSource('/events');
  // The page reloads itself when its files change on the server (e.g. after git pull).
  es.addEventListener('version', (ev) => {
    const { v } = JSON.parse(ev.data);
    if (uiVersion && v !== uiVersion) window.location.reload();
    else uiVersion = v;
  });
  es.addEventListener('state', (ev) => {
    state = JSON.parse(ev.data);
    renderStatus();
    renderCurve();
  });
  es.addEventListener('status', (ev) => {
    if (!state) return;
    const s = JSON.parse(ev.data);
    const flipped = state.online !== s.online;
    state.online = s.online;
    state.error = s.error;
    renderStatus();
    if (flipped) { curveCache = ''; renderCurve(); }
  });
  es.addEventListener('hourly-changed', () => reloadHourly());
  es.addEventListener('hourly', (ev) => {
    const h = JSON.parse(ev.data);
    if (hourlyData.length && h.t <= hourlyData[hourlyData.length - 1].t) return;
    hourlyData.push(h);
    renderStatus();
    renderCurve();
  });
  es.onerror = () => {
    $('offlineBanner').hidden = false;
    $('offlineBanner').textContent = 'The dashboard server isn\'t answering. Retrying every few seconds.';
  };
}

async function init() {
  try {
    hourlyData = await (await fetch('/api/hourly')).json();
  } catch { /* shown as "no hourly data yet" */ }
  try {
    manualData = await (await fetch('/manual-curves.json')).json();
  } catch { /* the manual's chart stays empty; the recorded charts still work */ }
  renderStatus();
  connect();
  let lastW = 0;
  new ResizeObserver(() => {
    const w = $('curveBlock').clientWidth;
    if (w && w !== lastW) { lastW = w; renderCurve(); }
  }).observe($('curveBlock'));
}

init();
