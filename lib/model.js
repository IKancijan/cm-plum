// The dashboard's data model: parses what the ecoNET-300 API returns and derives every event the
// page shows (compressor runs, defrosts, limit crossings, which tank a run heated) from recorded
// samples. The server and the browser load this same file, so the chart, the cycle list and the
// summary can't disagree. Pure functions only: no DOM, no clock, no globals.
//
// Rule for this file: everything here is either a value the controller reports, or a comparison
// of reported values against reported settings. Meanings for unnamed values are only used once
// they've been confirmed against the controller panel (see LIVE).

(function (root, factory) {
  const M = factory();
  if (typeof module === 'object' && module.exports) module.exports = M;
  else root.Model = M;
}(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  const GAP_MS = 5 * 60000; // samples further apart than this are a recording gap

  // ---------- API parsing ----------

  // Live values recorded in history, named by what has been confirmed against the panel.
  const LIVE = {
    PUMP_I: 212,      // PUMP_i water pump, on/off (checked against the panel)
    VALVE: 35,        // 3-way valve: 1 buffer, 0 hot water (checked against the panel both ways)
    HP_TARGET: 33,    // heat pump "Preset temperature" (matched the panel)
    // Circuit 2 calculated flow temperature (matched the panel). On 24–25 Nov it followed the
    // outdoor temperature at −0.348 °C/°C (r = −0.92) with curve 0.3 and shift +9.
    C2_TARGET: 62,
  };
  const FREQ_KEY = 'MODOperatingfrequency';
  const HP_HYST = 'MODdT1SH'; // "6. Heating hysteresis", installer menu 1.2

  // regParams keys and settings copied into every history sample.
  const HISTORY_KEYS = [
    'TempWthr', 'TempCWU', 'TempBuforDown', 'TempBuforUp',
    'MODwateroutlettemp', 'MODwaterinlettemp', FREQ_KEY,
    'MODONOFF',
    'Circuit1CurrentTemp', 'TempCircuit2', 'TempCircuit3',
    'Circuit1thermostat', 'Circuit2thermostatTemp', 'Circuit3thermostatTemp',
  ];
  const HISTORY_SETTINGS = [
    'HDWTSetPoint', 'HDWTSetPointDownHist', 'BuforsetPoint', 'BuforSetTempDownHist',
    'Circuit2MinSetTempFloor', 'Circuit2MaxSetTempFloor',
    'Circuit3MinSetTemp', 'Circuit3MaxSetTemp',
    HP_HYST,
    // Heating curve settings, so each hour can be grouped by the settings in force.
    'Circuit2CurveFloor', 'Circuit2Curveshift', 'Circuit2BaseTemp',
    'Circuit2ComfortTemp', 'Circuit2EcoTemp', 'Circuit2WorkState',
  ];
  // Unnamed live values kept in history as i<id>. Only the LIVE ones above have a known meaning;
  // the rest are recorded so their meaning can be checked against the data later. #171 and #176
  // switched on and off with every defrost in the 24–25 Nov recording and at no other time.
  const HISTORY_LIVE = [51, 62, 142, 144, 145, 146, 164, 64, 184, 185, 191, 212, 22, 33, 13, 35, 171, 176];

  // sysParams fields kept; anything else (and these, for the parts that are secret) stays out.
  const SYS_FIELDS = [
    'controllerID', 'uid', 'softVer', 'moduleASoftVer', 'modulePanelSoftVer', 'ecosrvAddr',
    'routerType', 'ssid', 'signal', 'quality', 'wlan0', 'protocolType', 'regRefresh',
  ];

  function parseRegParams(reg) {
    return {
      values: (reg && reg.curr) || {},
      versions: { settings: reg && reg.settingsVer, editable: reg && reg.editableParamsVer },
    };
  }

  function parseSysParams(sys) {
    const info = {};
    for (const k of SYS_FIELDS) info[k] = sys ? sys[k] : undefined;
    return { info, alarms: sys && Array.isArray(sys.alarms) ? sys.alarms : [] };
  }

  // informationParams entries are [visible, [[value, unit, kind]]]; numbers often arrive as
  // strings like "33.8".
  function parseLiveEntry(entry) {
    const list = Array.isArray(entry) ? entry[1] : entry && entry.value;
    const first = Array.isArray(list) ? list[0] : null;
    if (!Array.isArray(first)) return null;
    const n = typeof first[0] === 'string' && first[0].trim() !== '' ? Number(first[0]) : first[0];
    return { v: Number.isNaN(n) ? first[0] : n, unit: first[1] };
  }

  function parseLive(informationParams) {
    const out = {};
    for (const [id, entry] of Object.entries(informationParams || {})) {
      const parsed = parseLiveEntry(entry);
      if (parsed) out[id] = parsed;
    }
    return out;
  }

  // Only plain numeric settings with a real range may be written. Settings without a range are
  // bitfields, addresses or one-shot actions that must not be driven from a number box.
  function isWritable(s, readOnly) {
    return !readOnly && !!s.editable && typeof s.value === 'number' && s.max > s.min;
  }

  // editableParams entries look like [paramNumber, ?, ?, min, max, step]; only some carry a step.
  function parseEditParams(edit, { readOnly = false } = {}) {
    const steps = {};
    for (const e of Object.values((edit && edit.editableParams) || {})) {
      if (Array.isArray(e) && e.length >= 6 && e[5] > 0) steps[e[0]] = Math.round(e[5] * 1000) / 1000;
    }
    const settings = {};
    for (const [num, p] of Object.entries((edit && edit.data) || {})) {
      if (!p || !p.name) continue;
      if (settings[p.name]) {
        // Same name under two parameter numbers: a write by name would be ambiguous.
        settings[p.name].ambiguous = true;
        settings[p.name].writable = false;
        continue;
      }
      const s = { num: Number(num), value: p.value, min: p.minv, max: p.maxv, unit: p.unit, editable: p.edit, step: steps[num] || 1 };
      s.writable = isWritable(s, readOnly);
      settings[p.name] = s;
    }
    return { settings, live: parseLive(edit && edit.informationParams) };
  }

  // One history sample from the latest regParams values, settings and live values.
  function buildSample(curr, settings, live) {
    const v = {};
    for (const k of HISTORY_KEYS) if (curr && typeof curr[k] === 'number') v[k] = Math.round(curr[k] * 100) / 100;
    for (const k of HISTORY_SETTINGS) {
      const s = settings && settings[k];
      if (s && typeof s.value === 'number') v[k] = s.value;
    }
    for (const id of HISTORY_LIVE) {
      const l = live && live[id];
      if (!l) continue;
      if (typeof l.v === 'number') v[`i${id}`] = l.v;
      else if (l.v === 'on' || l.v === 'off') v[`i${id}`] = l.v === 'on' ? 1 : 0;
    }
    return v;
  }

  // "2024-01-31 12:34:56" in the controller's local time.
  function parseDeviceDate(s) {
    return s ? new Date(String(s).replace(' ', 'T')).getTime() : null;
  }

  // ---------- readings ----------

  // The controller reports 999 for an unplugged sensor and null / "---" for a missing one.
  function reading(v) {
    return typeof v === 'number' && v !== 999 && v > -60 && v < 200 ? v : null;
  }
  // Circuit and room-thermostat channels report 0 when nothing is connected.
  const CIRCUIT_KEYS = new Set(['Circuit1CurrentTemp', 'TempCircuit2', 'TempCircuit3', 'Circuit1thermostat', 'Circuit2thermostatTemp', 'Circuit3thermostatTemp']);
  function valueOf(key, v) {
    const r = reading(v);
    return CIRCUIT_KEYS.has(key) && r === 0 ? null : r;
  }
  const freqValue = (p) => (typeof p.v[FREQ_KEY] === 'number' ? p.v[FREQ_KEY] : null);
  const valveTank = (v) => (v === 0 ? 'dhw' : v === 1 ? 'buf' : null);

  // A named value from a sample, falling back to the current setting when the sample lacks it.
  function getter(p, settings) {
    return (name) => {
      if (typeof p.v[name] === 'number') return p.v[name];
      const s = settings && settings[name];
      return s && typeof s.value === 'number' ? s.value : null;
    };
  }

  // ---------- limits ----------

  const diff = (a, b) => (a != null && b != null ? a - b : null);
  // While the valve feeds hot water the heat pump restarts by the hot water hysteresis, otherwise
  // by its own heating hysteresis.
  const hpHystKey = (g) => (g(`i${LIVE.VALVE}`) === 0 ? 'HDWTSetPointDownHist' : HP_HYST);

  // Lower and upper limits per series, all from controller settings or reported values.
  const LIMITS = {
    TempCWU: {
      name: 'Hot water',
      lower: (g) => diff(g('HDWTSetPoint'), g('HDWTSetPointDownHist')),
      upper: (g) => g('HDWTSetPoint'),
      lowerName: 'Reheat below', upperName: 'Target', lowerPoint: 'reheat point', upperPoint: 'target',
      belowText: 'fell below reheat point', reachedText: 'reached target', fellText: 'fell to reheat point',
    },
    TempBuforDown: {
      name: 'Buffer',
      lower: (g) => diff(g('BuforsetPoint'), g('BuforSetTempDownHist')),
      upper: (g) => g('BuforsetPoint'),
      lowerName: 'Reheat below', upperName: 'Target', lowerPoint: 'reheat point', upperPoint: 'target',
      belowText: 'fell below reheat point', reachedText: 'reached target', fellText: 'fell to reheat point',
    },
    TempCircuit2: {
      name: 'Circuit 2',
      lower: (g) => g('Circuit2MinSetTempFloor'),
      upper: (g) => g('Circuit2MaxSetTempFloor'),
      lowerName: 'Min flow', upperName: 'Max flow', lowerPoint: 'min flow', upperPoint: 'max flow',
      belowText: 'dropped below min flow', reachedText: 'reached max flow', fellText: 'dropped to min flow',
    },
    TempCircuit3: {
      name: 'Circuit 3',
      lower: (g) => g('Circuit3MinSetTemp'),
      upper: (g) => g('Circuit3MaxSetTemp'),
      lowerName: 'Min flow', upperName: 'Max flow', lowerPoint: 'min flow', upperPoint: 'max flow',
      belowText: 'dropped below min flow', reachedText: 'reached max flow', fellText: 'dropped to min flow',
    },
    MODwateroutlettemp: {
      name: 'HP outlet',
      upper: (g) => g(`i${LIVE.HP_TARGET}`),
      lower: (g) => diff(g(`i${LIVE.HP_TARGET}`), g(hpHystKey(g))),
      lowerName: 'Restart below', upperName: 'HP target', lowerPoint: 'restart point', upperPoint: 'target',
      belowText: 'dropped below restart point', reachedText: 'reached target', fellText: 'dropped to restart point',
    },
  };
  // Limits checked when explaining a compressor start or stop.
  const CYCLE_LIMITS = ['TempCWU', 'TempBuforDown', 'TempCircuit2', 'TempCircuit3'];

  // Moments a series crossed its lower limit going down or its upper limit going up.
  function limitEvents(samples, key, def, settings) {
    const events = [];
    let prev = null;
    for (const p of samples) {
      const val = valueOf(key, p.v[key]);
      if (val == null) { prev = null; continue; }
      const g = getter(p, settings);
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

  // ---------- compressor runs ----------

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

  // ---------- why a run started or stopped ----------
  // A limit only counts if the data actually crossed it: the value was on the other side earlier
  // in the same off period (for starts) or run (for stops), and is at the limit just before the
  // edge. Causes are returned as data; the page words them.

  const START_WINDOW_MS = 5 * 60000; // the controller can wait out an anti-cycling delay before starting
  const STOP_WINDOW_MS = 2 * 60000;
  // °C. Absorbs the 0.1 °C rounding and the 5 s gap between samples.
  const NEAR_LIMIT = 0.2;

  function windowBefore(samples, i, ms) {
    const win = [];
    for (let j = i; j >= 0 && samples[j].t >= samples[i].t - ms; j--) win.push(samples[j]);
    return win; // newest first
  }
  const valuesIn = (win, key) => win.map((p) => valueOf(key, p.v[key])).filter((v) => v != null);
  const settingValue = (settings, name) => {
    const s = settings && settings[name];
    return s && typeof s.value === 'number' ? s.value : null;
  };

  function startCauses(samples, i, fromI, { settings, alarms } = {}) {
    const t = samples[i].t;
    const win = windowBefore(samples, i, START_WINDOW_MS);
    const period = samples.slice(fromI, i + 1);
    const g = getter(samples[i], settings);
    const causes = [];

    for (const key of CYCLE_LIMITS) {
      const def = LIMITS[key];
      const vals = valuesIn(win, key);
      const lo = def.lower(g);
      if (!vals.length || lo == null) continue;
      const v = Math.min(...vals);
      if (v <= lo + NEAR_LIMIT && valuesIn(period, key).some((x) => x > lo + NEAR_LIMIT)) {
        causes.push({ type: 'limit', key, text: `${def.name} ${def.fellText}`, value: v, limit: lo, limitName: def.lowerName.toLowerCase() });
      }
    }

    // Outdoor crossings: a reading in the window on one side, the reading at start on the other.
    const out = valuesIn(win, 'TempWthr');
    if (out.length) {
      const now = out[0];
      const summerOff = settingValue(settings, 'SummerOff');
      const hMax = settingValue(settings, 'MODT4hmax');
      const hMin = settingValue(settings, 'MODT4hmin');
      if (summerOff != null && now < summerOff && out.some((v) => v >= summerOff)) {
        causes.push({ type: 'outdoor', text: 'Outdoor dropped below summer-mode off threshold', value: now, limit: summerOff, limitName: 'threshold' });
      }
      if (hMax != null && now < hMax && out.some((v) => v >= hMax)) {
        causes.push({ type: 'outdoor', text: 'Outdoor back inside heating operating range', value: now, limit: hMax, limitName: 'upper limit' });
      }
      if (hMin != null && now > hMin && out.some((v) => v <= hMin)) {
        causes.push({ type: 'outdoor', text: 'Outdoor back inside heating operating range', value: now, limit: hMin, limitName: 'lower limit' });
      }
    }

    for (const a of alarms || []) {
      const to = parseDeviceDate(a.toDate);
      if (to && to >= t - START_WINDOW_MS && to <= t + 60000) causes.push({ type: 'alarm-cleared', code: a.code, at: to });
    }
    return causes;
  }

  function stopCauses(samples, i, fromI, { settings, alarms } = {}) {
    const t = samples[i].t;
    const win = windowBefore(samples, i, STOP_WINDOW_MS);
    const period = samples.slice(fromI, i + 1);
    const g = getter(samples[i], settings);
    const causes = [];

    for (const a of alarms || []) {
      const from = parseDeviceDate(a.fromDate);
      const to = parseDeviceDate(a.toDate);
      if (from && from <= t + 60000 && (!to || to >= t - 60000)) causes.push({ type: 'alarm', code: a.code, from, to });
    }

    for (const key of CYCLE_LIMITS) {
      const def = LIMITS[key];
      const vals = valuesIn(win, key);
      const hi = def.upper(g);
      if (!vals.length || hi == null) continue;
      const v = Math.max(...vals);
      if (v >= hi - NEAR_LIMIT && valuesIn(period, key).some((x) => x < hi - NEAR_LIMIT)) {
        causes.push({ type: 'limit', key, text: `${def.name} ${def.reachedText}`, value: v, limit: hi, limitName: def.upperName.toLowerCase() });
      }
    }

    const out = valuesIn(win, 'TempWthr');
    if (out.length) {
      const outHigh = Math.max(...out);
      const outLow = Math.min(...out);
      const summer = settingValue(settings, 'SummerOn');
      const hMax = settingValue(settings, 'MODT4hmax');
      const hMin = settingValue(settings, 'MODT4hmin');
      if (summer != null && outHigh >= summer) {
        causes.push({ type: 'outdoor', text: 'Outdoor above summer-mode threshold', value: outHigh, limit: summer, limitName: 'threshold' });
      } else if (hMax != null && outHigh >= hMax) {
        causes.push({ type: 'outdoor', text: 'Outdoor above heating operating limit', value: outHigh, limit: hMax, limitName: 'limit' });
      }
      if (hMin != null && outLow <= hMin) {
        causes.push({ type: 'outdoor', text: 'Outdoor below heating operating limit', value: outLow, limit: hMin, limitName: 'limit' });
      }
    }
    return causes;
  }

  // ---------- which tank a run heated ----------
  // Only the valve (#35) says where the heat goes, and it can switch during a run (in the 24–25 Nov
  // recording a 9 h run fed the buffer for 8 h 24 min, then hot water for 44 min). So a run carries
  // the valve's positions over time, not one tank. Stretches without a valve reading have tank null.

  // [{ from, to, tank }] over samples fromI..toI, ending at endT. A missing reading for less than
  // GAP_MS (e.g. one poll after a restart) keeps the previous position.
  function valveSegments(samples, fromI, toI, endT) {
    const segs = [];
    let lastKnown = null;
    for (let i = fromI; i <= toI && i < samples.length; i++) {
      const p = samples[i];
      let tank = valveTank(p.v[`i${LIVE.VALVE}`]);
      if (tank) lastKnown = { tank, t: p.t };
      else if (lastKnown && p.t - lastKnown.t < GAP_MS) tank = lastKnown.tank;
      const cur = segs[segs.length - 1];
      if (cur && cur.tank === tank) continue;
      if (cur) cur.to = p.t;
      segs.push({ from: p.t, to: null, tank });
    }
    if (segs.length) segs[segs.length - 1].to = endT;
    return segs;
  }

  // ---------- defrost ----------
  // No defrost flag has been found in the controller's data yet (DEFROST_FLAG stays null until
  // one is confirmed against the panel). Until then a defrost is what the recorded water
  // temperatures show: the compressor runs while the water leaves the heat pump colder than it
  // came in, i.e. the heat pump is taking heat out of the water.
  // The outdoor temperature is deliberately not used: the weather sensor doesn't see the air at
  // the outdoor coil, and gating on it hid six of seven defrosts on an evening at 7–7.7 °C.
  // Thresholds from test/fixtures/logs (24 h, 24–25 Nov 2026): the 12 defrosts, each also marked by
  // live #171/#176, reached 6–9 °C inlet minus outlet and lasted 95–236 s. The only other stretch with
  // outlet below inlet while running was 8 s at 1 °C. 2 °C separates them on its own (4 °C and up
  // starts losing defrosts) and 60 s is a second, independent margin.
  const DEFROST_FLAG = null;       // history key of a confirmed defrost flag, e.g. 'i171'
  const DEFROST_DELTA = 2;         // °C inlet minus outlet; the controller reports these in whole degrees
  const DEFROST_MIN_MS = 60000;
  const DEFROST_BASIS = DEFROST_FLAG ? `controller flag ${DEFROST_FLAG}` : 'outlet colder than inlet while the compressor runs';

  function isDefrostSample(p) {
    if (DEFROST_FLAG) return p.v[DEFROST_FLAG] === 1;
    const inT = reading(p.v.MODwaterinlettemp);
    const outT = reading(p.v.MODwateroutlettemp);
    return freqValue(p) > 0 && inT != null && outT != null && inT - outT >= DEFROST_DELTA;
  }

  function findDefrosts(samples) {
    const found = [];
    let cur = null;
    const close = (end, ongoing) => {
      if (cur && end - cur.start >= DEFROST_MIN_MS) found.push({ ...cur, end, ongoing: !!ongoing });
      cur = null;
    };
    for (let i = 0; i < samples.length; i++) {
      const p = samples[i];
      if (cur && i > 0 && p.t - samples[i - 1].t > GAP_MS) close(samples[i - 1].t);
      if (!isDefrostSample(p)) { if (cur) close(p.t); continue; }
      if (!cur) cur = { start: p.t, maxDelta: 0, minOutlet: null, maxInlet: null };
      const inT = reading(p.v.MODwaterinlettemp);
      const outT = reading(p.v.MODwateroutlettemp);
      if (inT != null && outT != null) {
        cur.maxDelta = Math.max(cur.maxDelta, inT - outT);
        cur.minOutlet = cur.minOutlet == null ? outT : Math.min(cur.minOutlet, outT);
        cur.maxInlet = cur.maxInlet == null ? inT : Math.max(cur.maxInlet, inT);
      }
    }
    // Still in progress at the last sample: it ends there as far as the data goes.
    if (cur && samples.length) close(samples[samples.length - 1].t, true);
    return found;
  }

  const defrostAt = (defrosts, t) => defrosts.find((d) => t >= d.start && t <= d.end);

  // ---------- everything at once ----------

  // Runs and defrosts over the recorded samples. Every defrost is attached to exactly one run
  // (the first one it overlaps) or listed in `unattached`, so a list built from this shows every
  // defrost the chart shows.
  function analyze(samples, { settings, alarms } = {}) {
    const ctx = { settings, alarms };
    const raw = findCycles(samples);
    const defrosts = findDefrosts(samples);
    const lastT = samples.length ? samples[samples.length - 1].t : null;
    const lastF = samples.length ? freqValue(samples[samples.length - 1]) : null;

    const cycles = raw.map((c, k) => {
      const open = c.stop == null;
      const fromI = k > 0 && raw[k - 1].stopI != null ? raw[k - 1].stopI : 0;
      // A finished run's valve ends at the sample before the stop: the valve moves back as it stops.
      const endI = open ? samples.length - 1 : c.stopI - 1;
      const valve = valveSegments(samples, c.startI, endI, open ? lastT : c.stop);
      const target = valve.length ? valve[valve.length - 1].tank : null; // where the heat goes at the end
      return {
        start: c.start,
        stop: open ? null : c.stop,
        beforeHistory: c.beforeHistory,
        // An open run whose compressor isn't running at the last sample stopped inside a gap.
        running: open && lastF > 0,
        lastT: open ? lastT : null,
        starts: c.beforeHistory ? null : startCauses(samples, c.startI, fromI, ctx),
        stops: open ? null : stopCauses(samples, c.stopI, c.startI, ctx),
        target,
        valve,
        defrosts: [],
      };
    });

    const unattached = [];
    defrosts.forEach((d, n) => {
      const c = cycles.find((cy) => d.start <= (cy.stop != null ? cy.stop : cy.lastT) && d.end >= cy.start);
      d.index = n;
      if (c) c.defrosts.push(n); else unattached.push(n);
    });

    return { cycles, defrosts, unattached, defrostBasis: DEFROST_BASIS, lastT };
  }

  // ---------- heating curve (Circuit 2) ----------
  // The manual shows the heating curve only as a chart, with no formula (HPCU360iCMP manual p.20),
  // and no formula tried fits the recorded target. So the curve view works from measurements:
  // hourly means of outdoor, the controller's calculated flow target (#62), the actual flow and
  // the room, grouped by the settings in force, with a straight-line fit per group.

  const HOUR_MS = 3600000;
  const CURVE_SETTINGS = ['Circuit2CurveFloor', 'Circuit2Curveshift', 'Circuit2BaseTemp', 'Circuit2ComfortTemp', 'Circuit2EcoTemp', 'Circuit2WorkState'];
  const MIN_COVER = 0.5; // an hour needs readings over at least half of it to be used in a fit

  // Hourly records from history samples. Means are time-weighted (each sample counts until the
  // next one, at most GAP_MS), so bursts of 5-second samples don't outweigh quiet stretches.
  // Settings come from the samples; an hour recorded before the samples carried them uses
  // `settings` (the current values) and is marked setFrom: 'current'.
  function hourlySummary(samples, settings, { from = -Infinity, to = Infinity } = {}) {
    const hours = new Map();
    for (let i = 0; i < samples.length; i++) {
      const p = samples[i];
      if (p.t < from || p.t >= to) continue;
      const next = samples[i + 1];
      const w = Math.min(next ? next.t - p.t : 0, GAP_MS);
      if (w <= 0) continue;
      const hs = Math.floor(p.t / HOUR_MS) * HOUR_MS;
      let h = hours.get(hs);
      if (!h) {
        h = { t: hs, covered: 0, sums: {}, weights: {}, run: 0, set: null, setFrom: null };
        hours.set(hs, h);
      }
      h.covered += w;
      const add = (name, v) => {
        if (v == null) return;
        h.sums[name] = (h.sums[name] || 0) + v * w;
        h.weights[name] = (h.weights[name] || 0) + w;
      };
      add('out', valueOf('TempWthr', p.v.TempWthr));
      add('room', valueOf('Circuit2thermostatTemp', p.v.Circuit2thermostatTemp));
      add('flow', valueOf('TempCircuit2', p.v.TempCircuit2));
      const target = p.v[`i${LIVE.C2_TARGET}`];
      add('target', typeof target === 'number' && target > 0 ? target : null);
      if (freqValue(p) > 0) h.run += w;
      // The settings of the hour are the last ones seen in it.
      if (CURVE_SETTINGS.every((k) => typeof p.v[k] === 'number')) {
        h.set = Object.fromEntries(CURVE_SETTINGS.map((k) => [k, p.v[k]]));
        h.setFrom = 'samples';
      }
    }
    const round = (v, d = 2) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);
    return [...hours.values()].sort((a, b) => a.t - b.t).map((h) => {
      const mean = (k) => (h.weights[k] ? round(h.sums[k] / h.weights[k]) : null);
      let set = h.set;
      let setFrom = h.setFrom;
      if (!set && settings && CURVE_SETTINGS.every((k) => settings[k] && typeof settings[k].value === 'number')) {
        set = Object.fromEntries(CURVE_SETTINGS.map((k) => [k, settings[k].value]));
        setFrom = 'current';
      }
      return {
        t: h.t,
        cover: round(h.covered / HOUR_MS),
        out: mean('out'), room: mean('room'), flow: mean('flow'), target: mean('target'),
        run: round(h.covered ? h.run / h.covered : 0),
        set, setFrom,
      };
    });
  }

  // Least-squares line y = a + b x. Returns null with fewer than 2 points or no spread in x.
  function fitLine(points) {
    const pts = points.filter((p) => p && p.x != null && p.y != null);
    const n = pts.length;
    if (n < 2) return null;
    const mx = pts.reduce((s, p) => s + p.x, 0) / n;
    const my = pts.reduce((s, p) => s + p.y, 0) / n;
    let sxx = 0; let sxy = 0; let syy = 0;
    for (const p of pts) { sxx += (p.x - mx) ** 2; sxy += (p.x - mx) * (p.y - my); syy += (p.y - my) ** 2; }
    if (sxx === 0) return null;
    const b = sxy / sxx;
    const a = my - b * mx;
    const rms = Math.sqrt(pts.reduce((s, p) => s + (a + b * p.x - p.y) ** 2, 0) / n);
    return { a, b, r: syy ? sxy / Math.sqrt(sxx * syy) : 0, rms, n, xMin: Math.min(...pts.map((p) => p.x)), xMax: Math.max(...pts.map((p) => p.x)) };
  }

  const settingsKey = (set) => (set ? CURVE_SETTINGS.map((k) => set[k]).join('|') : 'unknown');

  // Consecutive hours with the same settings form a group. A settings change starts a new group,
  // and so does returning to earlier settings, so each stretch keeps its own place in time.
  function curveGroups(hours) {
    const groups = [];
    for (const h of hours) {
      const key = settingsKey(h.set);
      let g = groups[groups.length - 1];
      if (!g || g.key !== key) {
        g = { key, set: h.set, setFrom: h.setFrom, hours: [] };
        groups.push(g);
      }
      if (h.setFrom === 'current') g.setFrom = 'current';
      g.hours.push(h);
    }
    for (const g of groups) {
      const used = g.hours.filter((h) => h.cover >= MIN_COVER);
      g.from = g.hours[0].t;
      g.to = g.hours[g.hours.length - 1].t + HOUR_MS;
      g.fit = { target: fitLine(used.map((h) => ({ x: h.out, y: h.target }))), flow: fitLine(used.map((h) => ({ x: h.out, y: h.flow }))), room: fitLine(used.map((h) => ({ x: h.out, y: h.room }))) };
    }
    return groups;
  }

  // ---------- what-if curve, only when the data proves it ----------
  // From groups whose settings differ only in curve and/or shift, fit how the target line's
  // offset (a) and slope (b) depend on them: b = b0 + b1·curve, a = a0 + a1·curve + a2·shift,
  // keeping only the terms the data can separate. Accepted only if, for every group, the model
  // reproduces that group's hourly targets within MAX_MODEL_RMS. Otherwise `reason` says what's missing.
  const MIN_GROUP_HOURS = 24;
  const MIN_GROUP_SPAN = 3;      // °C of outdoor range a group must cover
  const MAX_MODEL_RMS = 0.5;     // °C

  function solveLinear(rows, ys) {
    // Least squares via normal equations; rows are already reduced to identifiable columns.
    const m = rows[0].length;
    const A = Array.from({ length: m }, () => new Array(m + 1).fill(0));
    rows.forEach((r, i) => { for (let j = 0; j < m; j++) { for (let k = 0; k < m; k++) A[j][k] += r[j] * r[k]; A[j][m] += r[j] * ys[i]; } });
    for (let i = 0; i < m; i++) {
      let piv = i;
      for (let r = i + 1; r < m; r++) if (Math.abs(A[r][i]) > Math.abs(A[piv][i])) piv = r;
      [A[i], A[piv]] = [A[piv], A[i]];
      if (Math.abs(A[i][i]) < 1e-12) return null;
      for (let r = 0; r < m; r++) {
        if (r === i) continue;
        const f = A[r][i] / A[i][i];
        for (let c = i; c <= m; c++) A[r][c] -= f * A[i][c];
      }
    }
    return A.map((r, i) => r[m] / r[i]);
  }

  function deriveCurveModel(groups, current) {
    const usable = groups.filter((g) => g.set && g.setFrom === 'samples' && g.fit.target
      && g.fit.target.n >= MIN_GROUP_HOURS && g.fit.target.xMax - g.fit.target.xMin >= MIN_GROUP_SPAN);
    // Everything except curve and shift must match the current settings.
    const others = CURVE_SETTINGS.filter((k) => k !== 'Circuit2CurveFloor' && k !== 'Circuit2Curveshift');
    const same = usable.filter((g) => !current || others.every((k) => g.set[k] === current[k]));
    const combos = new Map();
    for (const g of same) combos.set(`${g.set.Circuit2CurveFloor}|${g.set.Circuit2Curveshift}`, g);
    if (combos.size < 2) {
      const unrecorded = groups.some((g) => g.setFrom === 'current');
      return {
        ok: false,
        reason: `needs at least two curve/shift settings, each with ${MIN_GROUP_HOURS} h of data over a ${MIN_GROUP_SPAN} °C outdoor range (have ${combos.size})`
          + (unrecorded ? '; hours from before the settings were recorded can\'t be used' : ''),
      };
    }
    const gs = [...combos.values()];
    const curves = new Set(gs.map((g) => g.set.Circuit2CurveFloor));
    const shifts = new Set(gs.map((g) => g.set.Circuit2Curveshift));
    const varyCurve = curves.size > 1;
    const varyShift = shifts.size > 1;
    const aRows = gs.map((g) => [1, ...(varyCurve ? [g.set.Circuit2CurveFloor] : []), ...(varyShift ? [g.set.Circuit2Curveshift] : [])]);
    const bRows = gs.map((g) => [1, ...(varyCurve ? [g.set.Circuit2CurveFloor] : [])]);
    const aCoef = solveLinear(aRows, gs.map((g) => g.fit.target.a));
    const bCoef = solveLinear(bRows, gs.map((g) => g.fit.target.b));
    if (!aCoef || !bCoef) return { ok: false, reason: 'the recorded settings do not separate curve from shift' };
    const line = (curve, shift) => {
      const ar = [1, ...(varyCurve ? [curve] : []), ...(varyShift ? [shift] : [])];
      const br = [1, ...(varyCurve ? [curve] : [])];
      return { a: ar.reduce((s, v, i) => s + v * aCoef[i], 0), b: br.reduce((s, v, i) => s + v * bCoef[i], 0) };
    };
    const check = gs.map((g) => {
      const { a, b } = line(g.set.Circuit2CurveFloor, g.set.Circuit2Curveshift);
      const pts = g.hours.filter((h) => h.cover >= MIN_COVER && h.out != null && h.target != null);
      const rms = Math.sqrt(pts.reduce((s, h) => s + (a + b * h.out - h.target) ** 2, 0) / pts.length);
      return { curve: g.set.Circuit2CurveFloor, shift: g.set.Circuit2Curveshift, rms };
    });
    const worst = Math.max(...check.map((c) => c.rms));
    if (worst > MAX_MODEL_RMS) return { ok: false, reason: `a model from the recorded settings misses one of them by ${worst.toFixed(2)} °C rms (limit ${MAX_MODEL_RMS})`, check };
    return {
      ok: true,
      varies: { curve: varyCurve, shift: varyShift },
      // What-if is only offered for what the data varied; the rest stays at the recorded values.
      curves: [...curves], shifts: [...shifts],
      exact: gs.length === aRows[0].length, // as many settings as unknowns: fits them exactly, no spare check
      check,
      line,
    };
  }

  // ---------- the manual's heating curve chart ----------
  // public/manual-curves.json holds the chart from the HPCU360iCMP manual (p.20), traced by
  // scripts/trace-manual-curves.py: every line is flow = 20 + k * shape(outdoor). This reads one
  // line at one outdoor temperature (linear between traced degrees); null outside the chart.
  function manualCurveFlow(shape, k, out) {
    if (!Array.isArray(shape) || typeof k !== 'number' || typeof out !== 'number') return null;
    for (let i = 0; i < shape.length - 1; i++) {
      const [t1, g1] = shape[i];
      const [t2, g2] = shape[i + 1];
      if ((t1 - out) * (t2 - out) <= 0 && t1 !== t2) return 20 + k * (g1 + ((g2 - g1) * (out - t1)) / (t2 - t1));
    }
    return null;
  }

  return {
    GAP_MS, LIVE, FREQ_KEY, HP_HYST, HISTORY_KEYS, HISTORY_SETTINGS, HISTORY_LIVE, SYS_FIELDS,
    parseRegParams, parseSysParams, parseEditParams, parseLiveEntry, parseLive, isWritable, buildSample, parseDeviceDate,
    reading, valueOf, freqValue, valveTank, getter,
    LIMITS, CYCLE_LIMITS, hpHystKey, limitEvents,
    compressorEdges, findCycles, startCauses, stopCauses, valveSegments,
    DEFROST_FLAG, DEFROST_DELTA, DEFROST_MIN_MS, DEFROST_BASIS, isDefrostSample, findDefrosts, defrostAt,
    analyze,
    HOUR_MS, CURVE_SETTINGS, MIN_COVER, MIN_GROUP_HOURS, MIN_GROUP_SPAN, MAX_MODEL_RMS,
    hourlySummary, fitLine, curveGroups, deriveCurveModel, manualCurveFlow,
  };
}));
