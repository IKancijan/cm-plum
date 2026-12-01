'use strict';

// ---------- data model ----------

// Chart series. Colors are bound to the entity, not to its position on screen.
const SERIES = [
  { key: 'TempWthr', label: 'Outdoor', color: '--s-outdoor' },
  { key: 'TempCWU', label: 'Hot water', color: '--s-dhw' },
  { key: 'TempBuforDown', label: 'Buffer', color: '--s-buffer' },
  { key: 'MODwateroutlettemp', label: 'HP outlet', color: '--s-hp' },
  { key: 'TempCircuit2', label: 'Circuit 2', color: '--s-c2', circuit: true },
  { key: 'Circuit1CurrentTemp', label: 'Circuit 1', color: '--s-c1', circuit: true },
  { key: 'TempCircuit3', label: 'Circuit 3', color: '--s-c3', circuit: true },
  { key: 'TempBuforUp', label: 'Buffer top', color: '--s-buffertop' },
  // Room temperatures share their circuit's colour, drawn dashed, rather than taking another hue.
  { key: 'Circuit2thermostatTemp', label: 'Room 2', color: '--s-c2', circuit: true, dashed: true },
  { key: 'Circuit1thermostat', label: 'Room 1', color: '--s-c1', circuit: true, dashed: true },
  { key: 'Circuit3thermostatTemp', label: 'Room 3', color: '--s-c3', circuit: true, dashed: true },
];
// Hidden until switched on, to keep the phone chart readable.
const DEFAULT_HIDDEN = ['TempBuforUp', 'Circuit2thermostatTemp', 'Circuit1thermostat', 'Circuit3thermostatTemp'];

// Circuit mode values (CircuitNWorkState, 0–3). Labels follow the ecoMAX panel convention.
const WORK_STATE = { 0: 'Off', 1: 'Comfort', 2: 'Eco', 3: 'Schedule' };
const WORK_STATE_HINT = {
  0: 'The circuit stays cold',
  1: 'Holds the comfort room temperature',
  2: 'Holds the lower eco room temperature',
  3: 'Follows the weekly schedule',
};
const CIRCUIT_TYPE = { 1: 'Radiators', 2: 'Floor heating' };

const RANGE_KEY = 'econet.range';
const LIMITS_PREF = 'econet.limits';
const HIDDEN_PREF = 'econet.hidden';
const DAY_MS = 24 * 3600000;
const C = ' °C';     // keeps the unit on the same line as its number

let state = null;
let hist = [];
let rangeHours = readRange();
let limitKey = readPref(LIMITS_PREF, 'TempCWU');
let hidden = new Set(readJsonPref(HIDDEN_PREF, DEFAULT_HIDDEN));
let showAllAlarms = false;
let showAllCycles = false;
let hoverIndex = null;
let lastPollAt = null;
let charts = null;

// Parsing and every derived event (runs, defrosts, limit crossings) come from lib/model.js,
// served as /model.js and shared with the server. This file only draws.
const M = window.Model;
const { reading, freqValue, GAP_MS, FREQ_KEY, LIMITS } = M;
// Circuit and room-thermostat channels report 0 when nothing is connected.
const circuitReading = (v) => M.valueOf('TempCircuit2', v);
const seriesValue = (s, v) => M.valueOf(s.key, v);
const seriesByKey = (key) => SERIES.find((s) => s.key === key);

function setting(name) {
  const s = state && state.settings && state.settings[name];
  return s ? s.value : null;
}

function isWritable(name) {
  const s = state && state.settings && state.settings[name];
  return !!(s && s.writable && state.online);
}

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

// ---------- formatting ----------

const fmtTemp = (v, digits = 1) => (v == null ? '—' : `${v.toFixed(digits)}${C}`);
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fmtDateTime = (t) => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function fmtAgo(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}

function fmtDuration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

function parseDeviceDate(s) {
  return s ? new Date(s.replace(' ', 'T')).getTime() : null;
}

// Sentence-case a label mid-sentence, leaving names such as "Circuit 2" alone.
const lowerFirst = (s) => (/^(Circuit|Mixer|PUMP|MOD|HP)/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1));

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

// Water temperature to colour along the thermal ramp (0 to 55 °C).
let rampCache = null;
function tColor(t) {
  if (t == null) return 'var(--pipe)';
  if (!rampCache) {
    rampCache = [[0, '--t0'], [15, '--t1'], [30, '--t2'], [42, '--t3'], [55, '--t4']].map(([v, n]) => {
      const h = cssVar(n).replace('#', '');
      return [v, [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16))];
    });
  }
  const r = rampCache;
  if (t <= r[0][0]) return `rgb(${r[0][1]})`;
  for (let i = 1; i < r.length; i++) {
    if (t <= r[i][0]) {
      const [a, ca] = r[i - 1];
      const [b, cb] = r[i];
      const k = (t - a) / (b - a);
      return `rgb(${ca.map((x, j) => Math.round(x + (cb[j] - x) * k)).join(',')})`;
    }
  }
  return `rgb(${r[r.length - 1][1]})`;
}

const wide = window.matchMedia('(min-width: 960px)');
const isShown = (id) => $(id).offsetParent !== null;

// ---------- rendering ----------

function render() {
  if (!state) return;
  renderHeader();
  renderAlarms();
  renderNow();
  renderInfo();
  renderSettings();
  renderLiveTable();
  renderCycles();
  renderChart();
  renderCurve();
  refreshSheet();
  if ($('snapCompare').dataset.open) renderSnapDiff();
}

function renderHeader() {
  const info = state.info || {};
  if (info.controllerID) {
    $('title').textContent = info.controllerID;
    document.title = `${info.controllerID} heat pump`;
  }
  renderStatus();
}

function renderStatus() {
  const box = $('status');
  const text = $('statusText');
  const offline = $('offlineBanner');
  if (!state) return;
  if (state.online) {
    box.dataset.state = 'live';
    text.textContent = 'Live';
    offline.hidden = true;
  } else if (state.error) {
    box.dataset.state = 'offline';
    text.textContent = 'Offline';
    offline.hidden = false;
    offline.textContent = `Can't reach the controller: ${state.error}${lastPollAt ? `. Last data ${fmtAgo(lastPollAt)}.` : ''}`;
  }
  const parts = [];
  if (lastPollAt && state.online) parts.push(`Checked ${fmtAgo(lastPollAt)}`);
  if (state.updatedAt) parts.push(`${parts.length ? 'last' : 'Last'} change ${fmtAgo(state.updatedAt)}`);
  $('subtitle').textContent = parts.length ? parts.join(', ') : 'Waiting for the first reading…';
}

// ---------- analysis shared by the loop, the chart and the cycle list ----------

// Runs and defrosts as the server worked them out from the recorded history (lib/model.js analyze).
let serverAnalysis = { cycles: [], defrosts: [], unattached: [], defrostBasis: M.DEFROST_BASIS, lastT: null };
const analysis = () => serverAnalysis;

function currentRun() {
  const { cycles, defrosts } = analysis();
  const last = hist[hist.length - 1];
  const f = last ? freqValue(last) : null;
  const open = cycles.length && cycles[cycles.length - 1].stop == null ? cycles[cycles.length - 1] : null;
  return {
    f,
    running: f != null && f > 0,
    open,
    lastStopped: [...cycles].reverse().find((c) => c.stop != null),
    defrost: f > 0 ? defrosts.find((d) => d.ongoing) : null,
  };
}

// A start/stop cause from the model, as [what happened, the numbers behind it].
function causeText(c) {
  if (c.type === 'limit' || c.type === 'outdoor') return [c.text, `${c.value.toFixed(1)}${C}, ${c.limitName} ${c.limit}${C}`];
  if (c.type === 'alarm-cleared') return [`Alarm code ${c.code} cleared`, `at ${fmtTime(c.at)}`];
  if (c.type === 'alarm') return [`Alarm code ${c.code}`, c.to ? `active ${fmtTime(c.from)} to ${fmtTime(c.to)}` : `active since ${fmtTime(c.from)}`];
  return [String(c.type), ''];
}

// ---------- Now: verdict + loop ----------

function renderNow() {
  renderVerdict();
  renderLoop();
  renderHpDetails();
}

function renderVerdict() {
  const v = state.values || {};
  const run = currentRun();
  let head;
  let why = '';
  if (!state.values) {
    head = 'Waiting for the first reading…';
  } else if (!state.online && state.error) {
    head = 'Can\'t reach the controller right now.';
    why = lastPollAt ? 'The values below are the last ones it reported.' : '';
  } else if (typeof v[FREQ_KEY] !== 'number') {
    head = 'The controller doesn\'t report compressor speed.';
  } else if (v[FREQ_KEY] > 0 && run.defrost) {
    head = `Defrosting since ${fmtTime(run.defrost.start)}.`;
    const inT = reading(v.MODwaterinlettemp);
    const outT = reading(v.MODwateroutlettemp);
    why = `Water out ${fmtTemp(outT)}, in ${fmtTemp(inT)}, compressor ${v[FREQ_KEY]} Hz.`;
  } else if (v[FREQ_KEY] > 0) {
    const c = run.open;
    const dur = c ? `${c.beforeHistory ? 'over ' : ''}${fmtDuration(Date.now() - c.start)}` : null;
    // Where the heat goes now, and since when: the valve's current position within this run.
    const seg = c && c.valve && c.valve.length ? c.valve[c.valve.length - 1] : null;
    const target = seg && seg.tank;
    const segDur = seg ? `${c.beforeHistory && seg.from === c.start ? 'over ' : ''}${fmtDuration(Date.now() - seg.from)}` : null;
    if (target === 'dhw') head = `Heating hot water for ${segDur}.`;
    else if (target === 'buf') head = `Heating the buffer tank for ${segDur}.`;
    else head = `Compressor running at ${v[FREQ_KEY]} Hz${dur ? ` for ${dur}` : ''}.`;
    const bits = [];
    if (c && !c.beforeHistory) {
      const first = c.starts && c.starts.length ? causeText(c.starts[0]) : null;
      bits.push(first ? `Started at ${fmtTime(c.start)} when ${lowerFirst(first[0])} (${first[1]}).` : `Started at ${fmtTime(c.start)}.`);
    }
    if (target && seg.from !== c.start) bits.push(`The compressor has run for ${dur}; the valve moved to ${target === 'dhw' ? 'hot water' : 'the buffer'} at ${fmtTime(seg.from)}.`);
    else if (target) bits.push(`The valve is set to ${target === 'dhw' ? 'hot water' : 'the buffer'}.`);
    why = bits.join(' ');
  } else {
    head = run.lastStopped && !run.open ? `Resting since ${fmtTime(run.lastStopped.stop)}.` : 'Compressor off.';
    const next = [];
    const dSet = setting('HDWTSetPoint');
    const dHyst = setting('HDWTSetPointDownHist');
    const bSet = setting('BuforsetPoint');
    const bHyst = setting('BuforSetTempDownHist');
    if (dSet != null && dHyst != null && reading(v.TempCWU) != null) next.push(`hot water ${dSet - dHyst}${C} (now ${fmtTemp(reading(v.TempCWU))})`);
    if (bSet != null && bHyst != null && reading(v.TempBuforDown) != null) next.push(`buffer ${bSet - bHyst}${C} (now ${fmtTemp(reading(v.TempBuforDown))})`);
    if (next.length) why = `Reheat points: ${next.join(', ')}.`;
  }
  setHTML($('verdict'), `${esc(head)}${why ? `<span class="verdict-why">${esc(why)}</span>` : ''}`);
}

// Which circuits to draw, which are switched off, and which report nothing.
function circuitsInfo() {
  const v = (state && state.values) || {};
  const shown = [];
  const idle = [];
  const off = [];
  for (let n = 1; n <= 7; n++) {
    const temp = circuitReading(v[n === 1 ? 'Circuit1CurrentTemp' : `TempCircuit${n}`]);
    const room = circuitReading(v[n === 1 ? 'Circuit1thermostat' : `Circuit${n}thermostatTemp`]);
    if (temp == null && room == null) { idle.push(n); continue; }
    if (setting(`Circuit${n}WorkState`) === 0) { off.push(n); continue; }
    shown.push({ n, temp, room, type: CIRCUIT_TYPE[setting(`Circuit${n}TypeSettings`)], mode: setting(`Circuit${n}WorkState`) });
  }
  return { shown, idle, off };
}

// Animation phase from the clock, so a re-render doesn't make the flowing pipes jump.
const phase = () => `animation-delay:-${(Date.now() % 800) / 1000}s`;
function pipe(cls, hot) {
  return `<i class="p ${cls}${hot ? ' hot moving' : ''}"${hot ? ` style="${phase()}"` : ''} aria-hidden="true"></i>`;
}

function nodeHTML(n) {
  const marker = n.tank
    ? `<span class="n-tank" aria-hidden="true" style="--c:${n.color};--c-top:${n.topColor || n.color}"></span>`
    : `<span class="n-dot" aria-hidden="true" style="--c:${n.color}"></span>`;
  const temp = n.temp == null
    ? '<span class="n-temp">—</span>'
    : `<span class="n-temp">${n.temp.toFixed(1)}<sup>°C</sup></span>`;
  const label = `${n.name}, ${n.temp == null ? 'no reading' : `${n.temp.toFixed(1)} degrees`}. Show details`;
  return `<button class="node" type="button" data-sheet="${n.id}" aria-label="${esc(label)}">${marker}
    <span><span class="n-name">${esc(n.name)}</span>${n.sub ? `<span class="n-sub">${esc(n.sub)}</span>` : ''}${n.chip || ''}</span>
    ${temp}${n.kids && n.kids.length ? pipe('p-down', n.hotDown) : ''}</button>`;
}

// Children hang off the parent's pipe. flowTo is the index of the child heat is flowing into.
function treeHTML(kids, flowTo) {
  return kids.map((k, j) => `<li>${pipe('p-in', flowTo != null && flowTo >= j)}${pipe('p-el', flowTo === j)}${j < kids.length - 1 ? pipe('p-on', flowTo != null && flowTo > j) : ''}
    ${nodeHTML(k)}${k.kids && k.kids.length ? `<ul>${treeHTML(k.kids, null)}</ul>` : ''}</li>`).join('');
}

function renderLoop() {
  const v = state.values || {};
  const run = currentRun();
  const freq = typeof v[FREQ_KEY] === 'number' ? v[FREQ_KEY] : null;
  const running = freq != null && freq > 0;
  const frosting = running && !!run.defrost;
  const target = running && !frosting && run.open ? run.open.target : null;

  const outdoor = reading(v.TempWthr);
  const inT = reading(v.MODwaterinlettemp);
  const outT = reading(v.MODwateroutlettemp);
  const dhw = reading(v.TempCWU);
  const buf = reading(v.TempBuforDown);
  const bufTop = reading(v.TempBuforUp);
  const dSet = setting('HDWTSetPoint');
  const dHyst = setting('HDWTSetPointDownHist');
  const bSet = setting('BuforsetPoint');

  const outVals = hist.map((s) => reading(s.v.TempWthr)).filter((x) => x != null);
  const hours = hist.length ? Math.max(1, Math.round((Date.now() - hist[0].t) / 3600000)) : 0;

  const circ = circuitsInfo();
  const circuitNodes = circ.shown.map((c) => ({
    id: `c${c.n}`,
    name: `Circuit ${c.n}`,
    sub: c.type && c.room != null ? `${c.type}, room ${fmtTemp(c.room)}` : c.type || (c.room != null ? `Room ${fmtTemp(c.room)}` : ''),
    chip: c.mode != null ? `<span class="chip">${esc(WORK_STATE[c.mode] || c.mode)}</span>` : '',
    temp: c.temp,
    color: tColor(c.temp),
  }));

  const hpKids = [];
  if (dhw != null || dSet != null) {
    hpKids.push({
      id: 'dhw', name: 'Hot water tank', tank: true, temp: dhw, color: tColor(dhw), topColor: tColor(dhw != null ? dhw + 1.5 : null),
      sub: dSet != null ? `Target ${dSet}${C}${dHyst != null ? `, reheats below ${dSet - dHyst}${C}` : ''}` : '',
    });
  }
  if (buf != null || bSet != null) {
    hpKids.push({
      id: 'buf', name: 'Buffer tank', tank: true, temp: buf, color: tColor(buf), topColor: tColor(bufTop != null ? bufTop : buf),
      sub: bufTop != null && bSet != null ? `Top ${fmtTemp(bufTop)}, target ${bSet}${C}`
        : bufTop != null ? `Top ${fmtTemp(bufTop)}` : bSet != null ? `Target ${bSet}${C}` : '',
      kids: circuitNodes,
    });
  } else {
    hpKids.push(...circuitNodes);
  }
  const flowTo = target ? hpKids.findIndex((k) => k.id === target) : -1;

  const chip = frosting ? '<span class="chip frost">Defrosting</span>'
    : running ? `<span class="chip run">Running ${freq} Hz</span>`
      : freq === 0 ? '<span class="chip">Idle</span>' : '';
  const hpTarget = HP_TARGET_LIVE ? reading(liveValue(HP_TARGET_LIVE)) : null;
  const hp = {
    id: 'hp', name: 'Heat pump', temp: outT, color: tColor(outT), chip, kids: hpKids, hotDown: running && !frosting,
    sub: [
      inT != null || outT != null ? `Water in ${inT != null ? inT.toFixed(1) : '—'}, out ${fmtTemp(outT)}` : null,
      hpTarget != null ? `target ${fmtTemp(hpTarget)}` : null,
    ].filter(Boolean).join(', ').replace(/^t/, 'T'),
  };
  const out = {
    id: 'outdoor', name: 'Outdoor air', temp: outdoor, color: tColor(outdoor),
    sub: outVals.length > 1 ? `Last ${hours} h ${Math.min(...outVals).toFixed(1)} to ${fmtTemp(Math.max(...outVals))}` : 'Weather sensor',
  };

  const flow = $('flow');
  flow.style.setProperty('--flow', tColor(outT));
  const html = `<li>${pipe('p-air')}${nodeHTML(out)}</li>
    <li>${nodeHTML(hp)}${hpKids.length ? `<ul>${treeHTML(hpKids, flowTo >= 0 ? flowTo : null)}</ul>` : ''}</li>`;
  // The animation phase changes every call; compare without it.
  const sig = html.replace(/animation-delay:-[\d.]+s/g, '');
  if (flow.dataset.sig !== sig) { flow.innerHTML = html; flow.dataset.sig = sig; }

  const offParts = circ.off.map((n) => (isWritable(`Circuit${n}WorkState`)
    ? `<button type="button" class="inline-link" data-edit="Circuit${n}WorkState">Circuit ${n}</button>`
    : `Circuit ${n}`));
  const notes = [];
  if (circ.off.length) {
    const tap = circ.off.some((n) => isWritable(`Circuit${n}WorkState`)) ? ` Tap ${circ.off.length > 1 ? 'one' : 'it'} to turn it back on.` : '';
    notes.push(`Switched off: ${offParts.join(', ')}.${tap}`);
  }
  if (circ.idle.length) notes.push(`No sensor data from circuit${circ.idle.length > 1 ? 's' : ''} ${circ.idle.join(', ')}.`);
  setHTML($('circuitsIdle'), notes.join(' '));
}

// Unnamed live values (editParams.informationParams). Only meanings that were checked are named:
// against the controller panel (#212 PUMP_i, #35 valve, #33 Preset temperature), or because the
// value always equals a named regParams reading or the ecoNET diagram variable it matches.
// Everything else is shown by its number only.
const PUMP_I_FLAG = M.LIVE.PUMP_I;
const HP_TARGET_LIVE = M.LIVE.HP_TARGET;
const HP_TARGET = `i${HP_TARGET_LIVE}`; // key in history samples
const HP_HYST = M.HP_HYST;
const VALVE_LIVE = M.LIVE.VALVE;

const LIVE_LABELS = {
  11: 'Hot water temperature',      // = TempCWU
  12: 'Hot water target',           // = HDWTSetPoint
  13: 'On while the valve is on the buffer',
  21: 'Buffer temperature',         // = TempBuforDown
  33: 'Heat pump preset temperature',
  34: 'Outdoor temperature',        // = TempWthr
  35: 'Valve: 1 buffer, 0 hot water',
  51: 'Hydraulic separator temperature', // the ecoNET diagram's temp_sprzeglo
  61: 'Circuit 2 temperature',      // = TempCircuit2
  141: 'Compressor frequency',      // = MODOperatingfrequency
  202: 'Water outlet',              // = MODwateroutlettemp
  203: 'Water inlet',               // = MODwaterinlettemp
  212: 'PUMP_i water pump',
  62: 'Circuit 2 calculated flow temp',
};
const LIVE_UNITS = { 141: 'Hz' };

const liveValue = (id) => (state && state.live && state.live[id] ? state.live[id].v : null);

function fmtLive(id, v) {
  if (v == null) return '—';
  if (typeof v !== 'number') return String(v);
  const unit = id in LIVE_UNITS ? LIVE_UNITS[id] : state.live[id] && state.live[id].unit === 1 ? '°C' : '';
  return `${+v.toFixed(2)}${unit ? ` ${unit}` : ''}`;
}

// Compressor speed with how long it has been running or resting.
function compressorClock() {
  const v = (state && state.values) || {};
  const f = typeof v[FREQ_KEY] === 'number' ? v[FREQ_KEY] : liveValue(141);
  if (typeof f !== 'number') return ['—', '#141'];
  const run = currentRun();
  let note = 'off';
  if (f > 0 && run.defrost) note = `defrosting for ${fmtDuration(Date.now() - run.defrost.start)}`;
  else if (f > 0) note = run.open ? `running for ${run.open.beforeHistory ? 'over ' : ''}${fmtDuration(Date.now() - run.open.start)}` : 'running';
  else if (run.lastStopped && !run.open) note = `off for ${fmtDuration(Date.now() - run.lastStopped.stop)}`;
  return [`${f}\u00a0Hz`, note];
}

function hpDetailRows() {
  const pump = liveValue(PUMP_I_FLAG);
  const valve = M.valveTank(liveValue(VALVE_LIVE));
  return [
    ['Compressor clock', ...compressorClock()],
    ['PUMP_i water pump', pump === 'on' ? 'On' : pump === 'off' ? 'Off' : '—', `#${PUMP_I_FLAG}`],
    ['Valve', valve === 'dhw' ? 'Hot water' : valve === 'buf' ? 'Buffer' : '—', `#${VALVE_LIVE}`],
  ];
}

function renderHpDetails() {
  const rows = hpDetailRows();
  setHTML($('hpDetails'), rows.map(([label, value, note], i) => `<div class="stat${i === 0 && rows.length % 2 ? ' wide' : ''}"><span>${esc(label)}</span><b>${esc(value)}</b><small>${esc(note)}</small></div>`).join(''));
}

// ---------- alarms, device info, settings, live values ----------

function renderAlarms() {
  const alarms = state.alarms || [];
  const active = alarms.filter((a) => !a.toDate);
  $('alarmCount').textContent = alarms.length ? `${alarms.length} recorded${active.length ? `, ${active.length} active` : ''}` : '';

  const banner = $('alarmBanner');
  banner.hidden = active.length === 0;
  banner.textContent = active.length
    ? `Active alarm${active.length > 1 ? 's' : ''}: ${active.map((a) => `code ${a.code} since ${fmtDateTime(parseDeviceDate(a.fromDate))}`).join(', ')}`
    : '';

  const list = showAllAlarms ? alarms : alarms.slice(0, 8);
  setHTML($('alarms'), list.length
    ? list.map((a) => {
      const from = parseDeviceDate(a.fromDate);
      const to = parseDeviceDate(a.toDate);
      return `<li class="${to ? '' : 'alarm-active'}"><div class="main"><b>Code ${esc(a.code)}</b><span>${from ? fmtDateTime(from) : '—'}</span></div>
        <div class="val">${to ? fmtDuration(to - from) : 'Active now'}<small>${to ? 'cleared' : ''}</small></div></li>`;
    }).join('')
    : '<li class="empty">No alarms recorded.</li>');

  const more = $('alarmsMore');
  more.hidden = alarms.length <= 8;
  more.textContent = showAllAlarms ? 'Show fewer' : `Show all ${alarms.length}`;
}

function renderInfo() {
  const i = state.info || {};
  const rows = [
    ['Controller', i.controllerID],
    ['Controller firmware', i.moduleASoftVer],
    ['Panel firmware', i.modulePanelSoftVer],
    ['ecoNET software', i.softVer],
    ['Wi-Fi', i.ssid ? `${i.ssid}, ${i.signal} dBm, ${i.quality}%` : null],
    ['IP address', i.wlan0],
    ['Cloud server', i.ecosrvAddr],
    ['Device UID', i.uid],
  ].filter(([, val]) => val != null && val !== '');
  setHTML($('info'), rows.map(([k, val]) => `<dt>${esc(k)}</dt><dd>${esc(val)}</dd>`).join(''));
}

function renderSettings() {
  const settings = (state && state.settings) || {};
  const names = Object.keys(settings).sort((a, b) => a.localeCompare(b));
  $('settingsCount').textContent = names.length ? `${names.length}` : '';
  if (!$('settingsGroup').open) return;
  const q = $('settingsFilter').value.trim().toLowerCase();
  const rows = names
    .filter((n) => !q || `${n} ${paramLabel(n)}`.toLowerCase().includes(q))
    .map((n) => {
      const s = settings[n];
      const label = paramLabel(n);
      const range = s.max > s.min ? `${s.min} to ${s.max}` : '';
      const status = s.ambiguous ? 'Ambiguous' : s.editable && s.writable ? 'Offline' : 'Read-only';
      return `<li><div class="main"><b>${esc(label)}</b><span>${label !== n ? `${esc(n)}${range ? ', ' : ''}` : ''}${esc(range)}</span></div>
        <div class="val">${esc(fmtParam(n, s.value))}</div>
        <div class="act">${isWritable(n) ? `<button type="button" class="btn slim" data-edit="${esc(n)}">Change</button>` : `<span class="quiet small">${status}</span>`}</div></li>`;
    });
  setHTML($('settingsList'), rows.join('') || `<li class="empty">${names.length ? 'No settings match that filter.' : 'Settings haven\'t been read from the controller yet.'}</li>`);
}

function renderLiveTable() {
  const live = (state && state.live) || {};
  const ids = Object.keys(live);
  $('liveCount').textContent = ids.length ? `${ids.length}` : '';
  if (!$('liveDetails').open) return;
  const q = $('liveFilter').value.trim().toLowerCase();
  const rows = ids
    .filter((id) => !q || `${id} ${LIVE_LABELS[id] || ''} ${live[id].v}`.toLowerCase().includes(q))
    .sort((a, b) => (live[b].changedAt || 0) - (live[a].changedAt || 0) || a - b)
    .map((id) => `<li><div class="main"><b>${esc(LIVE_LABELS[id] || 'Not named by the controller')}</b><span>#${esc(id)}</span></div>
      <div class="val">${esc(fmtLive(id, live[id].v))}<small>${live[id].changedAt ? `changed ${fmtAgo(live[id].changedAt)}` : ''}</small></div></li>`);
  setHTML($('liveList'), rows.join('') || `<li class="empty">${ids.length ? 'No values match that filter.' : 'No live values yet.'}</li>`);
}

// ---------- chart ----------

// Limit bands come from lib/model.js (LIMITS): each limit is a controller setting or reported value.
const hpHystKey = M.hpHystKey;
const sampleGetter = (p) => M.getter(p, state && state.settings);
const limitEvents = (samples, key, def) => M.limitEvents(samples, key, def, state && state.settings);

// The charts' time window: a span ending now (live), or ending at a fixed time picked on the
// timeline scrubber. Kept inside the last 24 h.
const MIN_SPAN = 10 * 60000;
let viewSpan = rangeHours * 3600000;
let viewEnd = null; // null = follows now

function viewWindow() {
  const now = Date.now();
  let end = viewEnd == null ? now : Math.min(viewEnd, now);
  end = Math.max(end, now - DAY_MS + viewSpan);
  return [end - viewSpan, end];
}

function visibleSamples() {
  const [from, to] = viewWindow();
  return hist.filter((s) => s.t >= from && s.t <= to);
}

// "last 6 h" while live, "14:20 to 16:05" when pinned
function windowText() {
  const [from, to] = viewWindow();
  return viewEnd == null ? `last ${fmtDuration(viewSpan)}` : `${fmtTime(from)} to ${fmtTime(to)}`;
}

// ---------- timeline scrubber ----------

let scrubCache = '';
function renderScrub(m) {
  const box = $('scrubBox');
  box.hidden = hist.length < 2;
  if (box.hidden) return;
  const now = Date.now();
  const lo = now - DAY_MS;
  const [from, to] = viewWindow();
  const pct = (t) => ((t - lo) / DAY_MS) * 100;
  // Line the strip up with the charts' plot area
  $('scrub').style.margin = `4px ${m.right}px 0 ${m.left}px`;
  $('scrubAxis').style.margin = `4px ${m.right}px 0 ${m.left}px`;
  const l = pct(from);
  const r = pct(to);
  $('scrubWin').style.left = `${l}%`;
  $('scrubWin').style.width = `${Math.max(0, r - l)}%`;
  $('scrubShadeL').style.cssText = `left:0;width:${l}%`;
  $('scrubShadeR').style.cssText = `left:${r}%;right:0`;
  $('scrubLabel').textContent = viewEnd == null
    ? `Last ${fmtDuration(to - from)}`
    : `${fmtTime(from)} to ${fmtTime(to)}, ${fmtDuration(to - from)}`;
  $('scrubNow').hidden = viewEnd == null;
  for (const [id, t] of [['scrubL', from], ['scrubR', to]]) {
    const h = $(id);
    h.setAttribute('aria-valuemin', '0');
    h.setAttribute('aria-valuemax', '1440');
    h.setAttribute('aria-valuenow', String(Math.round((t - lo) / 60000)));
    h.setAttribute('aria-valuetext', fmtTime(t));
  }

  // Overview of the whole day: compressor speed, hot water stretches tinted. Redrawn once a minute.
  const sig = `${hist.length}|${Math.floor(now / 60000)}`;
  if (sig === scrubCache) return;
  scrubCache = sig;
  const N = 300;
  const peak = new Array(N).fill(null);
  const dhw = new Array(N).fill(false);
  for (const p of hist) {
    const k = Math.floor(((p.t - lo) / DAY_MS) * N);
    if (k < 0 || k >= N) continue;
    const f = freqValue(p);
    if (f != null) peak[k] = Math.max(peak[k] || 0, f);
    if (f > 0 && M.valveTank(p.v[`i${VALVE_LIVE}`]) === 'dhw') dhw[k] = true;
  }
  const w = 1000 / N;
  let area = '';
  let open = false;
  for (let k = 0; k < N; k++) {
    if (peak[k] == null) { if (open) { area += `L${(k * w).toFixed(1)},40Z`; open = false; } continue; }
    const yy = (40 - Math.min(1, peak[k] / 70) * 36).toFixed(1);
    area += open ? `L${(k * w).toFixed(1)},${yy}` : `M${(k * w).toFixed(1)},40L${(k * w).toFixed(1)},${yy}`;
    area += `L${((k + 1) * w).toFixed(1)},${yy}`;
    open = true;
  }
  if (open) area += `L1000,40Z`;
  const tint = dhw.map((on, k) => (on ? `<rect class="s-dhw" x="${(k * w).toFixed(1)}" y="36" width="${(w + 0.5).toFixed(1)}" height="4"/>` : '')).join('');
  $('scrubSvg').innerHTML = `<path class="s-area" d="${area}"/>${tint}`;
  setHTML($('scrubAxis'), [0, 6, 12, 18].map((h) => `<span>${fmtTime(lo + h * 3600000)}</span>`).join('') + '<span>now</span>');
}

let chartFrame = 0;
function scheduleChart() {
  if (!chartFrame) chartFrame = requestAnimationFrame(() => { chartFrame = 0; renderChart(); });
}

// Move the window. keepSpan pans (the window keeps its length and stops at the ends);
// otherwise the edges are clipped to the last 24 h. Ending within a few minutes of now goes live.
function setWindow(from, to, keepSpan = false) {
  const now = Date.now();
  const lo = now - DAY_MS;
  let span = Math.min(DAY_MS, Math.max(MIN_SPAN, to - from));
  if (keepSpan) {
    from = Math.max(lo, from);
    to = Math.min(now, from + span);
    from = to - span;
  } else {
    from = Math.max(lo, from);
    to = Math.min(now, to);
    span = Math.max(MIN_SPAN, to - from);
  }
  viewSpan = span;
  viewEnd = now - to < DAY_MS * 0.006 ? null : to;
  hoverIndex = null;
  scheduleChart();
}

const scrubEl = $('scrub');
let scrubDrag = null;
scrubEl.addEventListener('pointerdown', (ev) => {
  if (ev.button > 0) return;
  const rect = scrubEl.getBoundingClientRect();
  let mode = ev.target.id === 'scrubL' ? 'left' : ev.target.id === 'scrubR' ? 'right' : ev.target.closest('#scrubWin') ? 'pan' : 'jump';
  if (mode === 'jump') {
    // Tap outside the window: centre it there, then keep dragging to pan
    const t = Date.now() - DAY_MS + ((ev.clientX - rect.left) / rect.width) * DAY_MS;
    setWindow(t - viewSpan / 2, t + viewSpan / 2, true);
    mode = 'pan';
  }
  const [from, to] = viewWindow();
  scrubDrag = { mode, x: ev.clientX, from, to, w: rect.width };
  scrubEl.setPointerCapture(ev.pointerId);
  $('scrubWin').classList.add('dragging');
  ev.preventDefault();
});
scrubEl.addEventListener('pointermove', (ev) => {
  const d = scrubDrag;
  if (!d) return;
  const dt = ((ev.clientX - d.x) / d.w) * DAY_MS;
  if (d.mode === 'left') setWindow(Math.min(d.from + dt, d.to - MIN_SPAN), d.to);
  else if (d.mode === 'right') setWindow(d.from, Math.max(d.to + dt, d.from + MIN_SPAN));
  else setWindow(d.from + dt, d.to + dt, true);
});
const endScrub = () => { scrubDrag = null; $('scrubWin').classList.remove('dragging'); };
scrubEl.addEventListener('pointerup', endScrub);
scrubEl.addEventListener('pointercancel', endScrub);
for (const [id, edge] of [['scrubL', 'left'], ['scrubR', 'right']]) {
  $(id).addEventListener('keydown', (ev) => {
    const dir = ev.key === 'ArrowLeft' ? -1 : ev.key === 'ArrowRight' ? 1 : 0;
    if (!dir) return;
    ev.preventDefault();
    const step = (ev.shiftKey ? 30 : 5) * 60000 * dir;
    const [from, to] = viewWindow();
    if (edge === 'left') setWindow(Math.min(from + step, to - MIN_SPAN), to);
    else setWindow(from, Math.max(to + step, from + MIN_SPAN));
  });
}
$('scrubNow').addEventListener('click', () => { viewEnd = null; hoverIndex = null; renderChart(); });

function activeSeries(samples) {
  return SERIES.filter((s) => samples.some((p) => seriesValue(s, p.v[s.key]) != null));
}

function niceStep(span, target) {
  const raw = span / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
}

// Path through the given points, starting a new segment across gaps in the data.
function linePath(points, x, y) {
  let d = '';
  let prevT = null;
  for (const [t, val] of points) {
    if (val == null) { prevT = null; continue; }
    d += `${prevT == null || t - prevT > GAP_MS ? 'M' : 'L'}${x(t).toFixed(1)},${y(val).toFixed(1)}`;
    prevT = t;
  }
  return d;
}

function renderTrendControls(all) {
  setHTML($('chips'), all.map((s) => `<button type="button" class="schip" data-series="${s.key}" aria-pressed="${!hidden.has(s.key)}" style="--c:var(${s.color})"><i class="${s.dashed ? 'dash' : ''}"></i>${esc(s.label)}</button>`).join(''));
  const options = [...all.filter((s) => LIMITS[s.key]).map((s) => [s.key, s.label]), ['off', 'None']];
  const sel = $('limitSel');
  const valid = options.some(([k]) => k === limitKey) ? limitKey : 'off';
  if (setHTML(sel, options.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')) || sel.value !== valid) sel.value = valid;
  for (const b of document.querySelectorAll('[data-range]')) b.setAttribute('aria-pressed', String(viewEnd == null && Number(b.dataset.range) * 3600000 === viewSpan));
}

function renderChart() {
  if (!isShown('p-trend')) return;
  const samples = visibleSamples();
  const all = activeSeries(samples);
  renderTrendControls(all);
  const series = all.filter((s) => !hidden.has(s.key));
  const limitSeries = series.find((s) => s.key === limitKey && LIMITS[s.key]);
  const limitDef = limitSeries ? LIMITS[limitKey] : null;
  renderHistoryTable(samples, series);

  const enough = samples.length >= 2 && series.length > 0;
  const hasFreq = samples.some((p) => freqValue(p) != null);
  $('chartEmpty').hidden = enough;
  $('chartEmpty').textContent = samples.length < 2
    ? 'Collecting data. The chart fills in as readings arrive.'
    : 'Every line is switched off. Tap a name above to show it.';
  $('chartSvg').replaceChildren();
  $('freqSvg').replaceChildren();
  $('freqTitle').hidden = !(samples.length >= 2 && hasFreq);
  $('freqTitle').textContent = `Compressor speed (Hz). Open circle is a start, filled is a stop, blue bands are defrosts (${analysis().defrostBasis}), the bar on top shows when the PUMP_i water pump is on.`;
  $('freqChart').hidden = !(samples.length >= 2 && hasFreq);
  charts = null;
  renderSampleSize(samples);
  const W = $('charts').clientWidth;
  const narrow = W < 520;
  const m = { left: 36, right: narrow ? 46 : 100 };
  renderScrub(m);
  if (samples.length < 2) { $('readout').innerHTML = ''; $('limitSummary').textContent = ''; return; }
  if (!W) return;

  const [tMin, tMax] = viewWindow();
  const iw = W - m.left - m.right;
  const defrosts = analysis().defrosts.filter((d) => d.end >= tMin);
  const frame = { W, m, iw, tMin, tMax, samples, defrosts, narrow, x: (t) => m.left + ((t - tMin) / (tMax - tMin)) * iw };

  const events = limitDef ? limitEvents(samples, limitKey, limitDef) : [];
  const layers = [];
  if (enough) layers.push(drawTempChart(frame, series, limitDef, events, !hasFreq));
  if (hasFreq) layers.push(drawFreqChart(frame));
  charts = { frame, series, limitSeries, limitDef, layers };

  for (const L of layers) {
    const move = (ev) => {
      const r = L.svg.getBoundingClientRect();
      const t = tMin + ((ev.clientX - r.left - m.left) / iw) * (tMax - tMin);
      showAt(nearestIndex(samples, t));
    };
    L.hit.addEventListener('pointerdown', move);
    L.hit.addEventListener('pointermove', move);
    L.hit.addEventListener('pointerleave', (ev) => { if (ev.pointerType === 'mouse') showAt(null); });
  }

  renderLimitSummary(samples, limitSeries, limitDef, events);
  renderSampleSize(samples);
  renderCurve();
  showAt(hoverIndex != null ? Math.min(hoverIndex, samples.length - 1) : null);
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

function drawXTicks(svg, frame, yText) {
  const { tMin, tMax, x, iw } = frame;
  // Smallest round step that leaves about 64 px between labels
  const steps = [5, 10, 15, 30, 60, 120, 180, 240, 360];
  const xStep = (steps.find((s) => (s * 60000 / (tMax - tMin)) * iw >= 64) || 360) * 60000;
  const tzOffset = new Date().getTimezoneOffset() * 60000;
  let lastX = -Infinity;
  for (let tick = Math.ceil((tMin - tzOffset) / xStep) * xStep + tzOffset; tick <= tMax; tick += xStep) {
    const xx = x(tick);
    if (xx - lastX < 56) continue;
    lastX = xx;
    const t = svgEl('text', { class: 'tick', x: xx, y: yText, 'text-anchor': 'middle' });
    t.textContent = fmtTime(tick);
    svg.append(t);
  }
}

function drawDefrostBands(svg, frame, top, ih) {
  const { x, m, iw, tMin } = frame;
  for (const d of frame.defrosts) {
    const x1 = x(Math.max(d.start, tMin));
    const x2 = Math.min(x(d.end), m.left + iw);
    svg.append(svgEl('rect', { class: 'frost', x: x1, y: top, width: Math.max(2, x2 - x1), height: ih }));
  }
}

// Thin bar above the compressor plot for the stretches PUMP_i was on.
function drawPumpStrip(svg, frame) {
  const { samples, x, m, iw } = frame;
  const key = `i${PUMP_I_FLAG}`;
  let from = null;
  const flush = (to) => {
    if (from == null) return;
    const x1 = Math.max(x(from), m.left);
    const x2 = Math.min(x(to), m.left + iw);
    svg.append(svgEl('rect', { class: 'pump', x: x1, y: 0, width: Math.max(2, x2 - x1), height: 4, rx: 2 }));
    from = null;
  };
  for (let i = 0; i < samples.length; i++) {
    const p = samples[i];
    const prev = samples[i - 1];
    if (prev && p.t - prev.t > GAP_MS) flush(prev.t);
    if (p.v[key] === 1) { if (from == null) from = p.t; } else flush(p.t);
  }
  if (samples.length) flush(samples[samples.length - 1].t);
}

function crosshairLayer(svg, frame, top, ih, kind, y) {
  const cross = svgEl('line', { class: 'cross', y1: top, y2: top + ih, visibility: 'hidden' });
  const dots = svgEl('g');
  const hit = svgEl('rect', { class: 'hitbox', x: frame.m.left, y: top, width: frame.iw, height: ih });
  svg.append(cross, dots, hit);
  return { kind, svg, y, cross, dots, hit };
}

function drawTempChart(frame, series, limitDef, events, showXTicks) {
  const svg = $('chartSvg');
  const { W, m, iw, x, samples, narrow } = frame;
  const H = narrow ? 240 : 300;
  const top = 10;
  const ih = H - top - (showXTicks ? 26 : 8);

  // Limit values per sample, for the band and the y-domain
  const limits = limitDef
    ? samples.map((p) => { const g = sampleGetter(p); return [p.t, limitDef.lower(g), limitDef.upper(g)]; })
    : [];

  let lo = Infinity;
  let hi = -Infinity;
  const extend = (val) => { if (val != null) { lo = Math.min(lo, val); hi = Math.max(hi, val); } };
  for (const p of samples) for (const s of series) extend(seriesValue(s, p.v[s.key]));
  for (const [, l, u] of limits) { extend(l); extend(u); }
  if (hi - lo < 4) { const mid = (hi + lo) / 2; lo = mid - 2; hi = mid + 2; }
  const step = niceStep(hi - lo, ih < 220 ? 4 : 5);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const y = (val) => top + (1 - (val - lo) / (hi - lo)) * ih;

  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('height', H);
  drawDefrostBands(svg, frame, top, ih);
  drawYGrid(svg, frame, y, lo, hi, step, (v) => `${+v.toFixed(1)}°`);
  if (showXTicks) drawXTicks(svg, frame, H - 6);

  // Limit band: shaded between lower and upper, dashed edges, labelled at the left
  if (limitDef && limits.length) {
    const color = cssVar(seriesByKey(limitKey).color);
    // One shaded polygon per stretch where both limits exist, so the band breaks at gaps.
    const segs = [];
    let cur = [];
    for (const r of limits) {
      const ok = r[1] != null && r[2] != null;
      const prev = cur[cur.length - 1];
      if (!ok || (prev && r[0] - prev[0] > GAP_MS)) {
        if (cur.length > 1) segs.push(cur);
        cur = ok ? [r] : [];
      } else cur.push(r);
    }
    if (cur.length > 1) segs.push(cur);
    for (const seg of segs) {
      const fwd = seg.map(([t, , u]) => `${x(t).toFixed(1)},${y(u).toFixed(1)}`);
      const back = seg.slice().reverse().map(([t, l]) => `${x(t).toFixed(1)},${y(l).toFixed(1)}`);
      svg.append(svgEl('path', { class: 'band', d: `M${fwd.join('L')}L${back.join('L')}Z`, fill: color }));
    }
    const first = limits.find(([, l, u]) => l != null || u != null);
    for (const [idx, name, dy] of [[2, limitDef.upperName, -5], [1, limitDef.lowerName, 13]]) {
      const pts = limits.map((r) => [r[0], r[idx]]);
      svg.append(svgEl('path', { class: 'lim', d: linePath(pts, x, y) }));
      if (first && first[idx] != null) {
        const t = svgEl('text', { class: 'limtxt', x: x(first[0]) + 6, y: y(first[idx]) + dy });
        t.textContent = `${name} ${+first[idx].toFixed(1)}°`;
        svg.append(t);
      }
    }
  }

  // Series lines; other series fade back while limits are shown
  const ends = [];
  for (const s of series) {
    const pts = samples.map((p) => [p.t, seriesValue(s, p.v[s.key])]);
    const faded = limitDef && s.key !== limitKey;
    svg.append(svgEl('path', { class: 'line', d: linePath(pts, x, y), stroke: cssVar(s.color), 'stroke-opacity': faded ? 0.3 : 1, 'stroke-dasharray': s.dashed ? '5 4' : 'none' }));
    const last = pts.filter(([, v]) => v != null).pop();
    if (last) ends.push({ s, y: y(last[1]), val: last[1], faded });
  }

  // Limit crossings: ▼ fell below the lower limit, ▲ reached the upper one
  for (const e of events) {
    const cx = x(e.t);
    const cy = y(e.val);
    const d = e.kind === 'below'
      ? `M${cx - 5},${cy - 9}L${cx + 5},${cy - 9}L${cx},${cy - 2}Z`
      : `M${cx - 5},${cy + 9}L${cx + 5},${cy + 9}L${cx},${cy + 2}Z`;
    svg.append(svgEl('path', { class: 'event', d }));
  }

  // Direct labels at the right edge, nudged apart so they never overlap
  ends.sort((a, b) => a.y - b.y);
  for (let i = 0; i < ends.length; i++) ends[i].ly = i ? Math.max(ends[i].y, ends[i - 1].ly + 14) : ends[i].y;
  const overflow = (ends.length ? ends[ends.length - 1].ly : 0) - (top + ih);
  if (overflow > 0) for (const e of ends) e.ly -= overflow;
  for (const e of ends) {
    const t = svgEl('text', { class: 'end', x: m.left + iw + 6, y: e.ly + 4, fill: cssVar(e.s.color), 'fill-opacity': e.faded ? 0.55 : 1 });
    t.textContent = narrow ? e.val.toFixed(1) : `${e.val.toFixed(1)} ${e.s.label}`;
    svg.append(t);
  }

  return crosshairLayer(svg, frame, top, ih, 'temp', y);
}

function drawFreqChart(frame) {
  const svg = $('freqSvg');
  const { W, x, samples, m, iw } = frame;
  const H = 100;
  const top = 8; // room for the PUMP_i strip above the plot
  const ih = H - top - 24;

  const maxF = Math.max(10, ...samples.map(freqValue).filter((v) => v != null));
  const step = niceStep(maxF, 2);
  const hi = Math.ceil(maxF / step) * step;
  const y = (val) => top + (1 - val / hi) * ih;

  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('height', H);
  drawPumpStrip(svg, frame);
  drawDefrostBands(svg, frame, top, ih);
  drawYGrid(svg, frame, y, 0, hi, step, (v) => `${v}`);
  drawXTicks(svg, frame, H - 4);

  // Filled area per continuous run of readings
  const pts = samples.map((p) => [p.t, freqValue(p)]);
  const line = linePath(pts, x, y);
  const area = line.split('M').filter(Boolean).map((seg) => {
    const coords = seg.split('L');
    const firstX = coords[0].split(',')[0];
    const lastX = coords[coords.length - 1].split(',')[0];
    return `M${firstX},${y(0)}L${seg}L${lastX},${y(0)}Z`;
  }).join('');
  svg.append(svgEl('path', { class: 'farea', d: area }));
  svg.append(svgEl('path', { class: 'fline', d: line }));
  // Starts and stops of the runs in the cycle list, so both always show the same runs.
  for (const c of analysis().cycles) {
    for (const [t, cls] of [[c.beforeHistory ? null : c.start, 'm-start'], [c.stop, 'm-stop']]) {
      if (t != null && t >= frame.tMin && t <= frame.tMax) svg.append(svgEl('circle', { class: cls, cx: x(t), cy: y(0), r: 4 }));
    }
  }

  const last = pts.filter(([, v]) => v != null).pop();
  if (last) {
    const t = svgEl('text', { class: 'end', x: m.left + iw + 6, y: Math.min(y(last[1]) + 4, top + ih), fill: cssVar('--s-freq') });
    t.textContent = `${last[1]} Hz`;
    svg.append(t);
  }

  return crosshairLayer(svg, frame, top, ih, 'freq', y);
}

function nearestIndex(samples, t) {
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t < t) lo = mid; else hi = mid;
  }
  return Math.abs(samples[lo].t - t) <= Math.abs(samples[hi].t - t) ? lo : hi;
}

// Values under the crosshair, or the latest values when nothing is selected.
function showAt(i) {
  if (!charts) return;
  const { frame, series, limitSeries, limitDef, layers } = charts;
  hoverIndex = i;
  const idx = i == null ? frame.samples.length - 1 : i;
  const p = frame.samples[idx];
  const xx = frame.x(p.t);
  const ring = cssVar('--panel');

  for (const L of layers) {
    L.dots.replaceChildren();
    if (i == null) { L.cross.setAttribute('visibility', 'hidden'); continue; }
    L.cross.setAttribute('x1', xx);
    L.cross.setAttribute('x2', xx);
    L.cross.setAttribute('visibility', 'visible');
    if (L.kind === 'temp') {
      for (const s of series) {
        const val = seriesValue(s, p.v[s.key]);
        if (val != null) L.dots.append(svgEl('circle', { cx: xx, cy: L.y(val), r: 3.5, fill: cssVar(s.color), stroke: ring, 'stroke-width': 1.5 }));
      }
    } else if (freqValue(p) != null) {
      L.dots.append(svgEl('circle', { cx: xx, cy: L.y(freqValue(p)), r: 3.5, fill: cssVar('--s-freq'), stroke: ring, 'stroke-width': 1.5 }));
    }
  }

  const f = freqValue(p);
  const frost = M.defrostAt(frame.defrosts, p.t);
  const stateText = frost ? `defrost, compressor ${f} Hz` : f == null ? '' : f > 0 ? `compressor ${f} Hz` : 'compressor off';
  const rows = series.map((s) => {
    const val = seriesValue(s, p.v[s.key]);
    return `<li style="--c:var(${s.color})"><i class="${s.dashed ? 'dash' : ''}"></i><span>${esc(s.label)}</span><b>${val == null ? '—' : `${val.toFixed(1)}°`}</b></li>`;
  });

  const extra = [];
  if (limitDef) {
    const g = sampleGetter(p);
    for (const [name, val] of [[limitDef.upperName, limitDef.upper(g)], [limitDef.lowerName, limitDef.lower(g)]]) {
      if (val != null) extra.push([`${name} (${lowerFirst(limitSeries.label)})`, `${+val.toFixed(1)}°`, 'dash']);
    }
  }
  // HP target and heating hysteresis as the controller reports them (skipped when the HP band already shows them).
  if (HP_TARGET && limitKey !== 'MODwateroutlettemp') {
    const g = sampleGetter(p);
    const tgt = g(HP_TARGET);
    const key = hpHystKey(g);
    const hys = g(key);
    extra.push(['HP target', tgt != null ? `${+tgt.toFixed(1)}°` : '—']);
    extra.push([key === HP_HYST ? 'Heating hysteresis' : 'Hot water hysteresis', hys != null ? `${+hys.toFixed(1)}°` : '—']);
  }
  const pump = p.v[`i${PUMP_I_FLAG}`];
  if (pump != null) extra.push(['PUMP_i water pump', pump === 1 ? 'On' : 'Off']);

  $('readout').innerHTML = `<div class="readout-head"><b>${i == null && viewEnd == null ? `Now, ${fmtTime(p.t)}` : fmtDateTime(p.t)}</b><span>${esc(stateText)}</span></div>
    <ul>${rows.join('')}</ul>
    ${extra.length ? `<ul class="extra">${extra.map(([l, v, k]) => `<li><i class="${k || ''}"></i><span>${esc(l)}</span><b>${esc(v)}</b></li>`).join('')}</ul>` : ''}`;
}

function renderSampleSize(samples) {
  const n = (k) => k.toLocaleString();
  $('sampleSize').textContent = `${n(samples.length)} samples in this view, ${n(hist.length)} recorded in the last 24\u00a0h.`;
}

function renderLimitSummary(samples, limitSeries, limitDef, events) {
  const out = $('limitSummary');
  if (!limitDef) { out.textContent = ''; return; }

  const last = samples[samples.length - 1];
  const g = sampleGetter(last);
  const lo = limitDef.lower(g);
  const hi = limitDef.upper(g);
  const now = reading(last.v[limitKey]);
  let where = '';
  if (now != null && lo != null && hi != null) {
    where = now < lo ? `below its ${limitDef.lowerPoint} of ${lo}°`
      : now >= hi ? `at or above its ${limitDef.upperPoint} of ${hi}°`
        : `inside its ${lo} to ${hi}° band`;
  }
  const times = (k) => (k === 1 ? 'once' : k === 2 ? 'twice' : `${k} times`);
  const describe = (kind, text) => {
    const list = events.filter((e) => e.kind === kind);
    return list.length ? `${text} ${times(list.length)} (last at ${fmtTime(list[list.length - 1].t)})` : null;
  };
  const parts = [describe('below', limitDef.belowText), describe('reached', limitDef.reachedText)].filter(Boolean);
  const live = viewEnd == null;
  const range = live ? `In the ${windowText()}` : `From ${windowText()}`;

  out.textContent = `${live ? '' : `At ${fmtTime(last.t)}, `}${live ? limitSeries.label : lowerFirst(limitSeries.label)}${now != null ? ` ${live ? 'is' : 'was'} ${fmtTemp(now)}${where ? `, ${where}` : ''}` : ''}. `
    + (parts.length ? `${range} it ${parts.join(' and ')}.` : `No limit crossings ${lowerFirst(range)}.`);
}

function renderHistoryTable(samples, series) {
  if (!$('tableView').open) return;
  // Newest first, thinned to at most 120 rows
  const stepN = Math.max(1, Math.ceil(samples.length / 120));
  const rows = [];
  for (let i = samples.length - 1; i >= 0; i -= stepN) {
    const p = samples[i];
    const f = freqValue(p);
    const pump = p.v[`i${PUMP_I_FLAG}`];
    rows.push(`<tr><td>${fmtDateTime(p.t)}</td>${series.map((s) => {
      const val = seriesValue(s, p.v[s.key]);
      return `<td class="num">${val == null ? '—' : val.toFixed(1)}</td>`;
    }).join('')}<td class="num">${f == null ? '—' : f}</td><td class="num">${pump == null ? '—' : pump === 1 ? 'On' : 'Off'}</td></tr>`);
  }
  const head = `<tr><th>Time</th>${series.map((s) => `<th class="num">${esc(s.label)} (°C)</th>`).join('')}<th class="num">Compressor (Hz)</th><th class="num">PUMP_i</th></tr>`;
  $('historyTable').innerHTML = `<thead>${head}</thead><tbody>${rows.join('')}</tbody>`;
}

// ---------- heating curve (Circuit 2) ----------
// Hourly summaries from the server (data/hourly.jsonl), grouped and fitted by lib/model.js.
// Only measurements are drawn; a what-if line appears only once deriveCurveModel accepts a model.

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

function renderCurve() {
  if (!$('curveBlock') || !isShown('p-trend')) return;
  const set = Object.fromEntries(M.CURVE_SETTINGS.map((k) => [k, setting(k)]));
  const sig = JSON.stringify([hourlyData.length, hourlyData.length && hourlyData[hourlyData.length - 1].t, set, whatIf, $('curveBlock').clientWidth,
    setting('Circuit2MinSetTempFloor'), setting('Circuit2MaxSetTempFloor'), M.CURVE_SETTINGS.map((k) => isWritable(k))]);
  if (sig === curveCache) return;
  curveCache = sig;

  const groups = M.curveGroups(hourlyData);
  const usable = (h) => h.cover >= M.MIN_COVER && h.out != null;
  const pts = groups.flatMap((g) => g.hours.filter(usable));
  // Newest group gets Circuit 2's colour; older ones the next colours back in time.
  groups.forEach((g, k) => { g.color = cssVar(GROUP_COLORS[(groups.length - 1 - k) % GROUP_COLORS.length]); });

  const W = $('curveBlock').querySelector('.chart-card').clientWidth - 20;
  if (pts.length < 2 || W <= 0) {
    $('curveSvg').replaceChildren(); $('roomSvg').replaceChildren();
    $('curveSub').textContent = `Not enough hourly data yet (${pts.length} hour${pts.length === 1 ? '' : 's'}). A point is added every hour.`;
    $('roomSub').textContent = '';
    setHTML($('curveGroups'), ''); setHTML($('curveWhatIf'), '');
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
  for (const g of groups) {
    for (const h of g.hours.filter(usable)) {
      if (h.flow != null) fr.svg.append(svgEl('circle', { cx: fr.x(h.out), cy: fr.y(h.flow), r: 3, fill: 'none', stroke: g.color, 'stroke-opacity': 0.6 }));
      if (h.target != null) fr.svg.append(svgEl('circle', { cx: fr.x(h.out), cy: fr.y(h.target), r: 3.2, fill: g.color }));
    }
    drawFit(fr, g.fit.target, g.color, false);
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

  // Room 2 against outdoor, with the latest group's comfort and eco setpoints.
  const roomPts = pts.filter((h) => h.room != null);
  const last = groups[groups.length - 1];
  if (roomPts.length >= 2) {
    const refs = last.set ? [last.set.Circuit2ComfortTemp, last.set.Circuit2EcoTemp] : [];
    const rr = scatterFrame('roomSvg', W, 160, roomPts.map((h) => h.out), [...roomPts.map((h) => h.room), ...refs]);
    refs.forEach((v, i) => {
      rr.svg.append(svgEl('line', { class: 'lim', x1: rr.x(rr.x0), x2: rr.x(rr.x1), y1: rr.y(v), y2: rr.y(v) }));
      const t = svgEl('text', { class: 'limtxt', x: rr.x(rr.x0) + 4, y: rr.y(v) - 4 });
      t.textContent = `${i ? 'Eco' : 'Comfort'} ${v}°`;
      rr.svg.append(t);
    });
    for (const g of groups) {
      for (const h of g.hours.filter((x) => usable(x) && x.room != null)) rr.svg.append(svgEl('circle', { cx: rr.x(h.out), cy: rr.y(h.room), r: 3.2, fill: g.color }));
      drawFit(rr, g.fit.room, g.color, false);
    }
    $('roomSub').textContent = 'Room 2 (°C) against outdoor (°C), with the comfort and eco room setpoints.';
  } else {
    $('roomSvg').replaceChildren();
    $('roomSub').textContent = 'No Room 2 readings yet.';
  }

  // Per-group summary: settings, time span, fitted target line and how the room moved.
  const day = (t) => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  setHTML($('curveGroups'), [...groups].reverse().map((g) => {
    const f = g.fit.target;
    const r = g.fit.room;
    const span = f ? `outdoor ${f.xMin.toFixed(1)} to ${f.xMax.toFixed(1)}${C}` : '';
    const lines = [];
    if (f) lines.push(`Calculated flow ≈ ${f.a.toFixed(1)} ${f.b >= 0 ? '+' : '−'} ${Math.abs(f.b).toFixed(2)} × outdoor (${f.n} h, ${span}, typically within ${f.rms.toFixed(1)}${C})`);
    if (r && f) lines.push(`Room 2 moved ${fmtSigned(-r.b, 2)}${C} per 1${C} drop outdoors`);
    const note = g.setFrom === 'current' ? '<small>Settings for these hours weren\'t recorded; shown with the settings read now.</small>' : '';
    return `<li style="--c:${g.color}"><i></i><div><b>${esc(groupLabel(g))}</b><span>${day(g.from)} to ${day(g.to)}</span>
      ${lines.map((l) => `<p>${esc(l)}</p>`).join('')}${note}</div></li>`;
  }).join(''));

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

function renderCurveSettings() {
  setHTML($('curveSettings'), [
    setRow('Circuit2CurveFloor', 'Heating curve'),
    setRow('Circuit2Curveshift', 'Heating curve shift'),
    setRow('Circuit2ComfortTemp', 'Comfort room temperature'),
    setRow('Circuit2EcoTemp', 'Eco room temperature'),
    setRow('Circuit2MinSetTempFloor', 'Min flow temperature'),
    setRow('Circuit2MaxSetTempFloor', 'Max flow temperature'),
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

// ---------- compressor cycles ----------
// Runs, their causes and defrosts come from the server's analysis (lib/model.js analyze).

function defrostDetail(d) {
  const parts = [];
  if (d.minOutlet != null && d.maxInlet != null) parts.push(`water out down to ${d.minOutlet}${C}, in up to ${d.maxInlet}${C}`);
  parts.push(`up to ${d.maxDelta}${C} colder out than in`);
  return parts.join(', ');
}

const TARGET_INFO = { dhw: ['Hot water', '--s-dhw'], buf: ['Buffer', '--s-buffer'] };

function renderCycles() {
  if (!state) return;
  const { cycles, defrosts } = analysis();
  const run = currentRun();
  const now = Date.now();

  let nowText = '';
  if (run.running && run.defrost) {
    nowText = `Defrosting since ${fmtTime(run.defrost.start)} (${fmtDuration(now - run.defrost.start)}).`;
  } else if (run.running) {
    nowText = `Compressor running at ${run.f} Hz${run.open && !run.open.beforeHistory ? ` for ${fmtDuration(now - run.open.start)}` : ''}.`;
  } else if (run.f === 0) {
    // An open cycle here means the real stop fell in a recording gap, so the last stop is stale.
    nowText = run.lastStopped && !run.open ? `Compressor off since ${fmtTime(run.lastStopped.stop)} (${fmtDuration(now - run.lastStopped.stop)}).` : 'Compressor off.';
  }
  $('stopsNow').textContent = nowText;

  // 24 h ribbon
  const t0 = now - DAY_MS;
  const pct = (t) => `${(((Math.max(t, t0) - t0) / DAY_MS) * 100).toFixed(2)}%`;
  const width = (a, b) => `${(((Math.min(b, now) - Math.max(a, t0)) / DAY_MS) * 100).toFixed(2)}%`;
  let ribbon = '';
  let runMs = 0;
  for (const c of cycles) {
    const end = c.stop != null ? c.stop : run.running ? now : c.lastT;
    if (end < t0) continue;
    runMs += end - Math.max(c.start, t0);
    // One stretch per valve position, so a run that switched tanks shows both.
    const segs = c.valve && c.valve.length ? c.valve : [{ from: c.start, to: end, tank: null }];
    segs.forEach((sg, k) => {
      const to = k === segs.length - 1 ? end : sg.to;
      if (to >= t0) ribbon += `<span class="r-${sg.tank || 'run'}" style="left:${pct(sg.from)};width:${width(sg.from, to)}"></span>`;
    });
  }
  for (const d of defrosts) if (d.end >= t0) ribbon += `<span class="r-frost" style="left:${pct(d.start)};width:${width(d.start, d.end)}"></span>`;
  setHTML($('ribbon'), ribbon);
  $('ribbon').setAttribute('aria-label', `Compressor runs over the last 24 hours: ${cycles.length} run${cycles.length === 1 ? '' : 's'}, ${defrosts.length} defrost${defrosts.length === 1 ? '' : 's'}.`);
  setHTML($('ribbonAxis'), [0, 6, 12, 18].map((h) => `<span>${fmtTime(t0 + h * 3600000)}</span>`).join('') + '<span>now</span>');

  const done = cycles.filter((c) => c.stop != null && !c.beforeHistory);
  const avg = done.length ? done.reduce((a, c) => a + (c.stop - c.start), 0) / done.length : null;
  setHTML($('totals'), `
    <div><span>Runs</span><b>${cycles.length}</b></div>
    <div><span>Time running</span><b>${cycles.length ? fmtDuration(runMs) : '—'}</b></div>
    <div><span>Average run</span><b>${avg != null ? fmtDuration(avg) : '—'}</b></div>`);

  // List, newest first. Every defrost the chart shows is in here: inside its run, or on its own
  // row when no recorded run overlaps it.
  const frostRow = (d) => `<dt>Defrost</dt><dd>${fmtTime(d.start)} to ${d.ongoing && run.running ? 'now' : fmtTime(d.end)}, ${fmtDuration(d.end - d.start)} <span>(${esc(defrostDetail(d))})</span></dd>`;
  const rows = [
    ...cycles.map((c) => ({ t: c.start, c })),
    ...(analysis().unattached || []).map((n) => ({ t: defrosts[n].start, d: defrosts[n] })),
  ].sort((a, b) => b.t - a.t);
  const shownList = showAllCycles ? rows : rows.slice(0, 5);
  const causeList = (arr, none) => (arr && arr.length
    ? arr.map((x) => { const [what, numbers] = causeText(x); return `<dd>${esc(what)}${numbers ? ` <span>(${esc(numbers)})</span>` : ''}</dd>`; }).join('')
    : `<dd class="unknown">${esc(none)}</dd>`);
  const items = shownList.map(({ c, d }) => {
    if (d) {
      return `<li class="cyc"><div class="cyc-head"><b>${fmtTime(d.start)} to ${fmtTime(d.end)}</b><span class="dur">${fmtDuration(d.end - d.start)}</span></div>
        <dl class="why">${frostRow(d)}<dt>Run</dt><dd class="unknown">No recorded run overlaps it <span>(data gap)</span></dd></dl></li>`;
    }
    const running = c.stop == null && run.running;
    const end = c.stop != null ? c.stop : running ? now : null;
    const segs = c.valve || [];
    const tanks = [...new Set(segs.map((sg) => sg.tank))];
    const [tagName, tagVar] = tanks.length === 1 ? TARGET_INFO[tanks[0]] || [null, null] : [null, null];
    const tagText = tanks.length > 1 ? 'Valve switched' : tagName ? `Valve on ${lowerFirst(tagName)}` : 'Valve not recorded';
    // With more than one position, list each: where the heat went and for how long.
    const valveRows = tanks.length > 1 ? segs.map((sg, k) => {
      const last = k === segs.length - 1;
      const to = last && end != null ? end : sg.to;
      const name = sg.tank ? TARGET_INFO[sg.tank][0] : 'Not recorded';
      return `<dt>${k ? '' : 'Valve'}</dt><dd>${esc(name)}, ${fmtTime(sg.from)} to ${last && running ? 'now' : fmtTime(to)}, ${fmtDuration(to - sg.from)}</dd>`;
    }).join('') : '';
    const head = `${c.beforeHistory ? `Before ${fmtTime(c.start)}` : fmtTime(c.start)} to ${c.stop != null ? fmtTime(c.stop) : running ? 'now' : 'unknown'}`;
    const dur = end != null ? `${running ? 'running' : 'ran'} ${c.beforeHistory ? 'over ' : ''}${fmtDuration(end - c.start)}` : '';
    const frosts = c.defrosts.map((n) => frostRow(defrosts[n])).join('');
    let stopBlock;
    if (c.stop != null) stopBlock = causeList(c.stops, 'No monitored limit reached');
    else if (running) stopBlock = '<dd class="unknown">Still running</dd>';
    else stopBlock = '<dd class="unknown">Stop not recorded <span>(data gap)</span></dd>';
    return `<li class="cyc${running ? ' running' : ''}"${tagVar ? ` style="--c:var(${tagVar})"` : ''}>
      <div class="cyc-head"><b>${head}</b>${dur ? `<span class="dur">${dur}</span>` : ''}<span class="tag">${tagText}</span></div>
      <dl class="why">
        <dt>Started</dt>${c.beforeHistory ? '<dd class="unknown">Before the recorded history</dd>' : causeList(c.starts, 'No monitored limit crossed')}
        ${valveRows}
        ${frosts}
        <dt>Stopped</dt>${stopBlock}
      </dl></li>`;
  });
  // Running durations tick every minute; compare structure only.
  setHTML($('cycleList'), items.length ? items.join('') : '<li class="cyc-empty">No compressor cycles recorded in the last 24 hours yet.</li>');
  const more = $('cycMore');
  more.hidden = rows.length <= 5;
  more.textContent = showAllCycles ? 'Show the latest 5' : `Show all ${rows.length}`;
}

// ---------- bottom sheet: details and editing ----------

const sheet = $('sheet');
let sheetCtx = null; // { node } | { edit, from, view, value, error, busy, result }

function sparkline(key, lim) {
  const s = seriesByKey(key);
  const pts = hist.map((p) => [p.t, seriesValue(s, p.v[key])]).filter(([, v]) => v != null);
  if (pts.length < 2) return '<p class="sheet-note">Not enough history yet to draw a trend.</p>';
  const W = 520;
  const Hh = 72;
  let lo = Math.min(...pts.map((p) => p[1]));
  let hi = Math.max(...pts.map((p) => p[1]));
  if (lim) { lo = Math.min(lo, lim[0]); hi = Math.max(hi, lim[1]); }
  const pad = (hi - lo) * 0.12 || 1;
  lo -= pad; hi += pad;
  const t0 = pts[0][0];
  const t1 = pts[pts.length - 1][0];
  const x = (t) => ((t - t0) / Math.max(1, t1 - t0)) * W;
  const y = (v) => Hh - ((v - lo) / (hi - lo)) * Hh;
  const d = linePath(pts, x, y);
  const col = tColor(pts[pts.length - 1][1]);
  const band = lim ? `<rect x="0" y="${y(lim[1]).toFixed(1)}" width="${W}" height="${(y(lim[0]) - y(lim[1])).toFixed(1)}" fill="${col}" fill-opacity="0.12"/>
    <line class="lim" x1="0" x2="${W}" y1="${y(lim[1]).toFixed(1)}" y2="${y(lim[1]).toFixed(1)}" vector-effect="non-scaling-stroke"/>
    <line class="lim" x1="0" x2="${W}" y1="${y(lim[0]).toFixed(1)}" y2="${y(lim[0]).toFixed(1)}" vector-effect="non-scaling-stroke"/>` : '';
  const last = pts[pts.length - 1];
  const hours = Math.max(1, Math.round((t1 - t0) / 3600000));
  return `<div class="spark"><svg viewBox="0 0 ${W} ${Hh}" preserveAspectRatio="none" aria-hidden="true">${band}
    <path d="${d}" fill="none" stroke="${col}" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>
    <circle cx="${x(last[0]).toFixed(1)}" cy="${y(last[1]).toFixed(1)}" r="4" fill="${col}"/></svg>
    <div class="ribbon-axis"><span>${hours} h ago</span><span>now</span></div></div>`;
}

// One setting as a row: a button when it can be changed, plain text otherwise, nothing when absent.
function setRow(name, label, hint) {
  if (!name || setting(name) == null) return '';
  const lbl = `<span class="lbl">${esc(label)}${hint ? `<small>${esc(hint)}</small>` : ''}</span>`;
  const val = `<span class="v">${esc(fmtParam(name, setting(name)))}</span>`;
  return isWritable(name)
    ? `<li><button type="button" class="set-row" data-edit="${esc(name)}">${lbl}${val}<span class="go">Change</span></button></li>`
    : `<li><div class="set-row">${lbl}${val}</div></li>`;
}
const readRow = (label, val, hint) => `<li><div class="set-row"><span class="lbl">${esc(label)}${hint ? `<small>${esc(hint)}</small>` : ''}</span><span class="v">${esc(val)}</span></div></li>`;
const sheetHero = (t, text) => `<div class="sheet-hero"><span class="n-temp">${t == null ? '—' : `${t.toFixed(1)}<sup>°C</sup>`}</span><p>${esc(text)}</p></div>`;
const firstSetting = (...names) => names.find((nm) => setting(nm) != null);

// HP target (a reading or a setting, whichever the controller uses) and heating hysteresis.
function hpTargetRows() {
  const now = HP_TARGET_LIVE ? reading(liveValue(HP_TARGET_LIVE)) : null;
  const target = HP_TARGET_LIVE ? readRow('HP target', fmtTemp(now), 'Preset temperature on the panel') : '';
  return target + setRow(HP_HYST, 'Heating hysteresis', 'Restarts this far below the HP target');
}

function nodeSheet(id) {
  const v = (state && state.values) || {};
  if (id === 'outdoor') {
    const t = reading(v.TempWthr);
    const outs = hist.map((p) => reading(p.v.TempWthr)).filter((x) => x != null);
    const range = outs.length > 1 ? `Recorded range ${Math.min(...outs).toFixed(1)} to ${Math.max(...outs).toFixed(1)}${C}.` : '';
    return ['Outdoor air', sheetHero(t, `Weather sensor. ${range}`) + sparkline('TempWthr')
      + `<ul class="set-list">${setRow('SummerOn', 'Summer mode on above', 'Heating stops while it stays warmer than this')}${setRow('SummerOff', 'Summer mode off below')}${setRow('MODT4hmax', 'Heating allowed up to')}${setRow('MODT4hmin', 'Heating allowed down to')}</ul>`];
  }
  if (id === 'hp') {
    const f = typeof v[FREQ_KEY] === 'number' ? v[FREQ_KEY] : null;
    const inT = reading(v.MODwaterinlettemp);
    const outT = reading(v.MODwateroutlettemp);
    const rise = inT != null && outT != null ? ` The water warms by ${(outT - inT).toFixed(1)}${C} on the way through.` : '';
    const text = f > 0 ? `Running at ${f} Hz. Water in ${fmtTemp(inT)}, out ${fmtTemp(outT)}.${rise}` : f === 0 ? `Idle. Water in ${fmtTemp(inT)}, out ${fmtTemp(outT)}.` : '';
    return ['Heat pump', sheetHero(outT, text) + sparkline('MODwateroutlettemp')
      + `<ul class="set-list">${hpTargetRows()}${hpDetailRows().map(([l, val, n]) => readRow(l, val, n)).join('')}</ul>
      <p class="sheet-note"># is the controller's number for an unnamed live value.</p>`];
  }
  if (id === 'dhw') {
    const set = setting('HDWTSetPoint');
    const hyst = setting('HDWTSetPointDownHist');
    const lim = set != null && hyst != null ? [set - hyst, set] : null;
    const text = lim ? `Reheats when it drops below ${lim[0]}${C} and stops at ${lim[1]}${C}. The shaded band is that range.` : 'Hot water tank sensor.';
    return ['Hot water tank', sheetHero(reading(v.TempCWU), text) + sparkline('TempCWU', lim)
      + `<ul class="set-list">${setRow('HDWTSetPoint', 'Target')}${setRow('HDWTSetPointDownHist', 'Reheat hysteresis', 'How far it may cool before reheating')}
        ${setRow('CirculationTempStart', 'Circulation start temperature')}${setRow('CirculationTimework', 'Circulation run time')}${setRow('CirculationTimestop', 'Circulation pause time')}</ul>`];
  }
  if (id === 'buf') {
    const set = setting('BuforsetPoint');
    const hyst = setting('BuforSetTempDownHist');
    const lim = set != null && hyst != null ? [set - hyst, set] : null;
    const top = reading(v.TempBuforUp);
    const text = `Bottom sensor.${top != null ? ` The top reads ${fmtTemp(top)}.` : ''}${lim ? ` Reheats below ${lim[0]}${C}.` : ''}`;
    return ['Buffer tank', sheetHero(reading(v.TempBuforDown), text) + sparkline('TempBuforDown', lim)
      + `<ul class="set-list">${setRow('BuforsetPoint', 'Target')}${setRow('BuforSetTempDownHist', 'Reheat hysteresis')}${setRow('HeatSourceTempIncBuffer', 'Heat source boost for buffer')}${setRow('HeatSourceTempInc', 'Heat source boost for circuits')}</ul>`];
  }
  const n = Number(id.slice(1));
  const p = (sfx) => `Circuit${n}${sfx}`;
  const tempKey = n === 1 ? 'Circuit1CurrentTemp' : `TempCircuit${n}`;
  const roomKey = n === 1 ? 'Circuit1thermostat' : `Circuit${n}thermostatTemp`;
  const room = circuitReading(v[roomKey]);
  const type = CIRCUIT_TYPE[setting(p('TypeSettings'))];
  const mode = setting(p('WorkState'));
  const ms = state && state.settings && state.settings[p('WorkState')];
  let modeUI = '';
  if (mode != null && isWritable(p('WorkState'))) {
    const opts = [];
    for (let k = ms.min; k <= ms.max; k++) if (WORK_STATE[k]) opts.push(k);
    opts.sort((a, b) => (a === 0) - (b === 0) || a - b); // Off last
    modeUI = `<div class="seg mode-seg" role="group" aria-label="Circuit ${n} mode">${opts.map((k) => `<button type="button" data-mode="${n}:${k}" aria-pressed="${mode === k}">${WORK_STATE[k]}</button>`).join('')}</div>`;
  }
  const text = `${type ? `${type}. ` : ''}Flow temperature.${room != null ? ` Room ${fmtTemp(room)}.` : ''}`;
  return [`Circuit ${n}`, sheetHero(circuitReading(v[tempKey]), text) + modeUI + sparkline(tempKey)
    + `<ul class="set-list">${modeUI ? '' : setRow(p('WorkState'), 'Mode')}${setRow(p('ComfortTemp'), 'Comfort room temperature')}${setRow(p('EcoTemp'), 'Eco room temperature')}
      ${setRow(p('BaseTemp'), 'Base flow temperature')}${setRow(firstSetting(p('MinSetTempFloor'), p('MinSetTemp'), p('MinSetTempRad')), 'Min flow temperature')}
      ${setRow(firstSetting(p('MaxSetTempFloor'), p('MaxSetTemp'), p('MaxSetTempRad')), 'Max flow temperature')}
      ${setRow(p('CurveFloor'), 'Heating curve')}${setRow(p('Curveshift'), 'Curve shift')}</ul>`];
}

function openNode(id) {
  sheetCtx = { node: id };
  paintSheet();
  if (!sheet.open) sheet.showModal();
}

function decimalsOf(step) {
  return step < 1 ? (String(step).split('.')[1] || '').length : 0;
}

function openEdit(name, from, value) {
  const s = state && state.settings && state.settings[name];
  if (!s || !isWritable(name)) return;
  sheetCtx = { edit: name, from, view: value != null ? 'confirm' : 'input', value: value != null ? value : s.value, error: '' };
  paintSheet();
  if (!sheet.open) sheet.showModal();
  const focus = sheet.querySelector('#editValue, input[name="opt"]:checked, [data-act="apply"]');
  if (focus) focus.focus();
}

function refreshSheet() {
  if (sheet.open && sheetCtx && sheetCtx.node) paintSheet();
}

const ICON_OK = '<svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg>';
const ICON_BAD = '<svg viewBox="0 0 24 24"><path d="M12 7v6M12 17v.5"/></svg>';

function paintSheet() {
  const ctx = sheetCtx;
  if (ctx.node) {
    const [title, body] = nodeSheet(ctx.node);
    $('sheetTitle').textContent = title;
    setHTML($('sheetBody'), body);
    return;
  }
  const name = ctx.edit;
  const s = state.settings[name];
  const unit = paramUnit(name);
  const isMode = /WorkState$/.test(name);
  $('sheetTitle').textContent = paramLabel(name);
  const backLabel = ctx.from ? 'Back' : 'Cancel';
  let html;
  if (ctx.view === 'input') {
    let inner;
    if (isMode) {
      const opts = [];
      for (let k = s.min; k <= s.max; k++) opts.push(k);
      inner = `<div class="opt-list" role="radiogroup" aria-label="${esc(paramLabel(name))}">${opts.map((k) => `<label class="opt"><input type="radio" name="opt" value="${k}" ${Number(ctx.value) === k ? 'checked' : ''}><span>${esc(WORK_STATE[k] || String(k))}<small>${esc(WORK_STATE_HINT[k] || `Value ${k}`)}</small></span></label>`).join('')}</div>
        <p class="range-hint">Mode names follow the ecoMAX panel convention.</p>`;
    } else {
      inner = `<div class="stepper">
          <button type="button" class="step-btn" data-step="-1" aria-label="Decrease">−</button>
          <span class="step-input"><input type="number" id="editValue" inputmode="decimal" min="${s.min}" max="${s.max}" step="${s.step}" value="${Number(ctx.value).toFixed(decimalsOf(s.step))}" aria-describedby="editHint editError" aria-label="${esc(paramLabel(name))}">${unit ? `<span>${esc(unit)}</span>` : ''}</span>
          <button type="button" class="step-btn" data-step="1" aria-label="Increase">+</button>
        </div>
        <p class="range-hint" id="editHint">Now ${esc(fmtParam(name, s.value))}. Allowed ${s.min} to ${s.max}${unit ? ` ${esc(unit)}` : ''}, in steps of ${s.step}.</p>`;
    }
    html = `<form id="editForm" novalidate><p class="edit-sub">${esc(name)}</p>${inner}
      <p class="error" id="editError" role="alert">${esc(ctx.error || '')}</p>
      <div class="sheet-actions"><button type="button" class="btn" data-act="back">${backLabel}</button><button type="submit" class="btn primary">Review change</button></div></form>`;
  } else if (ctx.view === 'confirm') {
    html = `<p class="confirm">Change ${esc(lowerFirst(paramLabel(name)))} from <b>${esc(fmtParam(name, s.value))}</b> to <b>${esc(fmtParam(name, ctx.value))}</b>?</p>
      <p class="muted small">This is sent to the heat pump controller and takes effect straight away. It's also written to the change log.</p>
      <div class="sheet-actions"><button type="button" class="btn" data-act="${isMode && ctx.from && ctx.fromMode ? 'back' : 'edit'}" ${ctx.busy ? 'disabled' : ''}>Back</button>
        <button type="button" class="btn primary" data-act="apply" ${ctx.busy ? 'disabled' : ''}>${ctx.busy ? 'Saving…' : 'Apply change'}</button></div>`;
  } else {
    const r = ctx.result;
    html = `<div class="result ${r.ok ? 'ok' : 'bad'}" role="status"><i aria-hidden="true">${r.ok ? ICON_OK : ICON_BAD}</i><span>${esc(r.text)}</span></div>
      <div class="sheet-actions">${ctx.from ? `<button type="button" class="btn" data-act="back">Back to ${esc(lowerFirst(nodeSheet(ctx.from)[0]))}</button>` : ''}<button type="button" class="btn primary" data-act="close">Done</button></div>`;
  }
  $('sheetBody').innerHTML = html;
  $('sheetBody').dataset.html = '';
}

function readEditorValue() {
  const { edit: name } = sheetCtx;
  const s = state.settings[name];
  const isMode = /WorkState$/.test(name);
  const raw = isMode ? (sheet.querySelector('input[name="opt"]:checked') || {}).value : $('editValue').value;
  const v = Number(String(raw == null ? '' : raw).replace(',', '.'));
  if (raw == null || raw === '' || !Number.isFinite(v)) return { error: isMode ? 'Choose a mode.' : 'Enter a number.' };
  if (v < s.min || v > s.max) return { error: `Must be between ${s.min} and ${s.max}.` };
  const n = v / s.step;
  if (Math.abs(n - Math.round(n)) > 1e-6) return { error: `Use steps of ${s.step}.` };
  if (Math.abs(v - s.value) < 1e-9) return { error: 'That is already the current value.' };
  return { value: +v.toFixed(decimalsOf(s.step)) };
}

async function applyEdit() {
  const ctx = sheetCtx;
  const name = ctx.edit;
  ctx.busy = true;
  paintSheet();
  try {
    const data = await api('/api/param', { name, value: ctx.value });
    ctx.result = data.confirmed
      ? { ok: true, text: `Saved. The controller now reports ${fmtParam(name, data.value)}.` }
      : { ok: false, text: `The controller accepted the request but still reports ${fmtParam(name, data.value)}. It may be locked by the current mode, or this setting may need changing on the panel.` };
  } catch (e) {
    ctx.result = { ok: false, text: `Not saved: ${e.message}` };
  }
  ctx.busy = false;
  if (sheetCtx !== ctx) return; // the sheet moved on while saving
  ctx.view = 'result';
  paintSheet();
  const done = sheet.querySelector('[data-act="close"]');
  if (done) done.focus();
}

sheet.addEventListener('click', (ev) => {
  // Handlers below re-render the sheet, detaching ev.target; keep the click from reaching the page handler.
  ev.stopPropagation();
  if (ev.target === sheet) { sheet.close(); return; }
  const ctx = sheetCtx;
  if (!ctx) return;
  const ed = ev.target.closest('[data-edit]');
  if (ed) { openEdit(ed.dataset.edit, ctx.node || ctx.from); return; }
  const md = ev.target.closest('[data-mode]');
  if (md) {
    const [n, k] = md.dataset.mode.split(':').map(Number);
    if (setting(`Circuit${n}WorkState`) !== k) {
      openEdit(`Circuit${n}WorkState`, ctx.node, k);
      if (sheetCtx.edit) { sheetCtx.fromMode = true; paintSheet(); }
    }
    return;
  }
  const st = ev.target.closest('[data-step]');
  if (st) {
    const s = state.settings[ctx.edit];
    const input = $('editValue');
    const cur = Number(String(input.value).replace(',', '.'));
    const next = Math.min(s.max, Math.max(s.min, (Number.isFinite(cur) ? cur : s.value) + Number(st.dataset.step) * s.step));
    input.value = next.toFixed(decimalsOf(s.step));
    ctx.value = Number(input.value);
    $('editError').textContent = '';
    return;
  }
  const act = ev.target.closest('[data-act]');
  if (!act) return;
  const a = act.dataset.act;
  if (a === 'back') { if (ctx.from) openNode(ctx.from); else sheet.close(); } else if (a === 'edit') { ctx.view = 'input'; ctx.error = ''; paintSheet(); } else if (a === 'apply') applyEdit();
  else if (a === 'close') sheet.close();
});
sheet.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const r = readEditorValue();
  if (r.error) { sheetCtx.error = r.error; $('editError').textContent = r.error; return; }
  sheetCtx.value = r.value;
  sheetCtx.view = 'confirm';
  paintSheet();
  sheet.querySelector('[data-act="apply"]').focus();
});
sheet.addEventListener('input', (ev) => {
  if (ev.target.id === 'editValue') { $('editError').textContent = ''; sheetCtx.error = ''; }
  if (ev.target.name === 'opt') sheetCtx.value = Number(ev.target.value);
});
sheet.addEventListener('close', () => {
  sheetCtx = null;
  if (reloadPending) window.location.reload();
});
$('sheetClose').addEventListener('click', () => sheet.close());

// ---------- parameter snapshots ----------

let snapOpen = null; // snapshot being compared

async function api(url, body) {
  const res = await fetch(url, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 404 && !data.error) throw new Error('the dashboard server is out of date; restart it');
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function snapMsg(text, kind = '') {
  const node = $('snapMsg');
  node.className = `status-msg ${kind}`.trim();
  node.textContent = text;
}

async function loadSnapshots() {
  try {
    const list = await api('/api/snapshots');
    $('snapCount').textContent = list.length ? `${list.length}` : '';
    setHTML($('snapList'), list.length
      ? list.map((s) => `<li><div class="main"><b>${esc(s.note || 'No note')}</b><span>${fmtDateTime(s.t)}, ${s.count} settings</span></div>
        <div class="act"><button type="button" class="btn slim" data-snap="${esc(s.id)}">Compare</button><a class="btn slim" href="/api/snapshots/${encodeURIComponent(s.id)}" download="econet-${esc(s.id)}.json">Download</a></div></li>`).join('')
      : '<li class="empty">No snapshots saved yet.</li>');
  } catch (e) {
    snapMsg(`Could not list snapshots: ${e.message}`, 'bad');
  }
}

async function saveSnapshot(ev) {
  ev.preventDefault();
  $('snapSave').disabled = true;
  try {
    const s = await api('/api/snapshots', { note: $('snapNote').value.trim() });
    snapMsg(`Saved ${s.count} settings at ${fmtDateTime(s.t)}.`, 'ok');
    $('snapNote').value = '';
    loadSnapshots();
  } catch (e) {
    snapMsg(`Not saved: ${e.message}`, 'bad');
  } finally {
    $('snapSave').disabled = false;
  }
}

async function compareSnapshot(id) {
  try {
    snapOpen = await api(`/api/snapshots/${encodeURIComponent(id)}`);
  } catch (e) {
    snapMsg(`Could not open snapshot: ${e.message}`, 'bad');
    return;
  }
  snapOpen.confirming = false;
  snapOpen.result = null;
  $('snapCompare').hidden = false;
  $('snapCompare').dataset.open = '1';
  renderSnapDiff();
  $('snapCompare').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// Settings whose saved value differs from the controller now (or that exist on one side only).
function snapDiffs() {
  const saved = snapOpen.settings || {};
  const now = (state && state.settings) || {};
  return [...new Set([...Object.keys(saved), ...Object.keys(now)])]
    .filter((n) => !saved[n] || !now[n] || saved[n].value !== now[n].value)
    .sort((a, b) => a.localeCompare(b))
    .map((n) => ({ name: n, saved: saved[n], now: now[n], restorable: !!(saved[n] && now[n] && isWritable(n)) }));
}

function renderSnapDiff() {
  if (!snapOpen) return;
  const box = $('snapCompare');
  // Keep the user's ticks across re-renders.
  const prev = new Map([...box.querySelectorAll('[data-restore]')].map((b) => [b.dataset.restore, b.checked]));
  const diffs = snapDiffs();
  const label = snapOpen.note ? `${snapOpen.note}, ${fmtDateTime(snapOpen.t)}` : fmtDateTime(snapOpen.t);
  const picked = diffs.filter((d) => d.restorable && (prev.has(d.name) ? prev.get(d.name) : true)).length;
  const r = snapOpen.result;
  box.innerHTML = `<h3>${esc(label)}</h3>
    <p class="muted small">${diffs.length ? `${diffs.length} setting${diffs.length === 1 ? ' differs' : 's differ'} from the controller now.${diffs.some((d) => d.restorable) ? ' Tick the ones to restore.' : ''}` : 'Every setting matches the controller now.'}</p>
    ${diffs.map((d) => {
      const lbl = paramLabel(d.name);
      const note = d.restorable ? '' : d.saved && d.now ? 'read-only' : d.saved ? 'not on the controller now' : 'not in this snapshot';
      const checked = d.restorable && (prev.has(d.name) ? prev.get(d.name) : true);
      return `<label class="diff-row"><input type="checkbox" data-restore="${esc(d.name)}" ${checked ? 'checked' : ''} ${d.restorable ? '' : 'disabled'} aria-label="Restore ${esc(lbl)}">
        <span class="main"><b>${esc(lbl)}</b><span>${lbl !== d.name ? esc(d.name) : ''}${note ? `${lbl !== d.name ? ', ' : ''}${note}` : ''}</span></span>
        <span class="vals"><s>${esc(d.now ? fmtParam(d.name, d.now.value) : '—')}</s> to <b>${esc(d.saved ? fmtParam(d.name, d.saved.value) : '—')}</b></span></label>`;
    }).join('')}
    ${snapOpen.confirming
      ? `<p class="confirm">Send ${picked} saved value${picked === 1 ? '' : 's'} to the heat pump controller? They take effect straight away.</p>
        <div class="sheet-actions"><button type="button" class="btn" data-snap-act="cancel" ${snapOpen.busy ? 'disabled' : ''}>Back</button><button type="button" class="btn primary" data-snap-act="restore" ${snapOpen.busy ? 'disabled' : ''}>${snapOpen.busy ? 'Restoring…' : 'Restore'}</button></div>`
      : `<div class="sheet-actions">${diffs.some((d) => d.restorable) ? '<button type="button" class="btn primary" data-snap-act="review">Restore selected</button>' : ''}<button type="button" class="btn" data-snap-act="close">Close</button></div>`}
    ${r ? `<p class="status-msg ${r.ok ? 'ok' : 'bad'}" role="status">${esc(r.text)}</p>` : ''}`;
}

async function restoreSnapshot() {
  const names = [...$('snapCompare').querySelectorAll('[data-restore]:checked')].map((b) => b.dataset.restore);
  if (!names.length) { snapOpen.confirming = false; snapOpen.result = { ok: false, text: 'Tick at least one setting.' }; renderSnapDiff(); return; }
  snapOpen.busy = true;
  renderSnapDiff();
  try {
    const results = await api('/api/snapshots/restore', { id: snapOpen.id, names });
    const bad = results.filter((x) => x.error || !x.confirmed);
    snapOpen.result = {
      ok: !bad.length,
      text: [`${results.length - bad.length} of ${results.length} restored.`,
        ...bad.map((x) => `${paramLabel(x.name)}: ${x.error || `controller still reports ${fmtParam(x.name, x.value)}`}`)].join('\n'),
    };
  } catch (e) {
    snapOpen.result = { ok: false, text: `Restore failed: ${e.message}` };
  }
  snapOpen.busy = false;
  snapOpen.confirming = false;
  renderSnapDiff();
}

$('snapCompare').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-snap-act]');
  if (!b || !snapOpen) return;
  const a = b.dataset.snapAct;
  if (a === 'close') { $('snapCompare').hidden = true; delete $('snapCompare').dataset.open; snapOpen = null; return; }
  if (a === 'review') { snapOpen.confirming = true; snapOpen.result = null; renderSnapDiff(); }
  if (a === 'cancel') { snapOpen.confirming = false; renderSnapDiff(); }
  if (a === 'restore') restoreSnapshot();
});
$('snapCompare').addEventListener('change', () => { if (snapOpen && snapOpen.confirming) renderSnapDiff(); });

// ---------- preferences ----------

function readRange() {
  try {
    const v = Number(localStorage.getItem(RANGE_KEY));
    return [1, 6, 24].includes(v) ? v : 6;
  } catch {
    return 6;
  }
}

function readPref(key, fallback) {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

function readJsonPref(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return Array.isArray(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

function writePref(key, value) {
  try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
}

// ---------- tabs ----------

const TABS = ['now', 'trend', 'cycles', 'device'];

function setTab(t, { scroll = true } = {}) {
  if (!TABS.includes(t)) t = 'now';
  if (wide.matches && t === 'now') t = 'trend';
  document.body.dataset.tab = t;
  for (const b of document.querySelectorAll('.tab')) {
    const on = b.dataset.tab === t;
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
  }
  if (location.hash.slice(1) !== t) {
    try { window.history.replaceState(null, '', `#${t}`); } catch { /* file:// or sandboxed */ }
  }
  if (t === 'trend') { renderChart(); renderCurve(); }
  if (scroll && !wide.matches) window.scrollTo({ top: 0 });
}

document.querySelector('.tabbar').addEventListener('click', (ev) => {
  const b = ev.target.closest('.tab');
  if (b) setTab(b.dataset.tab);
});
document.querySelector('.tabbar').addEventListener('keydown', (ev) => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return;
  const tabs = [...document.querySelectorAll('.tab')].filter((b) => b.offsetParent);
  const i = tabs.indexOf(document.activeElement);
  if (i < 0) return;
  ev.preventDefault();
  let k = i;
  if (ev.key === 'ArrowRight') k = (i + 1) % tabs.length;
  else if (ev.key === 'ArrowLeft') k = (i + tabs.length - 1) % tabs.length;
  else if (ev.key === 'Home') k = 0;
  else k = tabs.length - 1;
  tabs[k].focus();
  setTab(tabs[k].dataset.tab, { scroll: false });
});
wide.addEventListener('change', () => setTab(document.body.dataset.tab, { scroll: false }));
window.addEventListener('hashchange', () => setTab(location.hash.slice(1), { scroll: false }));

// ---------- live connection ----------

function pulse() {
  const box = $('status');
  box.classList.remove('pulse');
  void box.offsetWidth;
  box.classList.add('pulse');
}

// Reload when the server reports newer page files (after a git pull or restart). Waits while
// the bottom sheet is open, so a setting being changed isn't lost.
let uiVersion = null;
let reloadPending = false;
function reloadWhenIdle() {
  if (sheet.open || (snapOpen && snapOpen.busy)) { reloadPending = true; return; }
  window.location.reload();
}

function connect() {
  const es = new EventSource('/events');

  es.addEventListener('version', (ev) => {
    const { v } = JSON.parse(ev.data);
    if (uiVersion && v !== uiVersion) reloadWhenIdle();
    else uiVersion = v;
  });

  es.addEventListener('state', (ev) => {
    state = JSON.parse(ev.data);
    if (state.lastPollAt) lastPollAt = state.lastPollAt;
    render();
    if (state.updatedAt) pulse();
  });

  es.addEventListener('status', (ev) => {
    const s = JSON.parse(ev.data);
    if (!state) return;
    const flipped = state.online !== s.online;
    state.online = s.online;
    state.error = s.error;
    if (s.lastPollAt) lastPollAt = s.lastPollAt;
    if (flipped) render(); else renderStatus();
  });

  es.addEventListener('analysis', (ev) => {
    serverAnalysis = JSON.parse(ev.data);
    if (!state) return;
    renderNow();
    renderCycles();
    renderChart();
  });

  es.addEventListener('hourly', (ev) => {
    const h = JSON.parse(ev.data);
    if (hourlyData.length && h.t <= hourlyData[hourlyData.length - 1].t) return;
    hourlyData.push(h);
    if (state) renderCurve();
  });

  es.addEventListener('sample', (ev) => {
    const sample = JSON.parse(ev.data);
    if (hist.length && sample.t <= hist[hist.length - 1].t) return;
    hist.push(sample);
    const cutoff = Date.now() - DAY_MS;
    while (hist.length && hist[0].t < cutoff) hist.shift();
    if (!state) return;
    renderNow();
    renderCycles();
    renderChart();
    refreshSheet();
  });

  es.onerror = () => {
    $('status').dataset.state = 'offline';
    $('statusText').textContent = 'No server';
    $('offlineBanner').hidden = false;
    $('offlineBanner').textContent = 'The dashboard server isn\'t answering. Retrying every few seconds.';
  };
  es.onopen = () => { if (state) renderStatus(); };
}

// ---------- wiring ----------

async function init() {
  document.addEventListener('click', (ev) => {
    if (!ev.target.isConnected || ev.target.closest('#sheet')) return;
    const node = ev.target.closest('[data-sheet]');
    if (node) { openNode(node.dataset.sheet); return; }
    const ed = ev.target.closest('[data-edit]');
    if (ed) { openEdit(ed.dataset.edit, null); return; }
    const r = ev.target.closest('[data-range]');
    if (r) {
      rangeHours = Number(r.dataset.range);
      writePref(RANGE_KEY, String(rangeHours));
      viewSpan = rangeHours * 3600000;
      viewEnd = null;
      hoverIndex = null;
      renderChart();
      return;
    }
    const chip = ev.target.closest('[data-series]');
    if (chip) {
      const k = chip.dataset.series;
      if (hidden.has(k)) hidden.delete(k); else hidden.add(k);
      writePref(HIDDEN_PREF, JSON.stringify([...hidden]));
      renderChart();
      return;
    }
    const snap = ev.target.closest('[data-snap]');
    if (snap) compareSnapshot(snap.dataset.snap);
  });

  $('limitSel').addEventListener('change', (ev) => {
    limitKey = ev.target.value;
    writePref(LIMITS_PREF, limitKey);
    if (limitKey !== 'off' && hidden.has(limitKey)) { hidden.delete(limitKey); writePref(HIDDEN_PREF, JSON.stringify([...hidden])); }
    renderChart();
  });
  $('alarmsMore').addEventListener('click', () => { showAllAlarms = !showAllAlarms; renderAlarms(); });
  $('cycMore').addEventListener('click', () => { showAllCycles = !showAllCycles; renderCycles(); });
  $('settingsFilter').addEventListener('input', () => state && renderSettings());
  $('settingsGroup').addEventListener('toggle', () => state && renderSettings());
  $('liveFilter').addEventListener('input', renderLiveTable);
  $('liveDetails').addEventListener('toggle', renderLiveTable);
  $('tableView').addEventListener('toggle', renderChart);
  $('snapForm').addEventListener('submit', saveSnapshot);

  const chartBox = $('charts');
  chartBox.addEventListener('keydown', (ev) => {
    if (!charts || !['ArrowLeft', 'ArrowRight', 'Escape'].includes(ev.key)) return;
    ev.preventDefault();
    if (ev.key === 'Escape') { showAt(null); return; }
    const n = charts.frame.samples.length;
    const cur = hoverIndex == null ? n - 1 : hoverIndex + (ev.key === 'ArrowLeft' ? -1 : 1);
    showAt(Math.max(0, Math.min(n - 1, cur)));
  });
  chartBox.addEventListener('blur', () => showAt(null));
  let lastW = 0;
  new ResizeObserver(() => {
    const w = chartBox.clientWidth;
    if (w && w !== lastW) { lastW = w; renderChart(); }
  }).observe(chartBox);

  setTab(location.hash.slice(1) || 'now', { scroll: false });
  loadSnapshots();
  try {
    hist = await (await fetch('/api/history')).json();
    serverAnalysis = await (await fetch('/api/analysis')).json();
    hourlyData = await (await fetch('/api/hourly')).json();
  } catch { /* history is a nice-to-have; live data still flows */ }
  connect();

  // Keep "x s ago" labels and running durations fresh between pushes
  setInterval(() => { if (state) renderStatus(); }, 1000);
  setInterval(() => { if (state) { renderVerdict(); renderCycles(); } }, 30000);
}

init();
