#!/usr/bin/env node
// Saves what the controller's API returns, and the dashboard's own recordings, as test fixtures.
//
//   ECONET_HOST=192.168.1.180 ECONET_USER=admin ECONET_PASS=admin node scripts/capture.js
//
// Writes test/fixtures/api/<endpoint>.json (one per endpoint that answered), an index.json with
// the HTTP status of every endpoint tried, and copies data/history.json plus the daily info-/reg-
// logs to test/fixtures/logs/. The controller's uid, Wi-Fi name, IP and cloud address are replaced
// with "REDACTED" everywhere before anything is written.

const fs = require('fs');
const path = require('path');
const { createDevice } = require('../lib/device');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'test', 'fixtures');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const SECRET_FIELDS = ['uid', 'ssid', 'wlan0', 'ecosrvAddr', 'controllerID', 'key', 'password'];

const device = createDevice({
  host: process.env.ECONET_HOST || '192.168.1.180',
  user: process.env.ECONET_USER || 'admin',
  pass: process.env.ECONET_PASS || 'admin',
});

// The endpoints the dashboard uses, then the "rm" ones the ecoNET web UI is known to offer, which
// may carry names, units and enums for the unnamed values. Which of them exist is what we find out.
const BASE = ['regParams', 'regParamsData', 'sysParams', 'editParams'];
const RM = ['rmCurrentDataParams', 'rmParamsNames', 'rmParamsEnums', 'rmParamsDescs', 'rmParamsData', 'rmStructure',
  'rmAlarmsNames', 'rmCurrentDataParamsEdits', 'rmLangs', 'rmParamsUnitsNames'];

function redact(text, secrets) {
  let out = text;
  for (const s of secrets) if (s && String(s).length >= 4) out = out.split(String(s)).join('REDACTED');
  return out;
}

function redactFields(value) {
  if (Array.isArray(value)) return value.map(redactFields);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_FIELDS.includes(k) ? 'REDACTED' : redactFields(v)]));
  }
  return value;
}

async function main() {
  fs.mkdirSync(path.join(OUT, 'api'), { recursive: true });
  const sys = await device.fetchJson('sysParams');
  const secrets = SECRET_FIELDS.map((k) => sys[k]).filter(Boolean);
  const uid = sys.uid;
  const index = {};

  const endpoints = [...BASE.map((e) => [e, e]), ...RM.map((e) => [e, `${e}?uid=${encodeURIComponent(uid)}&lang=en`])];
  for (const [name, url] of endpoints) {
    try {
      const { status, body } = await device.request(url);
      index[name] = { status, bytes: body.length };
      if (status !== 200) { console.log(`${name}: HTTP ${status}`); continue; }
      let json;
      try { json = JSON.parse(body); } catch { index[name].note = 'not JSON'; console.log(`${name}: not JSON`); continue; }
      const clean = redact(JSON.stringify(redactFields(json), null, 1), secrets);
      fs.writeFileSync(path.join(OUT, 'api', `${name}.json`), clean);
      console.log(`${name}: saved (${body.length} bytes)`);
    } catch (e) {
      index[name] = { error: e.message };
      console.log(`${name}: ${e.message}`);
    }
  }
  fs.writeFileSync(path.join(OUT, 'api', 'index.json'), JSON.stringify({ capturedAt: new Date().toISOString(), endpoints: index }, null, 1));

  fs.mkdirSync(path.join(OUT, 'logs'), { recursive: true });
  let copied = 0;
  for (const f of fs.existsSync(DATA_DIR) ? fs.readdirSync(DATA_DIR) : []) {
    if (f === 'history.json' || /^(info|reg)-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) {
      fs.writeFileSync(path.join(OUT, 'logs', f), redact(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'), secrets));
      copied++;
    }
  }
  console.log(`copied ${copied} recording file(s) from ${DATA_DIR} to test/fixtures/logs`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
