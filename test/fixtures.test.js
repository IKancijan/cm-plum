// Checks against real recordings from the controller (test/fixtures/, see scripts/capture.js).
// Each check needs its fixture file; until it's captured the check reports as skipped, never passed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const M = require('../lib/model');

const FIX = path.join(__dirname, 'fixtures');
const load = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8'));
const has = (f) => fs.existsSync(path.join(FIX, f));

test('editParams capture parses into settings and live values', { skip: !has('api/editParams.json') && 'test/fixtures/api/editParams.json not captured yet' }, () => {
  const { settings, live } = M.parseEditParams(load('api/editParams.json'));
  assert.ok(Object.keys(settings).length > 0);
  for (const s of Object.values(settings)) assert.ok(s.step > 0);
  assert.ok(live[M.LIVE.PUMP_I] && ['on', 'off'].includes(live[M.LIVE.PUMP_I].v), 'PUMP_i is on/off');
  assert.ok(live[M.LIVE.VALVE] && [0, 1].includes(live[M.LIVE.VALVE].v), 'valve is 0/1');
});

test('regParams capture has the readings the model uses', { skip: !has('api/regParams.json') && 'test/fixtures/api/regParams.json not captured yet' }, () => {
  const { values } = M.parseRegParams(load('api/regParams.json'));
  for (const k of ['MODOperatingfrequency', 'MODwaterinlettemp', 'MODwateroutlettemp']) assert.equal(typeof values[k], 'number', k);
});

// expected.json lists the defrosts confirmed by looking at the recording, e.g.
// { "defrosts": [{ "start": "2026-11-24T18:12:30+01:00" }, ...], "window": { "from": "...", "to": "..." } }
test('recorded evening: every confirmed defrost is found, and nothing else', { skip: !(has('logs/history.json') && has('logs/expected.json')) && 'test/fixtures/logs/history.json and expected.json not captured yet' }, () => {
  const samples = load('logs/history.json');
  const expected = load('logs/expected.json');
  const from = expected.window ? Date.parse(expected.window.from) : -Infinity;
  const to = expected.window ? Date.parse(expected.window.to) : Infinity;
  const found = M.findDefrosts(samples).filter((d) => d.end >= from && d.start <= to);
  assert.equal(found.length, expected.defrosts.length);
  expected.defrosts.forEach((e, k) => assert.ok(Math.abs(found[k].start - Date.parse(e.start)) <= 60000, `defrost ${k + 1} starts near ${e.start}`));
  const a = M.analyze(samples, {});
  assert.equal(a.cycles.reduce((n, c) => n + c.defrosts.length, 0) + a.unattached.length, a.defrosts.length);
});
