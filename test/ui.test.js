// The page draws what lib/model.js derives; it must not detect events itself or show guesses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('public/app.js');
const html = read('public/index.html');

test('no speculative wording in the page', () => {
  for (const [name, text] of [['public/app.js', app], ['public/index.html', html]]) {
    const hits = text.split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => /\b(likely|inferred|probably|usually|presumably|guess)/i.test(l));
    assert.deepEqual(hits, [], `${name} has speculative wording`);
  }
});

test('the page takes runs and defrosts from the model, not its own detection', () => {
  for (const fn of ['findDefrosts', 'findCycles', 'compressorEdges', 'startCauses', 'stopCauses', 'guessTarget', 'heatTarget']) {
    assert.ok(!new RegExp(`function ${fn}\\b`).test(app), `app.js defines ${fn}`);
  }
  assert.match(html, /<script src="\/model\.js"><\/script>\s*<script src="\/app\.js"><\/script>/);
});
