#!/usr/bin/env node
// Copies what the dashboard has already recorded into test fixtures. It never contacts the
// controller: the raw API answers come from the running dashboard server (/api/raw holds the last
// regParams, sysParams and editParams it polled anyway), and the recordings from DATA_DIR.
//
//   node scripts/capture.js                     (dashboard on http://127.0.0.1:8080)
//   DASHBOARD=http://127.0.0.1:8080 node scripts/capture.js
//
// Writes test/fixtures/api/<endpoint>.json and copies data/history.json plus the daily info-/reg-
// logs to test/fixtures/logs/. The controller's uid, Wi-Fi name, IP and cloud address are replaced
// with "REDACTED" everywhere before anything is written.

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'test', 'fixtures');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const DASHBOARD = process.env.DASHBOARD || `http://127.0.0.1:${process.env.PORT || 8080}`;
const SECRET_FIELDS = ['uid', 'ssid', 'wlan0', 'ecosrvAddr', 'controllerID', 'key', 'password'];

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, { timeout: 10000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`${url}: HTTP ${res.statusCode} (is the dashboard up to date and running?)`));
        try { resolve(JSON.parse(body)); } catch { reject(new Error(`${url}: invalid JSON`)); }
      });
    }).on('error', (e) => reject(new Error(`${url}: ${e.message} (is the dashboard running?)`)));
  });
}

function redactFields(value) {
  if (Array.isArray(value)) return value.map(redactFields);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_FIELDS.includes(k) ? 'REDACTED' : redactFields(v)]));
  }
  return value;
}

function redactText(text, secrets) {
  let out = text;
  for (const s of secrets) if (s && String(s).length >= 4) out = out.split(String(s)).join('REDACTED');
  return out;
}

async function main() {
  const raw = await getJson(`${DASHBOARD}/api/raw`);
  const sys = raw.sysParams && raw.sysParams.body;
  const secrets = sys ? SECRET_FIELDS.map((k) => sys[k]).filter(Boolean) : [];

  fs.mkdirSync(path.join(OUT, 'api'), { recursive: true });
  for (const [name, { t, body }] of Object.entries(raw)) {
    const text = redactText(JSON.stringify(redactFields(body), null, 1), secrets);
    fs.writeFileSync(path.join(OUT, 'api', `${name}.json`), text);
    console.log(`${name}: saved (as polled at ${new Date(t).toLocaleTimeString()})`);
  }
  if (!Object.keys(raw).length) console.log('The dashboard has no controller answers yet; only recordings copied.');

  fs.mkdirSync(path.join(OUT, 'logs'), { recursive: true });
  let copied = 0;
  for (const f of fs.existsSync(DATA_DIR) ? fs.readdirSync(DATA_DIR) : []) {
    if (f === 'history.json' || /^(info|reg)-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) {
      fs.writeFileSync(path.join(OUT, 'logs', f), redactText(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'), secrets));
      copied++;
    }
  }
  console.log(`copied ${copied} recording file(s) from ${DATA_DIR} to test/fixtures/logs`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
