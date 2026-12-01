'use strict';

// Helpers shared by the dashboard (app.js) and the heating curve page (curve.js): parameter names
// and units, formatting, DOM and SVG helpers. Loaded after /model.js and before the page script.

// Circuit mode values (CircuitNWorkState, 0–3). Labels follow the ecoMAX panel convention.
const WORK_STATE = { 0: 'Off', 1: 'Comfort', 2: 'Eco', 3: 'Schedule' };

const C = ' °C';     // keeps the unit on the same line as its number

// ---------- human-readable parameter names ----------

const LABELS = {
  HDWTSetPoint: 'Hot water target',
  HDWTSetPointDownHist: 'Hot water reheat hysteresis',
  BuforsetPoint: 'Buffer tank target',
  BuforSetTempDownHist: 'Buffer reheat hysteresis',
  CirculationTempStart: 'Circulation start temperature',
  CirculationTimework: 'Circulation run time',
  CirculationTimestop: 'Circulation pause time',
  HeatSourceTempInc: 'Heat source boost for circuits',
  HeatSourceTempIncBuffer: 'Heat source boost for buffer',
  timeBeetwenHeatingCooling: 'Heating / cooling changeover delay',
  SummerOn: 'Summer mode on above',
  SummerOff: 'Summer mode off below',
  MODT4hmax: 'Heating allowed up to (outdoor)',
  MODdT1SH: 'Heat pump heating hysteresis',
  MODdT1SC: 'Heat pump cooling hysteresis',
  MODT4hmin: 'Heating allowed down to (outdoor)',
};

const CIRCUIT_LABELS = {
  WorkState: 'mode',
  ComfortTemp: 'comfort temperature',
  EcoTemp: 'eco temperature',
  BaseTemp: 'base flow temperature',
  DownHist: 'hysteresis',
  TempReduction: 'temperature reduction',
  MinSetTemp: 'min flow temperature',
  MaxSetTemp: 'max flow temperature',
  MinSetTempFloor: 'min flow temperature',
  MaxSetTempFloor: 'max flow temperature',
  MinSetTempRad: 'min flow temperature',
  MaxSetTempRad: 'max flow temperature',
  CurveFloor: 'heating curve',
  Curveshift: 'heating curve shift',
  MixerCoolBaseTemp: 'cooling base temperature',
};

function paramLabel(name) {
  if (LABELS[name]) return LABELS[name];
  let m = name.match(/^Circuit(\d)(.+)$/);
  if (m && CIRCUIT_LABELS[m[2]]) return `Circuit ${m[1]} ${CIRCUIT_LABELS[m[2]]}`;
  m = name.match(/^Mixer(\d)valveopeningtime$/);
  if (m) return `Mixer ${m[1]} valve opening time`;
  return name;
}

function paramUnit(name) {
  if (/WorkState|Curve/.test(name)) return '';
  if (/valveopeningtime/.test(name)) return 's';
  if (/Temp|SetPoint|Hist|Summer|^MODT4/.test(name)) return '°C';
  return '';
}

function fmtParam(name, value) {
  if (value == null) return '—';
  if (/WorkState$/.test(name)) return WORK_STATE[value] || String(value);
  const unit = paramUnit(name);
  const num = typeof value === 'number' ? +value.toFixed(2) : value;
  return unit ? `${num} ${unit}` : String(num);
}

const fmtTemp = (v, digits = 1) => (v == null ? '—' : `${v.toFixed(digits)}${C}`);
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fmtDateTime = (t) => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

// ---------- DOM helpers ----------

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Replace a node's markup only when it changed, so focus, scroll and animations survive pushes.
function setHTML(node, html) {
  if (node.dataset.html === html) return false;
  node.innerHTML = html;
  node.dataset.html = html;
  return true;
}

function svgEl(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, v);
  return node;
}

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function niceStep(span, target) {
  const raw = span / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
}

function drawYGrid(svg, frame, y, lo, hi, step, fmt) {
  const { m, iw } = frame;
  for (let val = lo; val <= hi + 1e-9; val += step) {
    const yy = Math.round(y(val)) + 0.5;
    svg.append(svgEl('line', { class: Math.abs(val - lo) < 1e-9 ? 'base' : 'grid', x1: m.left, x2: m.left + iw, y1: yy, y2: yy }));
    const t = svgEl('text', { class: 'tick', x: m.left - 7, y: yy + 4, 'text-anchor': 'end' });
    t.textContent = fmt(val);
    svg.append(t);
  }
}
