// The pages draw what lib/model.js derives; they must not detect events themselves or show guesses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const FILES = ['public/app.js', 'public/index.html', 'public/ui.js', 'public/curve.js', 'public/curve.html'];
const app = read('public/app.js');
const html = read('public/index.html');
const curveHtml = read('public/curve.html');
const curveJs = read('public/curve.js');

test('no speculative wording in the pages', () => {
  for (const name of FILES) {
    const hits = read(name).split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => /\b(likely|inferred|probably|usually|presumably|guess)/i.test(l));
    assert.deepEqual(hits, [], `${name} has speculative wording`);
  }
});

test('the dashboard takes runs and defrosts from the model, not its own detection', () => {
  for (const fn of ['findDefrosts', 'findCycles', 'compressorEdges', 'startCauses', 'stopCauses', 'guessTarget', 'heatTarget']) {
    assert.ok(!new RegExp(`function ${fn}\\b`).test(app), `app.js defines ${fn}`);
  }
  assert.match(html, /<script src="\/model\.js"><\/script>\s*<script src="\/ui\.js"><\/script>\s*<script src="\/app\.js"><\/script>/);
});

test('the heating curve lives on its own page, not in the Trend tab', () => {
  assert.match(curveHtml, /<script src="\/model\.js"><\/script>\s*<script src="\/ui\.js"><\/script>\s*<script src="\/curve\.js"><\/script>/);
  assert.ok(!/curveBlock|curveSvg/.test(html), 'index.html still has curve markup');
  assert.ok(!/function renderCurve\b/.test(app), 'app.js still renders the curve');
  assert.match(app, /href="\/curve"/, 'the Circuit 2 sheet links to /curve');
  assert.match(curveHtml, /id="manualSvg"/, 'the manual\'s chart is on /curve');
  assert.match(curveJs, /\/manual-curves\.json/);
});

test('settings are changed only through the dashboard editor', () => {
  assert.ok(!/\/api\/param/.test(curveJs), 'curve.js writes settings itself');
  assert.match(curveJs, /\/#edit=/);
  assert.match(app, /#edit=/);
});

test('helpers are defined once, in ui.js', () => {
  for (const decl of ['function svgEl', 'function setHTML', 'function niceStep', 'function drawYGrid', 'function fmtParam', 'const esc =', 'const cssVar =']) {
    assert.ok(read('public/ui.js').includes(decl), `ui.js lacks ${decl}`);
    assert.ok(!app.includes(decl) && !curveJs.includes(decl), `${decl} is defined outside ui.js`);
  }
});
