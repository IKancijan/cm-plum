// Runs the real server.js against a fake controller and checks what it sends to browsers:
// gzip where it helps, history slices for the phone's first load, and only allowed endpoints
// on the controller side.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { ALLOWED_ENDPOINTS } = require('../lib/device');

const ROOT = path.join(__dirname, '..');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function freePort() {
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

// Fake controller: answers the three polled endpoints and records every path it is asked for.
function fakeController(seen) {
  const live = (v, unit = 0) => [1, [[String(v), unit, 0]]];
  return http.createServer((req, res) => {
    seen.push(req.url);
    const ep = req.url.replace('/econet/', '').split('?')[0];
    const body = {
      regParams: { settingsVer: 1, editableParamsVer: 1, curr: { TempWthr: 7.7, TempCWU: 39, MODwateroutlettemp: 35, MODwaterinlettemp: 31, MODOperatingfrequency: 40 } },
      sysParams: { controllerID: 'TEST', softVer: '1', alarms: [] },
      editParams: { editableParams: {}, data: { 1: { name: 'HDWTSetPoint', value: 42, minv: 5, maxv: 60, edit: true } }, informationParams: { 212: live('on'), 35: live(1) } },
    }[ep];
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body || { error: 'not found' }));
  });
}

// Plain GET that keeps the raw (possibly gzipped) body and the headers.
function get(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, headers }, (res) => {
      if (res.headers['content-type'] === 'text/event-stream') { resolve({ headers: res.headers }); req.destroy(); return; }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}
function post(port, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'POST', headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(data);
  });
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

const json = (r) => JSON.parse((r.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(r.body) : r.body).toString('utf8'));

test('server: gzip, history slices, deleting hourly stretches, allowed endpoints only', async (t) => {
  const seen = [];
  const controller = fakeController(seen);
  const devicePort = await listen(controller);
  const port = await freePort();

  // Two hours of samples every 5 s, ending a minute ago, so the server keeps them all.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-plum-test-'));
  const end = Date.now() - 60000;
  const history = [];
  for (let t0 = end - 2 * 3600000; t0 <= end; t0 += 5000) history.push({ t: t0, v: { TempWthr: 7.5, MODOperatingfrequency: 40, MODwateroutlettemp: 35, MODwaterinlettemp: 31 } });
  fs.writeFileSync(path.join(dataDir, 'history.json'), JSON.stringify(history));

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, ECONET_HOST: '127.0.0.1', ECONET_PORT: String(devicePort), PORT: String(port), BIND: '127.0.0.1', DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill(); controller.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 10000);
    child.stdout.on('data', (d) => { if (String(d).includes('ecoNET dashboard')) { clearTimeout(timer); resolve(); } });
    child.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });

  // Full history: gzipped when asked for, plain otherwise, same content either way.
  const gz = await get(port, '/api/history', { 'Accept-Encoding': 'gzip, deflate, br' });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(gz.headers.vary, 'Accept-Encoding');
  const full = json(gz);
  assert.ok(full.length >= history.length, 'history served');
  assert.ok(gz.body.length < JSON.stringify(full).length / 5, 'gzip makes it much smaller');
  const plain = await get(port, '/api/history');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.ok(JSON.parse(plain.body).length >= history.length, 'plain JSON has the same history');

  // Slices: from/to split the history into two parts that join back exactly.
  const cut = end - 3600000;
  const recent = json(await get(port, `/api/history?from=${cut}`, { 'Accept-Encoding': 'gzip' }));
  const older = json(await get(port, `/api/history?to=${recent[0].t}`, { 'Accept-Encoding': 'gzip' }));
  assert.ok(recent.every((s) => s.t >= cut));
  assert.ok(older.every((s) => s.t < recent[0].t));
  const joined = [...older, ...recent].filter((s) => s.t <= end);
  assert.deepEqual(joined, history);

  // Static files: scripts gzipped, fonts sent as they are.
  const js = await get(port, '/app.js', { 'Accept-Encoding': 'gzip' });
  assert.equal(js.headers['content-encoding'], 'gzip');
  assert.ok(zlib.gunzipSync(js.body).toString('utf8').includes("'use strict'"));
  const fontName = fs.readdirSync(path.join(ROOT, 'public', 'fonts')).find((f) => f.endsWith('.woff2'));
  if (fontName) {
    const font = await get(port, `/fonts/${fontName}`, { 'Accept-Encoding': 'gzip' });
    assert.equal(font.headers['content-encoding'], undefined, 'woff2 is already compressed');
  }
  const events = await get(port, '/events', { 'Accept-Encoding': 'gzip' });
  assert.equal(events.headers['content-encoding'], undefined, 'the live stream must not be buffered');

  // Deleting a stretch of hourly summaries (the /curve page's Delete).
  // The server wrote the complete hours of the 2 h history to hourly.jsonl at its first sample.
  let hourly = [];
  for (let i = 0; i < 20 && hourly.length < 1; i++) { await sleepMs(500); hourly = json(await get(port, '/api/hourly')); }
  assert.ok(hourly.length >= 1, 'hourly summaries written from the history');
  const range = { from: hourly[0].t, to: hourly[hourly.length - 1].t + 3600000 };
  const refused = await post(port, '/api/hourly/delete', range, { 'Content-Type': 'text/plain' });
  assert.equal(refused.status, 403, 'only trusted JSON posts may delete');
  const del = await post(port, '/api/hourly/delete', range);
  assert.equal(del.status, 200, del.body);
  assert.equal(JSON.parse(del.body).deleted, hourly.length);
  assert.deepEqual(json(await get(port, '/api/hourly')), []);
  const kept = fs.readFileSync(path.join(dataDir, 'hourly-deleted.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(kept.map((h) => h.t), hourly.map((h) => h.t), 'deleted hours are kept for undo');
  assert.match(fs.readFileSync(path.join(dataDir, 'changes.log'), 'utf8'), /hourly: deleted/);
  // The deleted hours are still in the 24 h history; the next polls must not write them again.
  await sleepMs(6000);
  assert.deepEqual(json(await get(port, '/api/hourly')), [], 'deleted hours stay deleted');
  assert.equal((await post(port, '/api/hourly/delete', range)).status, 404, 'nothing left to delete');

  // The server only ever asked the controller for allowed endpoints.
  assert.ok(seen.length > 0, 'the server polled the fake controller');
  for (const u of seen) assert.ok(ALLOWED_ENDPOINTS.includes(u.replace('/econet/', '').split('?')[0]), `unexpected request ${u}`);
});
