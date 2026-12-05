// Heating curve view: hourly summaries, per-settings groups, line fits and the what-if model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const M = require('../lib/model');

const FIX = path.join(__dirname, 'fixtures');
const has = (f) => fs.existsSync(path.join(FIX, f));
const load = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8'));
const H = M.HOUR_MS;
const T0 = Date.UTC(2026, 11, 1, 0, 0);

const SET = { Circuit2CurveFloor: 0.3, Circuit2Curveshift: 9, Circuit2BaseTemp: 31, Circuit2ComfortTemp: 23, Circuit2EcoTemp: 22.5, Circuit2WorkState: 1 };

// Samples every minute for `hours`, outdoor swinging 0..10 °C, target from `targetOf(out, set)`.
function samples(hours, set, targetOf, { start = T0, room = 22 } = {}) {
  const out = [];
  for (let m = 0; m < hours * 60; m++) {
    const t = start + m * 60000;
    const o = 5 + 5 * Math.sin((2 * Math.PI * m) / (24 * 60));
    out.push({ t, v: { TempWthr: +o.toFixed(2), i62: +targetOf(o, set).toFixed(2), TempCircuit2: +(targetOf(o, set) - 2).toFixed(2), Circuit2thermostatTemp: room, MODOperatingfrequency: 40, ...set } });
  }
  return out;
}
const knownTarget = (o, s) => 20 + s.Circuit2Curveshift * 0.8 + (1 + s.Circuit2CurveFloor) * 0.5 * (20 - o) * 0.6;

test('hourlySummary: time-weighted hourly means, settings taken from the samples', () => {
  const hours = M.hourlySummary(samples(3, SET, () => 30), null);
  assert.equal(hours.length, 3);
  assert.equal(hours[0].t, T0);
  assert.equal(hours[0].target, 30);
  assert.equal(hours[0].flow, 28);
  assert.equal(hours[0].room, 22);
  assert.equal(hours[0].run, 1);
  assert.deepEqual(hours[0].set, SET);
  assert.equal(hours[0].setFrom, 'samples');
});

test('hourlySummary: 999 and 0 room readings are left out', () => {
  const s = samples(1, SET, () => 30);
  s.forEach((p, i) => { if (i % 2) p.v.Circuit2thermostatTemp = 999; else if (i % 3 === 0) p.v.Circuit2thermostatTemp = 0; });
  const [h] = M.hourlySummary(s, null);
  assert.equal(h.room, 22);
});

test('hourlySummary: hours without recorded settings use the current ones, marked as such', () => {
  const s = samples(1, {}, () => 30);
  const settings = Object.fromEntries(Object.entries(SET).map(([k, v]) => [k, { value: v }]));
  const [h] = M.hourlySummary(s, settings);
  assert.equal(h.setFrom, 'current');
  assert.deepEqual(h.set, SET);
});

test('curveGroups: a settings change starts a new group, each with its own fit', () => {
  const a = samples(30, SET, knownTarget);
  const b = samples(30, { ...SET, Circuit2Curveshift: 5 }, knownTarget, { start: T0 + 30 * H });
  const groups = M.curveGroups(M.hourlySummary([...a, ...b], null));
  assert.equal(groups.length, 2);
  assert.equal(groups[0].set.Circuit2Curveshift, 9);
  assert.equal(groups[1].set.Circuit2Curveshift, 5);
  assert.ok(groups[0].fit.target.a > groups[1].fit.target.a, 'lower shift, lower line');
});

test('fitLine recovers a straight line and refuses without spread', () => {
  const f = M.fitLine([0, 1, 2, 3].map((x) => ({ x, y: 2 - 0.5 * x })));
  assert.ok(Math.abs(f.a - 2) < 1e-9 && Math.abs(f.b + 0.5) < 1e-9 && f.rms < 1e-9);
  assert.equal(M.fitLine([{ x: 1, y: 1 }, { x: 1, y: 2 }]), null);
});

test('deriveCurveModel refuses with a single setting', () => {
  const groups = M.curveGroups(M.hourlySummary(samples(30, SET, knownTarget), null));
  const m = M.deriveCurveModel(groups, SET);
  assert.equal(m.ok, false);
  assert.match(m.reason, /at least two curve\/shift settings/);
});

test('deriveCurveModel recovers a known shift effect from two settings and predicts a third', () => {
  const a = samples(30, SET, knownTarget);
  const b = samples(30, { ...SET, Circuit2Curveshift: 4 }, knownTarget, { start: T0 + 30 * H });
  const m = M.deriveCurveModel(M.curveGroups(M.hourlySummary([...a, ...b], null)), { ...SET, Circuit2Curveshift: 4 });
  assert.equal(m.ok, true, m.reason);
  assert.deepEqual(m.varies, { curve: false, shift: true });
  const want = (o) => knownTarget(o, { ...SET, Circuit2Curveshift: 6 });
  const got = m.line(0.3, 6);
  for (const o of [0, 5, 10]) assert.ok(Math.abs(got.a + got.b * o - want(o)) < 0.15, `outdoor ${o}`);
});

test('deriveCurveModel refuses when the model misses a group by more than the limit', () => {
  // Three shifts, but the middle one sits 2 °C off the line through the other two, so no model
  // that is linear in shift can reproduce all three.
  const a = samples(30, SET, knownTarget);
  const b = samples(30, { ...SET, Circuit2Curveshift: 4 }, knownTarget, { start: T0 + 30 * H });
  const c = samples(30, { ...SET, Circuit2Curveshift: 6 }, (o, s) => knownTarget(o, s) + 2, { start: T0 + 60 * H });
  const m = M.deriveCurveModel(M.curveGroups(M.hourlySummary([...a, ...b, ...c], null)), SET);
  assert.equal(m.ok, false);
  assert.match(m.reason, /misses/);
});

test('deriveCurveModel ignores hours whose settings were not recorded', () => {
  const a = samples(30, {}, knownTarget);
  const settings = Object.fromEntries(Object.entries(SET).map(([k, v]) => [k, { value: v }]));
  const m = M.deriveCurveModel(M.curveGroups(M.hourlySummary(a, settings)), SET);
  assert.equal(m.ok, false);
  assert.match(m.reason, /before the settings were recorded/);
});

test('recorded day: #62 follows outdoor at about −0.35 °C per °C', { skip: !has('logs/history.json') && 'history fixture not captured' }, () => {
  const settings = M.parseEditParams(load('api/editParams.json')).settings;
  const groups = M.curveGroups(M.hourlySummary(load('logs/history.json'), settings));
  assert.equal(groups.length, 1);
  const f = groups[0].fit.target;
  assert.ok(Math.abs(f.b - -0.348) <= 0.01, `slope ${f.b}`);
  assert.ok(Math.abs(f.a - 37.4) <= 0.1, `offset ${f.a}`);
  assert.equal(groups[0].setFrom, 'current', 'the fixture day predates recording the curve settings');
  assert.equal(M.deriveCurveModel(groups, groups[0].set).ok, false);
});

// ---------- the manual's chart (public/manual-curves.json) ----------

const manual = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'manual-curves.json'), 'utf8'));

test('manual chart: 17 curves 0.2 to 3.4, all starting at outdoor 20 °C / flow 20 °C', () => {
  assert.deepEqual(manual.curves, [0.2, 0.4, 0.6, 0.8, 1, 1.2, 1.4, 1.6, 1.8, 2, 2.2, 2.4, 2.6, 2.8, 3, 3.2, 3.4]);
  assert.deepEqual(manual.shape[0], [20, 0]);
  for (const k of manual.curves) assert.equal(M.manualCurveFlow(manual.shape, k, 20), 20);
});

test('manual chart: every line rises steadily as it gets colder', () => {
  for (let i = 1; i < manual.shape.length; i++) {
    assert.ok(manual.shape[i][0] < manual.shape[i - 1][0], 'outdoor descending');
    assert.ok(manual.shape[i][1] > manual.shape[i - 1][1], `shape rises at ${manual.shape[i][0]} °C`);
  }
});

test('manual chart: the traced 1.0 line passes through the manual\'s own red example dots', () => {
  assert.equal(manual.check.curve, 1);
  assert.equal(manual.check.points.length, 4);
  for (const [out, flow] of manual.check.points) {
    const got = M.manualCurveFlow(manual.shape, 1, out);
    assert.ok(Math.abs(got - flow) <= 0.5, `at ${out} °C: traced ${got.toFixed(2)}, dot ${flow}`);
  }
});

test('manualCurveFlow is null outside the chart', () => {
  assert.equal(M.manualCurveFlow(manual.shape, 1, 25), null);
  assert.equal(M.manualCurveFlow(manual.shape, 1, -40), null);
  assert.equal(M.manualCurveFlow(null, 1, 0), null);
});

test('recorded day: #62 runs parallel to the manual\'s 0.3 line, as the manual says the shift does', { skip: !has('logs/history.json') && 'history fixture not captured' }, () => {
  // Curve 0.3, shift +9 on 24-25 Nov. "Parallel" means the gap above the manual line is the same
  // on the cold and the warm side of the recorded outdoor range.
  const gaps = load('logs/history.json')
    .filter((p) => typeof p.v.TempWthr === 'number' && p.v.i62 > 0)
    .map((p) => ({ out: p.v.TempWthr, gap: p.v.i62 - M.manualCurveFlow(manual.shape, 0.3, p.v.TempWthr) }));
  const mean = (a) => a.reduce((s, g) => s + g.gap, 0) / a.length;
  const cold = mean(gaps.filter((g) => g.out < 8.5));
  const warm = mean(gaps.filter((g) => g.out > 12));
  assert.ok(Math.abs(cold - warm) < 0.5, `cold ${cold.toFixed(2)} vs warm ${warm.toFixed(2)}`);
  assert.ok(Math.abs(mean(gaps) - 10.2) < 0.3, `mean gap ${mean(gaps).toFixed(2)}`);
});
