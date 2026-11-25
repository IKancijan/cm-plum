const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../lib/model');
const { T0, MIN, timeline, defrostEvening } = require('./helpers');

test('parseLiveEntry reads numbers sent as strings and keeps on/off text', () => {
  assert.deepEqual(M.parseLiveEntry([1, [['33.8', 1, 0]]]), { v: 33.8, unit: 1 });
  assert.deepEqual(M.parseLiveEntry([1, [['on', 0, 0]]]), { v: 'on', unit: 0 });
  assert.equal(M.parseLiveEntry([1, []]), null);
  assert.equal(M.parseLiveEntry(null), null);
});

test('parseEditParams: range, step, writability and duplicate names', () => {
  const edit = {
    editableParams: { a: [10, 0, 0, 30, 60, 0.5] },
    data: {
      10: { name: 'HDWTSetPoint', value: 50, minv: 30, maxv: 60, unit: 1, edit: true },
      11: { name: 'HDWSETTINGS', value: 3, minv: 0, maxv: 0, unit: 0, edit: true },
      12: { name: 'Twice', value: 1, minv: 0, maxv: 5, edit: true },
      13: { name: 'Twice', value: 2, minv: 0, maxv: 5, edit: true },
    },
    informationParams: { 212: [1, [['on', 0, 0]]], 35: [1, [['1', 0, 0]]] },
  };
  const { settings, live } = M.parseEditParams(edit);
  assert.equal(settings.HDWTSetPoint.step, 0.5);
  assert.equal(settings.HDWTSetPoint.writable, true);
  assert.equal(settings.HDWSETTINGS.writable, false, 'no range: never writable');
  assert.equal(settings.Twice.ambiguous, true);
  assert.equal(settings.Twice.writable, false);
  assert.equal(M.parseEditParams(edit, { readOnly: true }).settings.HDWTSetPoint.writable, false);
  assert.deepEqual(live[35], { v: 1, unit: 0 });
});

test('buildSample records on/off live values as 1/0 and keeps settings with the sample', () => {
  const v = M.buildSample({ TempCWU: 45.123, Unlisted: 3 }, { HDWTSetPoint: { value: 50 } }, { 212: { v: 'on' }, 35: { v: 0 } });
  assert.deepEqual(v, { TempCWU: 45.12, HDWTSetPoint: 50, i212: 1, i35: 0 });
});

test('finds all 7 defrosts of an evening at 7–7.7 °C outdoor (the reported bug)', () => {
  const { samples, defrostAt } = defrostEvening();
  const found = M.findDefrosts(samples);
  assert.equal(found.length, 7);
  found.forEach((d, k) => {
    assert.equal(d.start, defrostAt[k]);
    assert.equal(d.end - d.start, 5 * MIN);
    assert.equal(d.maxDelta, 6);
  });
});

test('defrost detection does not depend on the outdoor sensor', () => {
  for (const temp of [12, -5, 7.7]) {
    const { samples } = defrostEvening({ outdoor: () => temp });
    assert.equal(M.findDefrosts(samples).length, 7, `outdoor ${temp} °C`);
  }
});

test('a short start-up dip is not a defrost', () => {
  const samples = timeline(10, (m) => ({ MODOperatingfrequency: 40, MODwaterinlettemp: 31, MODwateroutlettemp: m >= 2 && m < 2.5 ? 28 : 34 }));
  assert.equal(M.findDefrosts(samples).length, 0);
});

test('outlet below inlet with the compressor off is not a defrost', () => {
  const samples = timeline(10, () => ({ MODOperatingfrequency: 0, MODwaterinlettemp: 31, MODwateroutlettemp: 28 }));
  assert.equal(M.findDefrosts(samples).length, 0);
});

test('a defrost still running at the last sample is marked ongoing and ends at that sample', () => {
  const samples = timeline(10, (m) => ({ MODOperatingfrequency: 50, MODwaterinlettemp: 31, MODwateroutlettemp: m >= 7 ? 26 : 35 }));
  const [d] = M.findDefrosts(samples);
  assert.equal(d.ongoing, true);
  assert.equal(d.end, samples[samples.length - 1].t);
});

test('analyze: every defrost appears in exactly one run or in unattached', () => {
  const { samples } = defrostEvening();
  const a = M.analyze(samples, {});
  const listed = [...a.cycles.flatMap((c) => c.defrosts), ...a.unattached].sort((x, y) => x - y);
  assert.deepEqual(listed, a.defrosts.map((_, n) => n));
  assert.equal(a.defrosts.length, 7);
});

test('analyze: a defrost no run overlaps is returned as unattached', () => {
  // Runs come from compressor edges; a gap swallows the start, so the defrost after it has no run.
  const before = timeline(10, () => ({ MODOperatingfrequency: 0, MODwaterinlettemp: 31, MODwateroutlettemp: 31 }));
  const after = timeline(10, (m) => ({ MODOperatingfrequency: m < 9 ? 40 : 0, MODwaterinlettemp: 31, MODwateroutlettemp: m >= 2 && m < 6 ? 25 : 35 }))
    .map((p) => ({ ...p, t: p.t + 20 * MIN }));
  const a = M.analyze([...before, ...after], {});
  assert.equal(a.defrosts.length, 1);
  assert.deepEqual(a.unattached, [0]);
  assert.equal(a.cycles.length, 0);
});

test('analyze: the heated tank comes only from the valve value', () => {
  const run = (valve) => timeline(30, (m) => ({
    MODOperatingfrequency: m >= 5 && m < 25 ? 40 : 0,
    TempCWU: 40 + (m >= 5 ? 0.3 * (m - 5) : 0), // hot water warming fast
    ...(valve == null ? {} : { i35: valve }),
  }));
  assert.equal(M.analyze(run(null), {}).cycles[0].target, null, 'no valve record: no target, even if hot water warms');
  assert.equal(M.analyze(run(0), {}).cycles[0].target, 'dhw');
  assert.equal(M.analyze(run(1), {}).cycles[0].target, 'buf');
});

test('analyze: a run that switches the valve keeps each position with its times', () => {
  const samples = timeline(60, (m) => ({
    MODOperatingfrequency: m >= 5 && m < 50 ? 40 : 0,
    i35: m < 30 ? 1 : 0,
  }));
  const [c] = M.analyze(samples, {}).cycles;
  assert.deepEqual(c.valve.map((s) => s.tank), ['buf', 'dhw']);
  assert.equal(c.valve[0].from, T0 + 5 * MIN);
  assert.equal(c.valve[1].from, T0 + 30 * MIN);
  assert.equal(c.valve[1].to, c.stop);
  assert.equal(c.target, 'dhw', 'target is the position at the end');
});

test('analyze: one missing valve poll does not split the run', () => {
  const samples = timeline(30, (m) => ({
    MODOperatingfrequency: m >= 5 && m < 25 ? 40 : 0,
    ...(m >= 10 && m < 10.1 ? {} : { i35: 1 }),
  }));
  assert.deepEqual(M.analyze(samples, {}).cycles[0].valve.map((s) => s.tank), ['buf']);
});

test('start cause: hot water crossing its reheat point is reported with the numbers', () => {
  const settings = { HDWTSetPoint: { value: 50 }, HDWTSetPointDownHist: { value: 5 } };
  const samples = timeline(30, (m) => ({
    MODOperatingfrequency: m >= 20 ? 40 : 0,
    TempCWU: m < 20 ? 47 - (m * 2.1) / 20 : 45, // 47 -> 44.9 at the start
  }));
  const [c] = M.analyze(samples, { settings }).cycles;
  assert.equal(c.starts.length, 1);
  assert.equal(c.starts[0].type, 'limit');
  assert.equal(c.starts[0].text, 'Hot water fell to reheat point');
  assert.equal(c.starts[0].limit, 45);
});

test('start cause: no crossing in the data means no cause, not a guess', () => {
  const settings = { HDWTSetPoint: { value: 50 }, HDWTSetPointDownHist: { value: 5 } };
  const samples = timeline(30, (m) => ({ MODOperatingfrequency: m >= 20 ? 40 : 0, TempCWU: 44.9 }));
  const [c] = M.analyze(samples, { settings }).cycles;
  assert.deepEqual(c.starts, []);
});

test('stop cause: an alarm active at the stop is reported', () => {
  const stopAt = T0 + 20 * MIN;
  const iso = (t) => new Date(t - new Date(t).getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ');
  const alarms = [{ code: 7, fromDate: iso(stopAt - 30000), toDate: null }];
  const samples = timeline(30, (m) => ({ MODOperatingfrequency: m >= 5 && m < 20 ? 40 : 0 }));
  const [c] = M.analyze(samples, { alarms }).cycles;
  assert.equal(c.stops[0].type, 'alarm');
  assert.equal(c.stops[0].code, 7);
});

test('limit bands come from settings and reported values', () => {
  const g = M.getter({ v: { i33: 40, i35: 1 } }, { MODdT1SH: { value: 5 }, HDWTSetPointDownHist: { value: 8 } });
  assert.equal(M.LIMITS.MODwateroutlettemp.upper(g), 40);
  assert.equal(M.LIMITS.MODwateroutlettemp.lower(g), 35, 'valve on buffer: heating hysteresis');
  const g2 = M.getter({ v: { i33: 54, i35: 0 } }, { MODdT1SH: { value: 5 }, HDWTSetPointDownHist: { value: 8 } });
  assert.equal(M.LIMITS.MODwateroutlettemp.lower(g2), 46, 'valve on hot water: hot water hysteresis');
});
