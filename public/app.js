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
  // Room temperatures share their circuit's colour, drawn dashed, rather than taking a 9th hue.
  { key: 'Circuit2thermostatTemp', label: 'Room 2', color: '--s-c2', circuit: true, dashed: true },
  { key: 'Circuit1thermostat', label: 'Room 1', color: '--s-c1', circuit: true, dashed: true },
  { key: 'Circuit3thermostatTemp', label: 'Room 3', color: '--s-c3', circuit: true, dashed: true },
];

// Legend / tooltip swatch for a series: a solid stroke, or a dashed one for room temperatures.
function seriesKey(s) {
  return s.dashed
    ? el('span', { class: 'key dashed', style: `border-top-color:${cssVar(s.color)}` })
    : el('span', { class: 'key', style: `background:${cssVar(s.color)}` });
}

// Circuit mode values (CircuitNWorkState, 0–3). Labels follow the ecoMAX panel convention.
const WORK_STATE = { 0: 'Off', 1: 'Comfort', 2: 'Eco', 3: 'Schedule' };
const CIRCUIT_TYPE = { 1: 'Radiators', 2: 'Floor heating' };

const RANGE_KEY = 'econet.range';
const GAP_MS = 5 * 60000; // break the line where the device was unreachable

let state = null;
let history = [];
let rangeHours = readRange();
let showAllAlarms = false;
let hoverIndex = null;
let lastPollAt = null;

// The controller reports 999 for an unplugged sensor and null / "---" for a missing one.
function reading(v) {
  return typeof v === 'number' && v !== 999 && v > -60 && v < 200 ? v : null;
}
// Circuit and room-thermostat channels report 0 when nothing is connected.
function circuitReading(v) {
  const r = reading(v);
  return r === 0 ? null : r;
}
function seriesValue(s, v) {
  return s.circuit ? circuitReading(v) : reading(v);
}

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
  CirculationTempStart: 'Circulation start temperature',
  CirculationTimework: 'Circulation run time',
  CirculationTimestop: 'Circulation pause time',
  HeatSourceTempInc: 'Heat source boost for circuits',
  HeatSourceTempIncBuffer: 'Heat source boost for buffer',
  timeBeetwenHeatingCooling: 'Heating / cooling changeover delay',
  SummerOn: 'Summer mode on above',
  SummerOff: 'Summer mode off below',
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
  if (/Temp|SetPoint|Hist|Summer/.test(name)) return '°C';
  return '';
}

function fmtParam(name, value) {
  if (value == null) return '—';
  if (/WorkState$/.test(name)) return WORK_STATE[value] || String(value);
  const unit = paramUnit(name);
  const num = typeof value === 'number' ? +value.toFixed(2) : value;
  return unit ? `${num} ${unit}` : String(num);
}

// A value the user can click to change, or plain text when the setting isn't writable.
function editable(name, text, cls = '') {
  if (!isWritable(name)) return cls ? el('span', { class: cls }, text) : text;
  return el('button', {
    type: 'button',
    class: `editable ${cls}`.trim(),
    'data-edit': name,
    title: `Change ${paramLabel(name).toLowerCase()}`,
  }, text);
}

// ---------- formatting ----------

const fmtTemp = (v, digits = 1) => (v == null ? '—' : `${v.toFixed(digits)} °C`);
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fmtDateTime = (t) => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function fmtAgo(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}

function fmtDuration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return '< 1 min';
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min`;
}

function parseDeviceDate(s) {
  return s ? new Date(s.replace(' ', 'T')).getTime() : null;
}

// ---------- DOM helpers ----------

const $ = (id) => document.getElementById(id);

function el(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'style') node.style.cssText = v;
      else node.setAttribute(k, v);
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c == null) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

function svgEl(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, v);
  return node;
}

// Replace a node's content and briefly highlight it if the visible text changed.
function setText(node, text) {
  if (node.textContent === text) return;
  const first = node.dataset.ready !== '1';
  node.textContent = text;
  node.dataset.ready = '1';
  if (!first) flash(node);
}

function setContent(node, children, signature) {
  if (node.dataset.sig === signature) return;
  const first = node.dataset.sig == null;
  node.replaceChildren(...children.flat(Infinity).filter((c) => c != null && c !== ''));
  node.dataset.sig = signature;
  if (!first) flash(node);
}

function flash(node) {
  node.classList.add('flash');
  requestAnimationFrame(() => requestAnimationFrame(() => node.classList.remove('flash')));
}

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// ---------- rendering ----------

function render() {
  if (!state) return;
  renderHeader();
  renderTiles();
  renderCircuits();
  renderHpDetails();
  renderAlarms();
  renderInfo();
  renderSettings();
  renderLiveTable();
}

function renderHeader() {
  const info = state.info || {};
  if (info.controllerID) {
    $('title').textContent = info.controllerID;
    document.title = `${info.controllerID} · Dashboard`;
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
    text.textContent = lastPollAt ? `Live · checked ${fmtAgo(lastPollAt)}` : 'Live';
    offline.hidden = true;
  } else if (state.error) {
    box.dataset.state = 'offline';
    text.textContent = 'Device offline';
    offline.hidden = false;
    offline.textContent = `Can't reach the controller: ${state.error}${lastPollAt ? ` · last data ${fmtAgo(lastPollAt)}` : ''}`;
  }
  $('subtitle').textContent = state.updatedAt
    ? `Last change ${fmtAgo(state.updatedAt)} · ${fmtTime(state.updatedAt)}`
    : 'Waiting for the first reading…';
}

function renderTiles() {
  const v = state.values || {};

  // Outdoor
  const outdoor = reading(v.TempWthr);
  setText(document.querySelector('[data-k="outdoor"]'), fmtTemp(outdoor));
  const outVals = history.map((s) => reading(s.v.TempWthr)).filter((x) => x != null);
  $('outdoorRange').textContent = outVals.length > 1
    ? `Last ${Math.round((Date.now() - history[0].t) / 3600000) || '<1'} h: ${fmtTemp(Math.min(...outVals))} to ${fmtTemp(Math.max(...outVals))}`
    : 'Weather sensor';

  // Hot water
  const dhw = reading(v.TempCWU);
  const dhwSet = setting('HDWTSetPoint');
  const dhwHyst = setting('HDWTSetPointDownHist');
  setText(document.querySelector('[data-k="dhw"]'), fmtTemp(dhw));
  $('dhwBar').style.width = dhw != null && dhwSet ? `${Math.min(100, (dhw / dhwSet) * 100)}%` : '0';
  setContent($('dhwMeta'), dhwSet != null
    ? ['Target ', editable('HDWTSetPoint', `${dhwSet} °C`),
      dhwHyst != null ? ` · reheats below ${dhwSet - dhwHyst} °C` : '']
    : [], `${dhwSet}|${dhwHyst}|${isWritable('HDWTSetPoint')}`);

  // Buffer
  const buf = reading(v.TempBuforDown);
  const bufTop = reading(v.TempBuforUp);
  const bufSet = setting('BuforsetPoint');
  setText(document.querySelector('[data-k="buffer"]'), fmtTemp(buf));
  $('bufferBar').style.width = buf != null && bufSet ? `${Math.min(100, (buf / bufSet) * 100)}%` : '0';
  setContent($('bufferMeta'), [
    bufSet != null ? ['Target ', editable('BuforsetPoint', `${bufSet} °C`), ' · '] : null,
    bufTop != null ? `top ${fmtTemp(bufTop)}` : 'bottom sensor',
  ], `${bufSet}|${bufTop}|${isWritable('BuforsetPoint')}`);

  // Heat pump
  const freq = typeof v.MODOperatingfrequency === 'number' ? v.MODOperatingfrequency : null;
  const running = freq != null && freq > 0;
  const inT = reading(v.MODwaterinlettemp);
  const outT = reading(v.MODwateroutlettemp);
  const hpNode = document.querySelector('[data-k="hp"]');
  setContent(hpNode, [
    el('span', { class: `badge-dot${running ? ' good' : ''}`, 'aria-hidden': 'true' }),
    running ? 'Running' : 'Idle',
    running ? el('small', null, `${freq} Hz`) : null,
  ], `${running}|${freq}`);
  $('hpMeta').textContent = inT != null || outT != null
    ? `Water in ${fmtTemp(inT)} → out ${fmtTemp(outT)}${inT != null && outT != null ? ` (Δ ${(outT - inT).toFixed(1)} °C)` : ''}`
    : '';
}

// Unnamed live values (editParams.informationParams). Meanings are inferred from how they
// behave, except the ones that match a named reading.
// PUMP_i is one of 64, 184, 185, 191, 212: all stayed on through a run and at idle. Point
// this at whichever one follows the panel; each candidate is already in the history.
const PUMP_I_FLAG = 212;

const LIVE_LABELS = {
  11: 'Hot water temperature',
  12: 'Hot water target',
  21: 'Buffer temperature',
  34: 'Outdoor temperature',
  51: 'Hydraulic separator temperature',
  61: 'Circuit 2 temperature',
  62: 'Circuit 2 flow target',
  64: 'PUMP_i candidate',
  141: 'Compressor frequency',
  142: 'Compressor load',
  143: 'Follows compressor speed, meaning unknown',
  144: 'Fan speed',
  145: 'High pressure',
  146: 'Low pressure',
  151: 'Follows #51',
  164: 'Evaporating temperature',
  184: 'PUMP_i candidate',
  185: 'PUMP_i candidate',
  186: 'On during pump test',
  191: 'PUMP_i candidate',
  202: 'Water outlet',
  203: 'Water inlet',
  212: 'PUMP_i (likely)',
  213: 'Fan speed ÷ 10',
};
const LIVE_UNITS = { 141: 'Hz', 142: 'A', 144: 'rpm', 145: 'bar', 146: 'bar', 213: '' };

const liveValue = (id) => (state && state.live && state.live[id] ? state.live[id].v : null);

function fmtLive(id, v) {
  if (v == null) return '—';
  if (typeof v !== 'number') return String(v);
  const unit = id in LIVE_UNITS ? LIVE_UNITS[id] : state.live[id] && state.live[id].unit === 1 ? '°C' : '';
  return `${+v.toFixed(2)}${unit ? ` ${unit}` : ''}`;
}

function renderHpDetails() {
  const pump = liveValue(PUMP_I_FLAG);
  const stats = [
    ['PUMP_i water pump', pump === 'on' ? 'On' : pump === 'off' ? 'Off' : '—', `likely #${PUMP_I_FLAG}`],
    ['High pressure', fmtLive(145, liveValue(145)), '#145'],
    ['Low pressure', fmtLive(146, liveValue(146)), '#146'],
    ['Evaporating temperature', fmtLive(164, liveValue(164)), '#164'],
    ['Compressor load', fmtLive(142, liveValue(142)), '#142, unit likely amps'],
    ['Fan speed', fmtLive(144, liveValue(144)), '#144, unit likely rpm'],
    ['Hydraulic separator', fmtLive(51, liveValue(51)), '#51, matches diagram temp_sprzeglo'],
    ['Circuit 2 flow target', fmtLive(62, liveValue(62)), '#62'],
  ];
  setContent($('hpDetails'), stats.map(([label, value, note]) => el('div', null,
    el('span', { class: 'stat-label' }, label),
    el('span', { class: 'stat-value' }, value),
    el('span', { class: 'stat-note' }, note))), JSON.stringify(stats));
}

function renderLiveTable() {
  const live = (state && state.live) || {};
  const ids = Object.keys(live);
  $('liveCount').textContent = ids.length ? `${ids.length} values` : '';
  if (!$('liveDetails').open) return;

  const q = $('liveFilter').value.trim().toLowerCase();
  const rows = ids
    .filter((id) => !q || `${id} ${LIVE_LABELS[id] || ''} ${live[id].v}`.toLowerCase().includes(q))
    .sort((a, b) => (live[b].changedAt || 0) - (live[a].changedAt || 0) || a - b)
    .map((id) => el('tr', null,
      el('td', { class: 'num' }, `#${id}`),
      el('td', null, LIVE_LABELS[id] || ''),
      el('td', { class: 'num' }, fmtLive(id, live[id].v)),
      el('td', { class: 'num' }, live[id].changedAt ? fmtAgo(live[id].changedAt) : '—')));
  const head = el('tr', null, el('th', { class: 'num' }, 'No.'), el('th', null, 'Meaning'), el('th', { class: 'num' }, 'Value'), el('th', { class: 'num' }, 'Changed'));
  $('liveTable').replaceChildren(el('thead', null, head), el('tbody', null, rows));
}

function renderCircuits() {
  const v = state.values || {};
  const shown = [];
  const idle = [];
  const off = [];

  for (let n = 1; n <= 7; n++) {
    const temp = circuitReading(v[n === 1 ? 'Circuit1CurrentTemp' : `TempCircuit${n}`]);
    const room = circuitReading(v[n === 1 ? 'Circuit1thermostat' : `Circuit${n}thermostatTemp`]);
    if (temp == null && room == null) { idle.push(n); continue; }
    // Switched off (WorkState 0): keep it out of the cards but leave a way to turn it back on.
    if (setting(`Circuit${n}WorkState`) === 0) { off.push(n); continue; }

    const p = (suffix) => `Circuit${n}${suffix}`;
    const first = (...names) => names.find((nm) => setting(nm) != null);
    const modeName = p('WorkState');
    const type = CIRCUIT_TYPE[setting(p('TypeSettings'))];
    const minName = first(p('MinSetTempFloor'), p('MinSetTemp'), p('MinSetTempRad'));
    const maxName = first(p('MaxSetTempFloor'), p('MaxSetTemp'), p('MaxSetTempRad'));

    // [label, parameter name] for settings; [label, null, text] for readings
    const rows = [
      room != null ? ['Room', null, fmtTemp(room)] : null,
      ['Comfort setpoint', p('ComfortTemp')],
      ['Eco setpoint', p('EcoTemp')],
      ['Base flow temp', p('BaseTemp')],
      ['Min flow temp', minName],
      ['Max flow temp', maxName],
      ['Heating curve', p('CurveFloor')],
      ['Curve shift', p('Curveshift')],
    ].filter((r) => r && (r[2] != null || (r[1] && setting(r[1]) != null)));

    shown.push({ n, temp, type, modeName, mode: setting(modeName), rows });
  }

  const nodes = shown.map((c) => el('article', { class: 'circuit' },
    el('header', null,
      el('h3', null, `Circuit ${c.n}${c.type ? ` · ${c.type}` : ''}`),
      c.mode != null ? editable(c.modeName, fmtParam(c.modeName, c.mode), 'mode') : null),
    el('div', { class: 'big' }, fmtTemp(c.temp)),
    el('dl', null, c.rows.map(([label, name, text]) => [
      el('dt', null, label),
      el('dd', null, name ? editable(name, fmtParam(name, setting(name))) : text),
    ]))));
  const sig = JSON.stringify([shown, shown.map((c) => c.rows.map((r) => r[1] && [setting(r[1]), isWritable(r[1])]))]);
  setContent($('circuits'), nodes, sig);

  const offParts = off.flatMap((n, i) => [
    i ? ', ' : '',
    `Circuit ${n} (`,
    editable(`Circuit${n}WorkState`, fmtParam(`Circuit${n}WorkState`, 0)),
    ')',
  ]);
  setContent($('circuitsIdle'), [
    off.length ? ['Switched off: ', offParts, '. '] : null,
    idle.length ? `No sensor data from circuit${idle.length > 1 ? 's' : ''} ${idle.join(', ')}.` : null,
  ], JSON.stringify([off, idle, off.map((n) => isWritable(`Circuit${n}WorkState`))]));
}

function renderAlarms() {
  const alarms = state.alarms || [];
  const active = alarms.filter((a) => !a.toDate);
  $('alarmCount').textContent = alarms.length ? `${alarms.length} recorded` : '';

  const banner = $('alarmBanner');
  banner.hidden = active.length === 0;
  banner.textContent = active.length
    ? `Active alarm${active.length > 1 ? 's' : ''}: ${active.map((a) => `code ${a.code} since ${fmtDateTime(parseDeviceDate(a.fromDate))}`).join(', ')}`
    : '';

  const list = showAllAlarms ? alarms : alarms.slice(0, 8);
  const items = list.length
    ? list.map((a) => {
      const from = parseDeviceDate(a.fromDate);
      const to = parseDeviceDate(a.toDate);
      return el('li', { class: to ? '' : 'active' },
        el('span', { class: 'code' }, `Code ${a.code}`),
        el('span', { class: 'when' }, from ? fmtDateTime(from) : '—'),
        el('span', { class: 'dur' }, to ? fmtDuration(to - from) : 'active now'));
    })
    : [el('li', null, el('span', { class: 'when' }, 'No alarms recorded.'))];
  setContent($('alarms'), items, JSON.stringify([list, showAllAlarms]));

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
    ['Wi-Fi', i.ssid ? `${i.ssid} · ${i.signal} dBm · ${i.quality}%` : null],
    ['IP address', i.wlan0],
    ['Cloud server', i.ecosrvAddr],
    ['Device UID', i.uid],
  ].filter(([, val]) => val != null && val !== '');
  setContent($('info'), rows.map(([k, val]) => [el('dt', null, k), el('dd', null, val)]).flat(), JSON.stringify(rows));
}

function renderSettings() {
  const settings = state.settings || {};
  const names = Object.keys(settings).sort((a, b) => a.localeCompare(b));
  $('settingsCount').textContent = names.length ? `${names.length} parameters` : '';
  const q = $('settingsFilter').value.trim().toLowerCase();
  const rows = names
    .filter((n) => !q || n.toLowerCase().includes(q))
    .map((n) => {
      const s = settings[n];
      const range = s.max > s.min ? `${s.min} – ${s.max}` : '';
      const label = paramLabel(n);
      return el('tr', null,
        el('td', null, label !== n ? [label, el('div', { class: 'meta' }, n)] : n),
        el('td', { class: 'num' }, fmtParam(n, s.value)),
        el('td', { class: 'num' }, range),
        el('td', null, isWritable(n)
          ? el('button', { type: 'button', class: 'btn small', 'data-edit': n }, 'Edit')
          : el('span', { class: 'meta' }, s.ambiguous ? 'ambiguous' : s.editable && s.writable ? 'offline' : 'read-only')));
    });
  const head = el('tr', null, el('th', null, 'Parameter'), el('th', { class: 'num' }, 'Value'), el('th', { class: 'num' }, 'Allowed range'), el('th', null, ''));
  setContent($('settingsTable'), [el('thead', null, head), el('tbody', null, rows)], JSON.stringify([q, settings, state.online]));
}

// ---------- chart ----------

const FREQ_KEY = 'MODOperatingfrequency';
const LIMITS_PREF = 'econet.limits';

const diff = (a, b) => (a != null && b != null ? a - b : null);

// Limit bands drawn behind one series at a time. Setpoints come from the sample itself
// (the server records them with each reading) and fall back to current settings.
const LIMITS = {
  TempCWU: {
    lower: (g) => diff(g('HDWTSetPoint'), g('HDWTSetPointDownHist')),
    upper: (g) => g('HDWTSetPoint'),
    lowerName: 'Reheat below', upperName: 'Target',
    belowText: 'fell below reheat point', reachedText: 'reached target', fellText: 'fell to reheat point',
  },
  TempBuforDown: {
    lower: (g) => diff(g('BuforsetPoint'), g('BuforSetTempDownHist')),
    upper: (g) => g('BuforsetPoint'),
    lowerName: 'Reheat below', upperName: 'Target',
    belowText: 'fell below reheat point', reachedText: 'reached target', fellText: 'fell to reheat point',
  },
  TempCircuit2: {
    lower: (g) => g('Circuit2MinSetTempFloor'),
    upper: (g) => g('Circuit2MaxSetTempFloor'),
    lowerName: 'Min flow', upperName: 'Max flow',
    belowText: 'dropped below min flow', reachedText: 'reached max flow', fellText: 'dropped to min flow',
  },
  TempCircuit3: {
    lower: (g) => g('Circuit3MinSetTemp'),
    upper: (g) => g('Circuit3MaxSetTemp'),
    lowerName: 'Min flow', upperName: 'Max flow',
    belowText: 'dropped below min flow', reachedText: 'reached max flow', fellText: 'dropped to min flow',
  },
};

let limitKey = readPref(LIMITS_PREF, 'TempCWU');
let charts = null;

function sampleGetter(p) {
  return (name) => (typeof p.v[name] === 'number' ? p.v[name] : setting(name));
}

function visibleSamples() {
  const from = Date.now() - rangeHours * 3600000;
  return history.filter((s) => s.t >= from);
}

function activeSeries(samples) {
  return SERIES.filter((s) => samples.some((p) => seriesValue(s, p.v[s.key]) != null));
}

const freqValue = (p) => (typeof p.v[FREQ_KEY] === 'number' ? p.v[FREQ_KEY] : null);

function niceStep(span, target) {
  const raw = span / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
}

// Moments the selected series crossed its lower limit going down or its upper limit going up.
function limitEvents(samples, key, def) {
  const events = [];
  let prev = null;
  for (const p of samples) {
    const val = reading(p.v[key]);
    if (val == null) { prev = null; continue; }
    const g = sampleGetter(p);
    const lo = def.lower(g);
    const hi = def.upper(g);
    if (prev != null) {
      if (lo != null && prev >= lo && val < lo) events.push({ t: p.t, val, kind: 'below' });
      if (hi != null && prev < hi && val >= hi) events.push({ t: p.t, val, kind: 'reached' });
    }
    prev = val;
  }
  return events;
}

function renderChart() {
  const samples = visibleSamples();
  const series = activeSeries(samples);
  const limitSeries = series.find((s) => s.key === limitKey && LIMITS[s.key]);
  const limitDef = limitSeries ? LIMITS[limitKey] : null;

  renderCycles();
  renderLimitControl(series);
  renderLegend(series, limitSeries);
  renderHistoryTable(samples, series);

  const enough = samples.length >= 2 && series.length > 0;
  $('chartEmpty').hidden = enough;
  $('chartSvg').replaceChildren();
  $('freqSvg').replaceChildren();
  charts = null;
  if (!enough) { hideTooltip(); $('limitSummary').textContent = ''; return; }

  const W = $('chart').clientWidth;
  const m = { left: 40, right: W < 520 ? 76 : 92 };
  const tMax = Date.now();
  const tMin = tMax - rangeHours * 3600000;
  const iw = W - m.left - m.right;
  const defrosts = findDefrosts(history).filter((d) => d.end >= tMin);
  const frame = { W, m, iw, tMin, tMax, samples, defrosts, x: (t) => m.left + ((t - tMin) / (tMax - tMin)) * iw };
  renderLegend(series, limitSeries, defrosts.length > 0);

  const hasFreq = samples.some((p) => freqValue(p) != null);
  $('freqTitle').hidden = !hasFreq;
  $('freqChart').hidden = !hasFreq;

  const events = limitDef ? limitEvents(samples, limitKey, limitDef) : [];
  const parts = [drawTempChart(frame, series, limitDef, events, !hasFreq)];
  if (hasFreq) parts.push(drawFreqChart(frame));
  charts = { frame, series, limitSeries, limitDef, parts };

  for (const part of parts) {
    part.hit.addEventListener('pointermove', (ev) => {
      const r = part.svg.getBoundingClientRect();
      const t = tMin + ((ev.clientX - r.left - m.left) / iw) * (tMax - tMin);
      showAt(nearestIndex(samples, t));
    });
    part.hit.addEventListener('pointerleave', hideTooltip);
  }

  renderLimitSummary(samples, limitSeries, limitDef, events);
  if (hoverIndex != null) showAt(Math.min(hoverIndex, samples.length - 1));
}

function drawYGrid(svg, frame, y, lo, hi, step, fmt) {
  const { m, iw } = frame;
  for (let val = lo; val <= hi + 1e-9; val += step) {
    const yy = Math.round(y(val)) + 0.5;
    svg.append(svgEl('line', { class: Math.abs(val - lo) < 1e-9 ? 'baseline' : 'grid', x1: m.left, x2: m.left + iw, y1: yy, y2: yy }));
    const t = svgEl('text', { class: 'tick', x: m.left - 8, y: yy + 4, 'text-anchor': 'end' });
    t.textContent = fmt(val);
    svg.append(t);
  }
}

function drawXTicks(svg, frame, yText) {
  const { tMin, tMax, x, W } = frame;
  const xStep = { 1: 10, 6: 60, 24: 180 }[rangeHours] * 60000;
  const tzOffset = new Date().getTimezoneOffset() * 60000;
  const minGap = W < 520 ? 56 : 44;
  let lastX = -Infinity;
  for (let tick = Math.ceil((tMin - tzOffset) / xStep) * xStep + tzOffset; tick <= tMax; tick += xStep) {
    const xx = x(tick);
    if (xx - lastX < minGap) continue;
    lastX = xx;
    const t = svgEl('text', { class: 'tick', x: xx, y: yText, 'text-anchor': 'middle' });
    t.textContent = fmtTime(tick);
    svg.append(t);
  }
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

function drawDefrostBands(svg, frame, top, ih) {
  const { x, m, iw, tMin } = frame;
  for (const d of frame.defrosts) {
    const x1 = x(Math.max(d.start, tMin));
    const x2 = Math.min(x(d.end), m.left + iw);
    svg.append(svgEl('rect', { class: 'defrost-band', x: x1, y: top, width: Math.max(2, x2 - x1), height: ih }));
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
    svg.append(svgEl('rect', { class: 'pump-strip', x: x1, y: 1, width: Math.max(2, x2 - x1), height: 5, rx: 2 }));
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

function crosshairLayer(svg, frame, top, ih) {
  const cross = svgEl('line', { class: 'cross', y1: top, y2: top + ih, visibility: 'hidden' });
  const dots = svgEl('g');
  const hit = svgEl('rect', { class: 'hit', x: frame.m.left, y: top, width: frame.iw, height: ih });
  svg.append(cross, dots, hit);
  return { cross, dots, hit };
}

function drawTempChart(frame, series, limitDef, events, showXTicks) {
  const svg = $('chartSvg');
  const { W, m, iw, x, samples } = frame;
  const H = $('chart').clientHeight;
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
  const step = niceStep(hi - lo, ih < 200 ? 4 : 5);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const y = (val) => top + (1 - (val - lo) / (hi - lo)) * ih;

  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  drawDefrostBands(svg, frame, top, ih);
  drawYGrid(svg, frame, y, lo, hi, step, (v) => `${+v.toFixed(1)}°`);
  if (showXTicks) drawXTicks(svg, frame, H - 6);

  // Limit band: shaded between lower and upper, dashed edges, labelled at the left
  if (limitDef && limits.length) {
    const color = cssVar(SERIES.find((s) => s.key === limitKey).color);
    const both = limits.filter(([, l, u]) => l != null && u != null);
    if (both.length > 1) {
      const fwd = both.map(([t, , u]) => `${x(t).toFixed(1)},${y(u).toFixed(1)}`);
      const back = both.slice().reverse().map(([t, l]) => `${x(t).toFixed(1)},${y(l).toFixed(1)}`);
      svg.append(svgEl('path', { class: 'limit-band', d: `M${fwd.join('L')}L${back.join('L')}Z`, fill: color }));
    }
    const first = limits.find(([, l, u]) => l != null || u != null);
    for (const [idx, name, dy] of [[2, limitDef.upperName, -5], [1, limitDef.lowerName, 13]]) {
      const pts = limits.map((r) => [r[0], r[idx]]);
      svg.append(svgEl('path', { class: 'limit-line', d: linePath(pts, x, y) }));
      if (first && first[idx] != null) {
        const t = svgEl('text', { class: 'limit-label', x: m.left + 6, y: y(first[idx]) + dy });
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
    const lx = m.left + iw + 6;
    svg.append(svgEl('line', { x1: lx, x2: lx + 10, y1: e.ly, y2: e.ly, stroke: cssVar(e.s.color), 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-opacity': e.faded ? 0.4 : 1, 'stroke-dasharray': e.s.dashed ? '3 2' : 'none' }));
    const t = svgEl('text', { class: 'end-label', x: lx + 14, y: e.ly + 4, 'fill-opacity': e.faded ? 0.6 : 1 });
    t.textContent = W < 520 ? `${e.val.toFixed(1)}°` : e.s.label;
    svg.append(t);
  }

  return { kind: 'temp', svg, y, ...crosshairLayer(svg, frame, top, ih) };
}

function drawFreqChart(frame) {
  const svg = $('freqSvg');
  const { W, x, samples, m, iw } = frame;
  const H = $('freqChart').clientHeight;
  const top = 12; // room for the PUMP_i strip above the plot
  const ih = H - top - 26;

  const maxF = Math.max(10, ...samples.map(freqValue).filter((v) => v != null));
  const step = niceStep(maxF, 2);
  const hi = Math.ceil(maxF / step) * step;
  const y = (val) => top + (1 - val / hi) * ih;

  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  drawPumpStrip(svg, frame);
  drawDefrostBands(svg, frame, top, ih);
  drawYGrid(svg, frame, y, 0, hi, step, (v) => `${v}`);
  drawXTicks(svg, frame, H - 6);

  // Filled area per continuous run of readings
  const pts = samples.map((p) => [p.t, freqValue(p)]);
  const line = linePath(pts, x, y);
  const area = line.split('M').filter(Boolean).map((seg) => {
    const coords = seg.split('L');
    const firstX = coords[0].split(',')[0];
    const lastX = coords[coords.length - 1].split(',')[0];
    return `M${firstX},${y(0)}L${seg}L${lastX},${y(0)}Z`;
  }).join('');
  svg.append(svgEl('path', { class: 'freq-area', d: area }));
  svg.append(svgEl('path', { class: 'line', d: line, stroke: cssVar('--s-freq') }));
  for (const e of compressorEdges(samples)) {
    svg.append(svgEl('circle', { class: e.kind === 'stop' ? 'stop-mark' : 'start-mark', cx: x(e.t), cy: y(0), r: 4 }));
  }

  const last = pts.filter(([, v]) => v != null).pop();
  if (last) {
    const t = svgEl('text', { class: 'end-label', x: m.left + iw + 6, y: Math.min(y(last[1]) + 4, top + ih) });
    t.textContent = `${last[1]} Hz`;
    svg.append(t);
  }

  return { kind: 'freq', svg, y, ...crosshairLayer(svg, frame, top, ih) };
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

function showAt(i) {
  if (!charts) return;
  const { frame, series, limitSeries, limitDef, parts } = charts;
  hoverIndex = i;
  const p = frame.samples[i];
  const xx = frame.x(p.t);
  const ring = cssVar('--surface');
  const rows = [];

  for (const part of parts) {
    part.cross.setAttribute('x1', xx);
    part.cross.setAttribute('x2', xx);
    part.cross.setAttribute('visibility', 'visible');
    part.dots.replaceChildren();

    if (part.kind === 'temp') {
      for (const s of series) {
        const val = seriesValue(s, p.v[s.key]);
        if (val == null) continue;
        part.dots.append(svgEl('circle', { cx: xx, cy: part.y(val), r: 4, fill: cssVar(s.color), stroke: ring, 'stroke-width': 2 }));
        rows.push(el('div', { class: 'row' },
          seriesKey(s),
          el('b', null, `${val.toFixed(1)} °C`),
          el('span', null, s.label)));
      }
    } else {
      const f = freqValue(p);
      if (f != null) {
        part.dots.append(svgEl('circle', { cx: xx, cy: part.y(f), r: 4, fill: cssVar('--s-freq'), stroke: ring, 'stroke-width': 2 }));
        rows.push(el('div', { class: 'row' },
          el('span', { class: 'key', style: `background:${cssVar('--s-freq')}` }),
          el('b', null, `${f} Hz`),
          el('span', null, 'Compressor')));
      }
    }
  }

  if (limitDef) {
    const g = sampleGetter(p);
    for (const [name, val] of [[limitDef.upperName, limitDef.upper(g)], [limitDef.lowerName, limitDef.lower(g)]]) {
      if (val == null) continue;
      rows.push(el('div', { class: 'row limit' },
        el('span', { class: 'key dashed' }),
        el('b', null, `${+val.toFixed(1)} °C`),
        el('span', null, `${name} (${limitSeries.label})`)));
    }
  }

  if (defrostAt(frame.defrosts, p.t)) {
    rows.push(el('div', { class: 'row limit' }, el('span', { class: 'key defrost' }), el('b', null, 'Defrost'), el('span', null, '(inferred)')));
  }
  if (typeof p.v.MODONOFF === 'number') {
    rows.push(el('div', { class: 'row limit' }, el('span', { class: 'key' }), el('b', null, String(p.v.MODONOFF)), el('span', null, 'MODONOFF')));
  }
  const pump = p.v[`i${PUMP_I_FLAG}`];
  const inferred = [
    pump == null ? null : [pump === 1 ? 'On' : 'Off', 'PUMP_i (likely)'],
    p.v.i145 == null ? null : [`${p.v.i145} / ${p.v.i146} bar`, 'High / low pressure'],
    p.v.i144 == null ? null : [`${p.v.i144} rpm`, 'Fan'],
    p.v.i142 == null ? null : [`${p.v.i142} A`, 'Compressor load'],
  ].filter(Boolean);
  for (const [value, label] of inferred) {
    rows.push(el('div', { class: 'row limit' }, el('span', { class: 'key' }), el('b', null, value), el('span', null, label)));
  }

  const tip = $('tooltip');
  tip.replaceChildren(el('div', { class: 'when' }, fmtDateTime(p.t)), ...rows);
  tip.hidden = false;
  const tw = tip.offsetWidth;
  tip.style.left = `${xx + 12 + tw > frame.W ? xx - 12 - tw : xx + 12}px`;
}

function hideTooltip() {
  hoverIndex = null;
  $('tooltip').hidden = true;
  if (!charts) return;
  for (const part of charts.parts) {
    part.cross.setAttribute('visibility', 'hidden');
    part.dots.replaceChildren();
  }
}

function renderLegend(series, limitSeries, hasDefrost) {
  $('legend').replaceChildren(...[
    ...series.map((s) => el('span', null, seriesKey(s), s.label)),
    limitSeries ? el('span', null, el('span', { class: 'key dashed' }), `${limitSeries.label} limits`) : null,
    limitSeries ? el('span', null, '▼ below lower · ▲ reached upper') : null,
    hasDefrost ? el('span', null, el('span', { class: 'key defrost' }), 'Defrost (inferred)') : null,
  ].filter(Boolean));
}

function renderLimitControl(series) {
  const options = [['off', 'Off'], ...series.filter((s) => LIMITS[s.key]).map((s) => [s.key, s.label])];
  const box = $('limitSeg');
  const sig = JSON.stringify([options, limitKey]);
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.replaceChildren(...options.map(([key, label]) => el('button', {
    type: 'button', 'data-limit': key, 'aria-pressed': String(key === limitKey || (key === 'off' && !series.some((s) => s.key === limitKey && LIMITS[s.key]))),
  }, label)));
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
    where = now < lo ? `below ${limitDef.lowerName.toLowerCase()} ${lo}°`
      : now >= hi ? `at or above ${limitDef.upperName.toLowerCase()} ${hi}°`
        : `inside the ${lo}–${hi}° band`;
  }

  const describe = (kind, text) => {
    const list = events.filter((e) => e.kind === kind);
    return list.length ? `${text} ${list.length}× (last at ${fmtTime(list[list.length - 1].t)})` : null;
  };
  const parts = [describe('below', limitDef.belowText), describe('reached', limitDef.reachedText)].filter(Boolean);
  const range = rangeHours === 1 ? 'last hour' : `last ${rangeHours} h`;

  out.textContent = `${limitSeries.label}${now != null ? ` is ${now.toFixed(1)} °C${where ? `, ${where}` : ''}` : ''}. `
    + (parts.length ? `In the ${range} it ${parts.join(' and ')}.` : `No limit crossings in the ${range}.`);
}

// ---------- compressor cycles ----------

// The controller doesn't report why the compressor started or stopped, so each start and
// stop is matched against the monitored limits in the readings just before it.
const START_WINDOW_MS = 5 * 60000; // starts can lag the trigger (anti-cycling delays)
const STOP_WINDOW_MS = 2 * 60000;
// °C. The controller decides from the same sensors we read, so only rounding and the
// 5 s sampling gap need absorbing; a wider margin starts blaming limits that weren't reached.
const NEAR_LIMIT = 0.2;
const CYCLE_LIMITS = [['TempCWU', 'Hot water'], ['TempBuforDown', 'Buffer'], ['TempCircuit2', 'Circuit 2'], ['TempCircuit3', 'Circuit 3']];

// Start/stop transitions of the compressor, ignoring blips shorter than 30 s.
function compressorEdges(samples) {
  const edges = [];
  for (let i = 1; i < samples.length; i++) {
    const a = freqValue(samples[i - 1]);
    const b = freqValue(samples[i]);
    if (a == null || b == null || samples[i].t - samples[i - 1].t > GAP_MS) continue;
    if ((a > 0) === (b > 0)) continue;
    const next = samples[i + 1];
    if (next && (freqValue(next) > 0) === (a > 0) && next.t - samples[i].t < 30000) continue;
    edges.push({ i, t: samples[i].t, kind: b > 0 ? 'start' : 'stop' });
  }
  return edges;
}

function findCycles(samples) {
  const cycles = [];
  let cur = null;
  const first = samples.find((p) => freqValue(p) != null);
  if (first && freqValue(first) > 0) cur = { startI: samples.indexOf(first), start: first.t, beforeHistory: true };
  for (const e of compressorEdges(samples)) {
    if (e.kind === 'start' && !cur) cur = { startI: e.i, start: e.t, beforeHistory: false };
    else if (e.kind === 'stop' && cur) { cycles.push({ ...cur, stopI: e.i, stop: e.t }); cur = null; }
  }
  if (cur) cycles.push(cur);
  return cycles;
}

function windowBefore(samples, i, ms) {
  const win = [];
  for (let j = i; j >= 0 && samples[j].t >= samples[i].t - ms; j--) win.push(samples[j]);
  return win; // newest first
}

function seriesIn(win, key) {
  const s = SERIES.find((x) => x.key === key);
  return win.map((p) => seriesValue(s, p.v[s.key])).filter((v) => v != null);
}

// A limit only explains a start/stop if it was actually crossed: the value has to have been
// on the other side earlier in the same off period (for starts) or run (for stops).
// fromI is the index where that period began.
function startCauses(samples, i, fromI) {
  const t = samples[i].t;
  const win = windowBefore(samples, i, START_WINDOW_MS);
  const period = samples.slice(fromI, i + 1);
  const g = sampleGetter(samples[i]);
  const causes = [];

  for (const [key, name] of CYCLE_LIMITS) {
    const def = LIMITS[key];
    const vals = seriesIn(win, key);
    const lo = def.lower(g);
    if (!vals.length || lo == null) continue;
    const v = Math.min(...vals);
    if (v <= lo + NEAR_LIMIT && seriesIn(period, key).some((x) => x > lo + NEAR_LIMIT)) {
      causes.push({ label: `${name} ${def.fellText}`, detail: `${v.toFixed(1)} °C, ${def.lowerName.toLowerCase()} ${lo} °C` });
    }
  }

  // Outdoor crossings: a reading in the window on one side, the reading at start on the other
  const out = seriesIn(win, 'TempWthr');
  if (out.length) {
    const now = out[0];
    const summerOff = setting('SummerOff');
    const hMax = setting('MODT4hmax');
    const hMin = setting('MODT4hmin');
    if (summerOff != null && now < summerOff && out.some((v) => v >= summerOff)) {
      causes.push({ label: 'Outdoor dropped below summer-mode off threshold', detail: `${now.toFixed(1)} °C, threshold ${summerOff} °C` });
    }
    if (hMax != null && now < hMax && out.some((v) => v >= hMax)) {
      causes.push({ label: 'Outdoor back inside heating operating range', detail: `${now.toFixed(1)} °C, upper limit ${hMax} °C` });
    }
    if (hMin != null && now > hMin && out.some((v) => v <= hMin)) {
      causes.push({ label: 'Outdoor back inside heating operating range', detail: `${now.toFixed(1)} °C, lower limit ${hMin} °C` });
    }
  }

  for (const a of (state && state.alarms) || []) {
    const to = parseDeviceDate(a.toDate);
    if (to && to >= t - START_WINDOW_MS && to <= t + 60000) {
      causes.push({ label: `Alarm code ${a.code} cleared`, detail: `at ${fmtTime(to)}` });
    }
  }
  return causes;
}

function stopCauses(samples, i, fromI) {
  const t = samples[i].t;
  const win = windowBefore(samples, i, STOP_WINDOW_MS);
  const period = samples.slice(fromI, i + 1);
  const g = sampleGetter(samples[i]);
  const causes = [];

  for (const a of (state && state.alarms) || []) {
    const from = parseDeviceDate(a.fromDate);
    const to = parseDeviceDate(a.toDate);
    if (from && from <= t + 60000 && (!to || to >= t - 60000)) {
      causes.push({ label: `Alarm code ${a.code}`, detail: to ? `active ${fmtTime(from)}–${fmtTime(to)}` : `active since ${fmtTime(from)}` });
    }
  }

  for (const [key, name] of CYCLE_LIMITS) {
    const def = LIMITS[key];
    const vals = seriesIn(win, key);
    const hi = def.upper(g);
    if (!vals.length || hi == null) continue;
    const v = Math.max(...vals);
    if (v >= hi - NEAR_LIMIT && seriesIn(period, key).some((x) => x < hi - NEAR_LIMIT)) {
      causes.push({ label: `${name} ${def.reachedText}`, detail: `${v.toFixed(1)} °C, ${def.upperName.toLowerCase()} ${hi} °C` });
    }
  }

  const out = seriesIn(win, 'TempWthr');
  if (out.length) {
    const outHigh = Math.max(...out);
    const outLow = Math.min(...out);
    const summer = setting('SummerOn');
    const hMax = setting('MODT4hmax');
    const hMin = setting('MODT4hmin');
    if (summer != null && outHigh >= summer) {
      causes.push({ label: 'Outdoor above summer-mode threshold', detail: `${outHigh.toFixed(1)} °C, threshold ${summer} °C` });
    } else if (hMax != null && outHigh >= hMax) {
      causes.push({ label: 'Outdoor above heating operating limit', detail: `${outHigh.toFixed(1)} °C, limit ${hMax} °C` });
    }
    if (hMin != null && outLow <= hMin) {
      causes.push({ label: 'Outdoor below heating operating limit', detail: `${outLow.toFixed(1)} °C, limit ${hMin} °C` });
    }
  }
  return causes;
}

// ---------- defrost ----------

// The controller exposes no defrost flag we know of. During defrost the heat pump runs in
// reverse and pulls heat out of the water, so the outlet turns colder than the inlet while
// the compressor runs. A start-up shows the same dip for a few seconds, hence the minimum duration.
const DEFROST_DELTA = 1;         // °C outlet below inlet; the device reports these in whole degrees
const DEFROST_MIN_MS = 60000;
const DEFROST_MAX_OUTDOOR = 7;   // °C; outdoor coils don't ice up above this

function findDefrosts(samples) {
  const found = [];
  let cur = null;
  const close = (end) => {
    if (cur && end - cur.start >= DEFROST_MIN_MS && (cur.outdoorMin == null || cur.outdoorMin <= DEFROST_MAX_OUTDOOR)) {
      found.push({ ...cur, end, modes: [...cur.modes] });
    }
    cur = null;
  };

  for (let i = 0; i < samples.length; i++) {
    const p = samples[i];
    if (cur && i > 0 && p.t - samples[i - 1].t > GAP_MS) close(samples[i - 1].t);

    const inT = reading(p.v.MODwaterinlettemp);
    const outT = reading(p.v.MODwateroutlettemp);
    const reversed = freqValue(p) > 0 && inT != null && outT != null && inT - outT >= DEFROST_DELTA;
    if (!reversed) {
      if (cur) { cur.modeAfter = p.v.MODONOFF; close(p.t); }
      continue;
    }
    if (!cur) {
      cur = { start: p.t, maxDelta: 0, outdoorMin: null, modes: new Set(), modeBefore: i > 0 ? samples[i - 1].v.MODONOFF : undefined };
    }
    cur.maxDelta = Math.max(cur.maxDelta, inT - outT);
    const outdoor = reading(p.v.TempWthr);
    if (outdoor != null) cur.outdoorMin = cur.outdoorMin == null ? outdoor : Math.min(cur.outdoorMin, outdoor);
    if (typeof p.v.MODONOFF === 'number') cur.modes.add(p.v.MODONOFF);
  }
  if (cur) { cur.ongoing = true; close(Date.now()); }
  return found;
}

function defrostAt(defrosts, t) {
  return defrosts.find((d) => t >= d.start && t <= d.end);
}

function defrostDetail(d) {
  const parts = [`water out up to ${d.maxDelta} °C colder than in`];
  if (d.outdoorMin != null) parts.push(`outdoor ${d.outdoorMin.toFixed(1)} °C`);
  if (typeof d.modeBefore === 'number' && d.modes.length) {
    const changed = d.modes.some((m) => m !== d.modeBefore);
    parts.push(changed ? `MODONOFF ${d.modeBefore} → ${d.modes.join('/')}` : `MODONOFF unchanged (${d.modeBefore})`);
  }
  return parts.join(', ');
}

function causeList(causes, unknownLabel, unknownHint) {
  return causes.length
    ? causes.map((c) => el('div', { class: 'cause' }, el('b', null, c.label), ' ', el('span', null, `(${c.detail})`)))
    : [el('div', { class: 'cause unknown' }, el('b', null, unknownLabel), ' ', el('span', null, `(${unknownHint})`))];
}

function renderCycles() {
  const last = history[history.length - 1];
  const f = last ? freqValue(last) : null;
  const cycles = findCycles(history);
  const open = cycles.length && cycles[cycles.length - 1].stop == null ? cycles[cycles.length - 1] : null;
  const lastStopped = [...cycles].reverse().find((c) => c.stop != null);
  const defrosts = findDefrosts(history);
  const activeDefrost = defrosts.find((d) => d.ongoing);

  let now = '';
  if (f > 0 && activeDefrost) {
    now = `Defrosting since ${fmtTime(activeDefrost.start)} (${fmtDuration(Date.now() - activeDefrost.start)}).`;
  } else if (f > 0) {
    now = `Compressor running at ${f} Hz${open && !open.beforeHistory ? ` for ${fmtDuration(Date.now() - open.start)}` : ''}.`;
  } else if (f === 0) {
    // An open cycle here means the real stop fell in a recording gap, so the last stop is stale.
    now = lastStopped && !open ? `Compressor off since ${fmtTime(lastStopped.stop)} (${fmtDuration(Date.now() - lastStopped.stop)}).` : 'Compressor off.';
  }
  $('stopsNow').textContent = now;

  const recent = cycles.map((c, k) => ({
    c,
    starts: c.beforeHistory ? null : startCauses(history, c.startI, k > 0 && cycles[k - 1].stopI != null ? cycles[k - 1].stopI : 0),
    stops: c.stop != null ? stopCauses(history, c.stopI, c.startI) : null,
  })).slice(-5).reverse();

  const items = recent.length
    ? recent.map(({ c, starts, stops }) => {
      const running = c.stop == null && f > 0;
      const startBlock = c.beforeHistory
        ? [el('div', { class: 'cause unknown' }, el('b', null, 'Started before the recorded history'))]
        : causeList(starts, 'No monitored limit crossed', 'likely heating-curve demand, a schedule, room thermostat or a pause timer ending');
      let stopBlock;
      if (c.stop != null) stopBlock = causeList(stops, 'No monitored limit reached', 'likely a schedule, room thermostat or the controller\'s own timing');
      else if (running) stopBlock = [el('div', { class: 'cause unknown' }, el('b', null, 'Still running'))];
      else stopBlock = [el('div', { class: 'cause unknown' }, el('b', null, 'Stop not recorded'), ' ', el('span', null, '(data gap)'))];

      const end = c.stop != null ? c.stop : running ? Date.now() : null;
      const dur = end != null ? `${running ? 'running' : 'ran'} ${c.beforeHistory ? '≥ ' : ''}${fmtDuration(end - c.start)}` : '';
      const cycleEnd = end != null ? end : Date.now();
      const defrostPhases = defrosts
        .filter((d) => d.start <= cycleEnd && d.end >= c.start)
        .map((d) => el('div', { class: 'phase' },
          el('span', { class: 'phase-label' }, '❄ Defrost'),
          el('div', null, el('div', { class: 'cause' },
            el('b', null, `${fmtTime(d.start)}–${d.ongoing ? 'now' : fmtTime(d.end)} (${fmtDuration(d.end - d.start)})`), ' ',
            el('span', null, `(${defrostDetail(d)})`)))));
      return el('li', null,
        el('span', { class: 'when' }, c.beforeHistory ? '—' : fmtTime(c.start)),
        el('div', null,
          el('div', { class: 'phase' }, el('span', { class: 'phase-label' }, '▲ Started'), el('div', null, startBlock)),
          defrostPhases,
          el('div', { class: 'phase' },
            el('span', { class: 'phase-label' }, c.stop != null ? `● Stopped ${fmtTime(c.stop)}` : '● Stopped'),
            el('div', null, stopBlock))),
        el('span', { class: 'dur' }, dur));
    })
    : [el('li', null, el('span', { class: 'when' }, '—'), el('div', { class: 'meta' }, 'No compressor cycles recorded in the last 24 h yet.'), el('span'))];

  // The running duration ticks every minute; only flash when a cycle or cause actually changes.
  const sig = JSON.stringify([recent.map((r) => [r.c.start, r.c.stop, r.starts, r.stops]), f > 0, defrosts.map((d) => [d.start, d.ongoing ? 0 : d.end, d.maxDelta])]);
  const list = $('stopsList');
  const tick = String(Math.floor(Date.now() / 60000));
  if (list.dataset.sig === sig && list.dataset.tick !== tick) list.dataset.sig = '';
  const quiet = list.dataset.sig === '';
  setContent(list, items, sig);
  if (quiet) list.classList.remove('flash');
  list.dataset.tick = tick;
}

function renderHistoryTable(samples, series) {
  const table = $('historyTable');
  if (!table.closest('details').open) return;
  // Newest first, thinned to at most 120 rows
  const stepN = Math.max(1, Math.ceil(samples.length / 120));
  const rows = [];
  for (let i = samples.length - 1; i >= 0; i -= stepN) {
    const p = samples[i];
    const f = freqValue(p);
    rows.push(el('tr', null,
      el('td', null, fmtDateTime(p.t)),
      series.map((s) => {
        const val = seriesValue(s, p.v[s.key]);
        return el('td', { class: 'num' }, val == null ? '—' : val.toFixed(1));
      }),
      el('td', { class: 'num' }, f == null ? '—' : String(f)),
      el('td', { class: 'num' }, p.v[`i${PUMP_I_FLAG}`] == null ? '—' : p.v[`i${PUMP_I_FLAG}`] === 1 ? 'On' : 'Off')));
  }
  const head = el('tr', null,
    el('th', null, 'Time'),
    series.map((s) => el('th', { class: 'num' }, `${s.label} (°C)`)),
    el('th', { class: 'num' }, 'Compressor (Hz)'),
    el('th', { class: 'num' }, 'PUMP_i (likely)'));
  table.replaceChildren(el('thead', null, head), el('tbody', null, rows));
}

// ---------- editing ----------

let editing = null; // { name, s, value }

function decimalsOf(step) {
  return step < 1 ? (String(step).split('.')[1] || '').length : 0;
}

function openEditor(name) {
  const s = state && state.settings && state.settings[name];
  if (!s || !isWritable(name)) return;
  editing = { name, s };

  $('editTitle').textContent = paramLabel(name);
  $('editSub').textContent = `${name} · currently ${fmtParam(name, s.value)}`;
  $('editError').textContent = '';

  const isMode = /WorkState$/.test(name);
  $('editNumber').hidden = isMode;
  $('editSelect').hidden = !isMode;
  if (isMode) {
    const opts = [];
    for (let v = s.min; v <= s.max; v++) opts.push(el('option', { value: v }, WORK_STATE[v] ? `${WORK_STATE[v]} (${v})` : String(v)));
    $('editSelect').replaceChildren(...opts);
    $('editSelect').value = String(s.value);
    $('editHint').textContent = 'Mode names follow the ecoMAX panel convention; the number is what the controller stores.';
  } else {
    const input = $('editValue');
    input.min = s.min;
    input.max = s.max;
    input.step = s.step;
    input.value = Number(s.value).toFixed(decimalsOf(s.step));
    $('editUnit').textContent = paramUnit(name);
    $('editHint').textContent = `Allowed ${s.min} to ${s.max}${paramUnit(name) ? ` ${paramUnit(name)}` : ''}, in steps of ${s.step}.`;
  }

  showEditView('input');
  $('editDialog').showModal();
  (isMode ? $('editSelect') : $('editValue')).focus();
}

function showEditView(view) {
  $('editInputView').hidden = view !== 'input';
  $('editConfirmView').hidden = view !== 'confirm';
  $('editResultView').hidden = view !== 'result';
}

function readEditorValue() {
  const { name, s } = editing;
  const raw = /WorkState$/.test(name) ? $('editSelect').value : $('editValue').value;
  const v = Number(String(raw).replace(',', '.'));
  if (raw === '' || !Number.isFinite(v)) return { error: 'Enter a number.' };
  if (v < s.min || v > s.max) return { error: `Must be between ${s.min} and ${s.max}.` };
  const n = v / s.step;
  if (Math.abs(n - Math.round(n)) > 1e-6) return { error: `Use steps of ${s.step}.` };
  if (Math.abs(v - s.value) < 1e-9) return { error: 'That is already the current value.' };
  return { value: +v.toFixed(decimalsOf(s.step)) };
}

function stepEditor(dir) {
  const { s } = editing;
  const input = $('editValue');
  const cur = Number(input.value);
  const next = Math.min(s.max, Math.max(s.min, (Number.isFinite(cur) ? cur : s.value) + dir * s.step));
  input.value = next.toFixed(decimalsOf(s.step));
  $('editError').textContent = '';
}

function reviewEdit(ev) {
  ev.preventDefault();
  const r = readEditorValue();
  if (r.error) { $('editError').textContent = r.error; return; }
  editing.value = r.value;
  const { name, s } = editing;
  $('editConfirmText').textContent = `Change ${paramLabel(name).toLowerCase()} from ${fmtParam(name, s.value)} to ${fmtParam(name, r.value)}?`;
  showEditView('confirm');
  $('editConfirm').focus();
}

async function applyEdit() {
  const { name, value } = editing;
  const btn = $('editConfirm');
  btn.disabled = true;
  $('editBack').disabled = true;
  btn.textContent = 'Saving…';

  const result = $('editResult');
  try {
    const res = await fetch('/api/param', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, value }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (data.confirmed) {
      result.className = 'result ok';
      result.textContent = `Saved. The controller now reports ${fmtParam(name, data.value)}.`;
    } else {
      result.className = 'result bad';
      result.textContent = `The controller accepted the request but still reports ${fmtParam(name, data.value)}. It may be locked by the current mode, or this setting may need to be changed on the panel.`;
    }
  } catch (e) {
    result.className = 'result bad';
    result.textContent = `Not saved: ${e.message}`;
  } finally {
    btn.disabled = false;
    $('editBack').disabled = false;
    btn.textContent = 'Apply change';
  }
  showEditView('result');
  $('editDone').focus();
}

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

async function loadSnapshots() {
  try {
    const list = await api('/api/snapshots');
    const rows = list.map((s) => el('tr', null,
      el('td', null, fmtDateTime(s.t)),
      el('td', null, s.note || el('span', { class: 'meta' }, '—')),
      el('td', { class: 'num' }, `${s.count} settings`),
      el('td', null,
        el('button', { type: 'button', class: 'btn small', 'data-snap': s.id }, 'Compare'), ' ',
        el('a', { class: 'btn small', href: `/api/snapshots/${s.id}`, download: `econet-${s.id}.json` }, 'Download'))));
    $('snapList').replaceChildren(rows.length
      ? el('tbody', null, rows)
      : el('tbody', null, el('tr', null, el('td', { class: 'meta' }, 'No snapshots saved yet.'))));
  } catch (e) {
    $('snapMsg').textContent = `Could not list snapshots: ${e.message}`;
  }
}

async function saveSnapshot(ev) {
  ev.preventDefault();
  $('snapSave').disabled = true;
  try {
    const s = await api('/api/snapshots', { note: $('snapNote').value.trim() });
    $('snapMsg').textContent = `Saved ${s.count} settings at ${fmtDateTime(s.t)}.`;
    $('snapNote').value = '';
    loadSnapshots();
  } catch (e) {
    $('snapMsg').textContent = `Not saved: ${e.message}`;
  } finally {
    $('snapSave').disabled = false;
  }
}

async function compareSnapshot(id) {
  try {
    snapOpen = await api(`/api/snapshots/${id}`);
  } catch (e) {
    $('snapMsg').textContent = `Could not open snapshot: ${e.message}`;
    return;
  }
  $('snapResult').textContent = '';
  $('snapCompare').hidden = false;
  renderSnapDiff();
  $('snapCompare').scrollIntoView({ block: 'nearest' });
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
  const diffs = snapDiffs();
  const label = snapOpen.note ? `${fmtDateTime(snapOpen.t)} · ${snapOpen.note}` : fmtDateTime(snapOpen.t);
  $('snapCompareTitle').textContent = diffs.length
    ? `${diffs.length} difference${diffs.length === 1 ? '' : 's'} from snapshot ${label}`
    : `Controller matches snapshot ${label}`;
  const head = el('tr', null, el('th', null, ''), el('th', null, 'Parameter'), el('th', { class: 'num' }, 'Saved'), el('th', { class: 'num' }, 'Now'));
  const rows = diffs.map((d) => {
    const label = paramLabel(d.name);
    const box = el('input', { type: 'checkbox', 'data-restore': d.name, 'aria-label': `Restore ${label}` });
    if (d.restorable) box.checked = true; else box.disabled = true;
    return el('tr', null,
      el('td', null, box),
      el('td', null, label !== d.name ? [label, el('div', { class: 'meta' }, d.name)] : d.name,
        d.restorable ? null : el('div', { class: 'meta' }, d.saved && d.now ? 'read-only' : d.saved ? 'not on controller now' : 'not in snapshot')),
      el('td', { class: 'num' }, d.saved ? fmtParam(d.name, d.saved.value) : '—'),
      el('td', { class: 'num' }, d.now ? fmtParam(d.name, d.now.value) : '—'));
  });
  $('snapDiff').replaceChildren(el('thead', null, head), el('tbody', null, rows));
  $('snapRestore').hidden = !diffs.some((d) => d.restorable);
}

async function restoreSnapshot() {
  const names = [...document.querySelectorAll('[data-restore]:checked')].map((b) => b.dataset.restore);
  if (!names.length) { $('snapResult').textContent = 'Select at least one setting.'; return; }
  if (!confirm(`Send ${names.length} saved value${names.length === 1 ? '' : 's'} to the heat pump controller? They take effect immediately.`)) return;
  const btn = $('snapRestore');
  btn.disabled = true;
  btn.textContent = 'Restoring…';
  const out = $('snapResult');
  out.className = 'result';
  out.textContent = `Writing ${names.length} setting(s), a few seconds each…`;
  try {
    const results = await api('/api/snapshots/restore', { id: snapOpen.id, names });
    const bad = results.filter((r) => r.error || !r.confirmed);
    out.className = bad.length ? 'result bad' : 'result ok';
    out.textContent = [
      `${results.length - bad.length} of ${results.length} restored.`,
      ...bad.map((r) => `${paramLabel(r.name)}: ${r.error || `controller still reports ${fmtParam(r.name, r.value)}`}`),
    ].join('\n');
  } catch (e) {
    out.className = 'result bad';
    out.textContent = `Restore failed: ${e.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Restore selected';
  }
  const msg = out.textContent;
  renderSnapDiff();
  out.textContent = msg;
}

// ---------- range control ----------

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

function writePref(key, value) {
  try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
}

function setRange(h) {
  rangeHours = h;
  writePref(RANGE_KEY, String(h));
  for (const b of document.querySelectorAll('[data-range]')) b.setAttribute('aria-pressed', String(Number(b.dataset.range) === h));
  hideTooltip();
  renderChart();
}

// ---------- live connection ----------

function pulse() {
  const box = $('status');
  box.classList.remove('pulse');
  void box.offsetWidth;
  box.classList.add('pulse');
}

function connect() {
  const es = new EventSource('/events');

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

  es.addEventListener('sample', (ev) => {
    const sample = JSON.parse(ev.data);
    if (history.length && sample.t <= history[history.length - 1].t) return;
    history.push(sample);
    const cutoff = Date.now() - 24 * 3600000;
    while (history.length && history[0].t < cutoff) history.shift();
    renderChart();
  });

  es.onerror = () => {
    $('status').dataset.state = 'offline';
    $('statusText').textContent = 'Dashboard server not reachable';
  };
}

async function init() {
  for (const b of document.querySelectorAll('[data-range]')) b.addEventListener('click', () => setRange(Number(b.dataset.range)));
  $('alarmsMore').addEventListener('click', () => { showAllAlarms = !showAllAlarms; renderAlarms(); });
  $('settingsFilter').addEventListener('input', () => state && renderSettings());
  $('liveFilter').addEventListener('input', renderLiveTable);
  $('liveDetails').addEventListener('toggle', renderLiveTable);
  document.querySelector('.table-view').addEventListener('toggle', () => renderChart());

  document.addEventListener('click', (ev) => {
    const target = ev.target.closest('[data-edit]');
    if (target) openEditor(target.dataset.edit);
  });
  $('editForm').addEventListener('submit', reviewEdit);
  $('editBack').addEventListener('click', () => showEditView('input'));
  $('editConfirm').addEventListener('click', applyEdit);
  for (const b of document.querySelectorAll('#editDialog [data-close]')) b.addEventListener('click', () => $('editDialog').close());
  for (const b of document.querySelectorAll('.step-btn')) b.addEventListener('click', () => stepEditor(Number(b.dataset.step)));
  $('editValue').addEventListener('input', () => { $('editError').textContent = ''; });

  $('snapForm').addEventListener('submit', saveSnapshot);
  $('snapList').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-snap]');
    if (b) compareSnapshot(b.dataset.snap);
  });
  $('snapRestore').addEventListener('click', restoreSnapshot);
  $('snapClose').addEventListener('click', () => { $('snapCompare').hidden = true; snapOpen = null; });
  loadSnapshots();

  $('limitSeg').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-limit]');
    if (!b) return;
    limitKey = b.dataset.limit;
    writePref(LIMITS_PREF, limitKey);
    renderChart();
  });

  const chart = $('charts');
  chart.addEventListener('keydown', (ev) => {
    if (!charts || !['ArrowLeft', 'ArrowRight'].includes(ev.key)) return;
    ev.preventDefault();
    const n = charts.frame.samples.length;
    const cur = hoverIndex == null ? n - 1 : hoverIndex + (ev.key === 'ArrowLeft' ? -1 : 1);
    showAt(Math.max(0, Math.min(n - 1, cur)));
  });
  chart.addEventListener('blur', hideTooltip);
  new ResizeObserver(() => renderChart()).observe(chart);
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => renderChart());

  setRange(rangeHours);
  try {
    history = await (await fetch('/api/history')).json();
  } catch { /* history is a nice-to-have; live data still flows */ }
  renderChart();
  connect();

  // Keep "x s ago" labels fresh between pushes
  setInterval(() => { if (state) { renderStatus(); } }, 1000);
}

init();
