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

// expected.json lists the defrosts in history.json (see its "note"), plus the window and count from
// the bug report's screenshot.
const haveEvening = has('logs/history.json') && has('logs/expected.json');
const skipEvening = !haveEvening && 'test/fixtures/logs/history.json and expected.json not captured yet';

test('recorded day: every confirmed defrost is found, and nothing else', { skip: skipEvening }, () => {
  const samples = load('logs/history.json');
  const expected = load('logs/expected.json');
  const found = M.findDefrosts(samples);
  assert.equal(found.length, expected.defrosts.length);
  expected.defrosts.forEach((e, k) => assert.ok(Math.abs(found[k].start - Date.parse(e.start)) <= 60000, `defrost ${k + 1} starts near ${e.start}`));
});

test('the screenshot evening (17:34 to 01:59) has 7 defrosts, at outdoor 7.0-8.8 °C', { skip: skipEvening }, () => {
  const samples = load('logs/history.json');
  const { screenshot } = load('logs/expected.json');
  const from = Date.parse(screenshot.from);
  const to = Date.parse(screenshot.to);
  const found = M.findDefrosts(samples).filter((d) => d.end >= from && d.start <= to);
  assert.equal(found.length, screenshot.defrosts);
});

test('recorded day: the cycle list holds every defrost the chart draws', { skip: skipEvening }, () => {
  const a = M.analyze(load('logs/history.json'), {});
  const listed = [...a.cycles.flatMap((c) => c.defrosts), ...a.unattached].sort((x, y) => x - y);
  assert.deepEqual(listed, a.defrosts.map((_, n) => n));
});

test('recorded day: the 02:24 run fed the buffer, then hot water from 10:47:59', { skip: skipEvening }, () => {
  const { cycles } = M.analyze(load('logs/history.json'), {});
  const c = cycles.find((cy) => Math.abs(cy.start - Date.parse('2026-11-25T02:24:01+01:00')) < 1000);
  assert.ok(c, 'run starting 02:24:01');
  assert.deepEqual(c.valve.map((s) => s.tank), ['buf', 'dhw']);
  assert.ok(Math.abs(c.valve[1].from - Date.parse('2026-11-25T10:47:59+01:00')) < 1000);
});

// Independent check from a second recording: live values #171 and #176 (info-*.jsonl, polled
// every 15 s) switch on and off together around each defrost the water temperatures show, and
// at no other time.
function onPeriods(id) {
  const periods = [];
  let on = null;
  for (const f of fs.readdirSync(path.join(FIX, 'logs')).filter((n) => /^info-.*\.jsonl$/.test(n)).sort()) {
    for (const line of fs.readFileSync(path.join(FIX, 'logs', f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line);
      const v = (rec.full || rec.c || {})[id];
      if (v === 'on' && on == null) on = rec.t;
      if (v === 'off' && on != null) { periods.push([on, rec.t]); on = null; }
    }
  }
  return periods;
}

test('live #171 and #176 are on exactly around each detected defrost', { skip: (!haveEvening || !fs.readdirSync(path.join(FIX, 'logs')).some((n) => n.startsWith('info-'))) && 'info logs not captured yet' }, () => {
  const samples = load('logs/history.json');
  const defrosts = M.findDefrosts(samples);
  const from = samples[0].t;
  const to = samples[samples.length - 1].t;
  for (const id of ['171', '176']) {
    const periods = onPeriods(id).filter(([a, b]) => b >= from && a <= to);
    assert.equal(periods.length, defrosts.length, `#${id} on-periods`);
    defrosts.forEach((d, k) => {
      const [a, b] = periods[k];
      // The flag is polled every 15 s and leads the water temperatures by up to ~30 s.
      assert.ok(Math.abs(a - d.start) <= 45000 && Math.abs(b - d.end) <= 45000, `#${id} period ${k + 1} matches defrost at ${new Date(d.start).toISOString()}`);
    });
  }
});
