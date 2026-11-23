// ecoNET-300 dashboard server.
// Polls the controller, keeps a rolling history, and pushes changes to browsers over
// Server-Sent Events. The only write it performs is POST /api/param -> newParam, limited
// to settings that have a real min..max range (see isWritable).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CONFIG = {
  host: process.env.ECONET_HOST || '192.168.1.180',
  user: process.env.ECONET_USER || 'admin',
  pass: process.env.ECONET_PASS || 'admin',
  port: Number(process.env.PORT) || 8080,
  bind: process.env.BIND || '127.0.0.1',
  regIntervalMs: 5000,          // device advertises regRefresh = 5 s
  sysIntervalMs: 60000,         // alarms, Wi-Fi signal, firmware
  editIntervalMs: 15000,        // settings and the unnamed live values both come from editParams
  requestTimeoutMs: 30000,
  historyHours: 24,
  infoLogDays: 14,
  readOnly: process.env.READONLY === '1',
  // Extra hostnames (besides localhost and IP addresses) allowed to change settings,
  // e.g. "raspberrypi.local,heatpump.lan". Comma-separated, case-insensitive.
  allowedHosts: (process.env.ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
};

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const CHANGES_LOG = path.join(DATA_DIR, 'changes.log');
const SNAPSHOT_DIR = path.join(DATA_DIR, 'snapshots');

// Live values worth charting. Anything else in regParams.curr is still shown on the dashboard.
const HISTORY_KEYS = [
  'TempWthr', 'TempCWU', 'TempBuforDown', 'TempBuforUp',
  'MODwateroutlettemp', 'MODwaterinlettemp', 'MODOperatingfrequency',
  'MODONOFF', // unknown operating-state code; recorded to check whether it flags defrost
  'Circuit1CurrentTemp', 'TempCircuit2', 'TempCircuit3',
  'Circuit1thermostat', 'Circuit2thermostatTemp', 'Circuit3thermostatTemp', // room temperatures
];

// Setpoints recorded alongside readings, so limit lines on the chart stay right after a change.
const HISTORY_SETTINGS = [
  'HDWTSetPoint', 'HDWTSetPointDownHist', 'BuforsetPoint', 'BuforSetTempDownHist',
  'Circuit2MinSetTempFloor', 'Circuit2MaxSetTempFloor',
  'Circuit3MinSetTemp', 'Circuit3MaxSetTemp',
  'MODdT1SH', // heat pump heating hysteresis, the lower edge of the HP outlet band
];

// Unnamed live values (editParams.informationParams) kept in the chart history as i<id>.
// Meanings are inferred from behaviour, except #212, which is PUMP_i (confirmed against the panel).
// #64, #184, #185 and #191 were PUMP_i candidates; still recorded while their meaning is unknown.
// #33 is the heat pump's Preset temperature, the top of the HP outlet limit band (it followed hot
// water target + boost during a hot water run). #22 is likely the buffer's target.
// #13 and #35 flipped when the valve moved to hot water; one of them is the valve status.
const HISTORY_LIVE = [51, 62, 142, 144, 145, 146, 164, 64, 184, 185, 191, 212, 22, 33, 13, 35];

// Secrets and noise that never leave the server.
const SYS_FIELDS = [
  'controllerID', 'uid', 'softVer', 'moduleASoftVer', 'modulePanelSoftVer', 'ecosrvAddr',
  'routerType', 'ssid', 'signal', 'quality', 'wlan0', 'protocolType', 'regRefresh', 'alarms',
];

const state = {
  online: false,
  error: null,
  lastPollAt: null,   // last successful contact with the device
  updatedAt: null,    // last time any value actually changed
  info: null,
  alarms: [],
  values: null,
  settings: null,
  live: null,         // id -> { v, unit, changedAt } from editParams.informationParams
  versions: null,
};

let history = loadHistory();
const clients = new Set();

// ---------- device access ----------

function fetchDevice(endpoint) {
  const auth = Buffer.from(`${CONFIG.user}:${CONFIG.pass}`).toString('base64');
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: CONFIG.host,
      path: `/econet/${endpoint}`,
      headers: { Authorization: `Basic ${auth}` },
      timeout: CONFIG.requestTimeoutMs,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode === 401) return reject(new Error('Device rejected the login (401). Check ECONET_USER / ECONET_PASS.'));
        if (res.statusCode !== 200) return reject(new Error(`${endpoint}: HTTP ${res.statusCode}`));
        try {
          const json = JSON.parse(body);
          if (json && json.error) return reject(new Error(`${endpoint}: ${json.error}`));
          resolve(json);
        } catch (e) {
          reject(new Error(`${endpoint}: invalid JSON`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${endpoint}: device did not answer within ${CONFIG.requestTimeoutMs / 1000} s`)));
    req.on('error', reject);
  });
}

// ---------- polling ----------

async function pollReg() {
  try {
    const reg = await fetchDevice('regParams');
    markOnline();

    const versions = { settings: reg.settingsVer, editable: reg.editableParamsVer };
    const versionsChanged = state.versions &&
      (versions.settings !== state.versions.settings || versions.editable !== state.versions.editable);
    state.versions = versions;

    const valuesChanged = JSON.stringify(reg.curr) !== JSON.stringify(state.values);
    state.values = reg.curr;
    recordSample(reg.curr);

    if (versionsChanged) await pollEdit(false);
    if (valuesChanged || versionsChanged) publishState();
  } catch (e) {
    markOffline(e);
  }
  broadcast('status', statusPayload());
  setTimeout(pollReg, CONFIG.regIntervalMs);
}

async function pollSys(reschedule = true) {
  try {
    const sys = await fetchDevice('sysParams');
    markOnline();
    const info = {};
    for (const k of SYS_FIELDS) if (k !== 'alarms') info[k] = sys[k];
    const alarms = Array.isArray(sys.alarms) ? sys.alarms : [];
    const changed = JSON.stringify([info, alarms]) !== JSON.stringify([state.info, state.alarms]);
    state.info = info;
    state.alarms = alarms;
    if (changed) publishState();
  } catch (e) {
    markOffline(e);
  }
  if (reschedule) setTimeout(pollSys, CONFIG.sysIntervalMs);
}

async function pollEdit(reschedule = true) {
  try {
    const edit = await fetchDevice('editParams');
    markOnline();

    // editableParams entries look like [paramNumber, ?, ?, min, max, step]; only some carry a step.
    const steps = {};
    for (const e of Object.values(edit.editableParams || {})) {
      if (Array.isArray(e) && e.length >= 6 && e[5] > 0) steps[e[0]] = Math.round(e[5] * 1000) / 1000;
    }

    const settings = {};
    for (const [num, p] of Object.entries(edit.data || {})) {
      if (!p || !p.name) continue;
      if (settings[p.name]) {
        // Same name under two parameter numbers: a write by name would be ambiguous.
        settings[p.name].ambiguous = true;
        settings[p.name].writable = false;
        continue;
      }
      const s = {
        num: Number(num), value: p.value, min: p.minv, max: p.maxv, unit: p.unit,
        editable: p.edit, step: steps[num] || 1,
      };
      s.writable = isWritable(s);
      settings[p.name] = s;
    }
    const changed = JSON.stringify(settings) !== JSON.stringify(state.settings);
    state.settings = settings;
    const liveChanged = updateLive(edit.informationParams || {});
    if ((changed || liveChanged) && reschedule) publishState();
  } catch (e) {
    markOffline(e);
  }
  if (reschedule) setTimeout(pollEdit, CONFIG.editIntervalMs);
}

// Entries are [visible, [[value, unit, kind]]]; numbers often arrive as strings like "33.8".
function parseLiveEntry(entry) {
  const list = Array.isArray(entry) ? entry[1] : entry && entry.value;
  const first = Array.isArray(list) ? list[0] : null;
  if (!Array.isArray(first)) return null;
  const n = typeof first[0] === 'string' && first[0].trim() !== '' ? Number(first[0]) : first[0];
  return { v: Number.isNaN(n) ? first[0] : n, unit: first[1] };
}

function updateLive(raw) {
  const now = Date.now();
  const live = {};
  const changes = {};
  for (const [id, entry] of Object.entries(raw)) {
    const parsed = parseLiveEntry(entry);
    if (!parsed) continue;
    const prev = state.live && state.live[id];
    const moved = !prev || prev.v !== parsed.v;
    live[id] = { ...parsed, changedAt: moved ? (prev ? now : null) : prev.changedAt };
    if (moved) changes[id] = parsed.v;
  }
  state.live = live;
  logLive(now, changes);
  return Object.keys(changes).length > 0;
}

// Every live value goes to a daily file: one full snapshot, then only what changed. The chart
// history keeps just a few of them; this log is for working out what the rest mean.
let liveLogDay = null;

function logLive(now, changes) {
  const day = new Date(now).toISOString().slice(0, 10);
  const newDay = day !== liveLogDay;
  if (!newDay && !Object.keys(changes).length) return;
  const line = newDay
    ? { t: now, full: Object.fromEntries(Object.entries(state.live).map(([id, l]) => [id, l.v])) }
    : { t: now, c: changes };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(path.join(DATA_DIR, `info-${day}.jsonl`), `${JSON.stringify(line)}\n`);
    if (newDay) pruneLiveLogs(now);
    liveLogDay = day;
  } catch (e) {
    console.warn(`could not write live value log: ${e.message}`);
  }
}

function pruneLiveLogs(now) {
  const oldest = new Date(now - CONFIG.infoLogDays * 86400000).toISOString().slice(0, 10);
  for (const f of fs.readdirSync(DATA_DIR)) {
    const m = f.match(/^info-(\d{4}-\d{2}-\d{2})\.jsonl$/);
    if (m && m[1] < oldest) fs.unlinkSync(path.join(DATA_DIR, f));
  }
}

// Only plain numeric settings with a real range are exposed for editing. Settings without a
// range are bitfields (e.g. HDWSETTINGS), addresses or one-shot actions (FactorySetup,
// MODTestrun, alarm reset) that must not be driven from a number box.
function isWritable(s) {
  return !CONFIG.readOnly && s.editable && typeof s.value === 'number' && s.max > s.min;
}

// ---------- writing a setting ----------

let writeInProgress = false;

async function writeParam(name, rawValue) {
  const s = state.settings && state.settings[name];
  if (!s) throw httpError(404, `Unknown setting "${name}".`);
  if (!s.writable) throw httpError(403, `"${name}" can't be changed from the dashboard.`);

  const value = Number(rawValue);
  if (!Number.isFinite(value)) throw httpError(400, 'Value must be a number.');
  if (value < s.min || value > s.max) throw httpError(400, `Value must be between ${s.min} and ${s.max}.`);
  const decimals = s.step < 1 ? String(s.step).split('.')[1].length : 0;
  const steps = value / s.step;
  if (Math.abs(steps - Math.round(steps)) > 1e-6) throw httpError(400, `Value must be a multiple of ${s.step}.`);
  if (!state.online) throw httpError(503, 'The controller is offline.');
  if (writeInProgress) throw httpError(409, 'Another change is still being saved. Try again in a moment.');

  const text = value.toFixed(decimals);
  const before = s.value;
  writeInProgress = true;
  try {
    await fetchDevice(`newParam?newParamName=${encodeURIComponent(name)}&newParamValue=${encodeURIComponent(text)}`);
    logChange(`${name}: ${before} -> ${text} sent`);

    // Read the setting back so the dashboard shows what the controller actually stored.
    let now = before;
    for (const delay of [1500, 3000, 5000]) {
      await sleep(delay);
      await pollEdit(false);
      now = state.settings[name] ? state.settings[name].value : null;
      if (Math.abs(Number(now) - value) < 1e-6) break;
    }
    publishState();
    const confirmed = Math.abs(Number(now) - value) < 1e-6;
    logChange(`${name}: controller reports ${now}${confirmed ? '' : ' (NOT confirmed)'}`);
    return { name, before, requested: value, value: now, confirmed };
  } finally {
    writeInProgress = false;
  }
}

function logChange(line) {
  const entry = `${new Date().toISOString()} ${line}`;
  console.log(entry);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(CHANGES_LOG, `${entry}\n`);
  } catch (e) {
    console.warn(`could not write change log: ${e.message}`);
  }
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function markOnline() {
  state.online = true;
  state.error = null;
  state.lastPollAt = Date.now();
}

function markOffline(err) {
  const wasOnline = state.online;
  state.online = false;
  state.error = err.message;
  if (wasOnline) console.warn(`[${new Date().toLocaleTimeString()}] device unreachable: ${err.message}`);
}

// ---------- parameter snapshots ----------
// A snapshot is every setting, live value and reading the dashboard knows, saved to
// data/snapshots/<id>.json. Restore re-sends saved setting values through writeParam,
// so the same range/step/writable checks apply and every write lands in changes.log.

const SNAPSHOT_ID = /^[0-9TZ-]+$/; // ids are filenames; this keeps them inside SNAPSHOT_DIR

function saveSnapshot(note) {
  if (!state.settings) throw httpError(503, 'Settings have not been read from the controller yet.');
  const t = Date.now();
  const id = new Date(t).toISOString().replace(/[:.]/g, '-');
  const snap = {
    id, t, note: String(note || '').slice(0, 200),
    info: state.info, settings: state.settings, values: state.values,
    live: state.live && Object.fromEntries(Object.entries(state.live).map(([k, l]) => [k, l.v])),
  };
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  fs.writeFileSync(path.join(SNAPSHOT_DIR, `${id}.json`), JSON.stringify(snap, null, 1));
  logChange(`snapshot ${id} saved (${Object.keys(snap.settings).length} settings)`);
  return { id, t, note: snap.note, count: Object.keys(snap.settings).length };
}

function readSnapshot(id) {
  if (!SNAPSHOT_ID.test(id)) throw httpError(400, 'Bad snapshot id.');
  try {
    return JSON.parse(fs.readFileSync(path.join(SNAPSHOT_DIR, `${id}.json`), 'utf8'));
  } catch {
    throw httpError(404, 'Snapshot not found.');
  }
}

function listSnapshots() {
  let files = [];
  try { files = fs.readdirSync(SNAPSHOT_DIR); } catch { return []; }
  return files
    .filter((f) => f.endsWith('.json') && SNAPSHOT_ID.test(f.slice(0, -5)))
    .map((f) => {
      try {
        const s = readSnapshot(f.slice(0, -5));
        return { id: s.id, t: s.t, note: s.note, count: Object.keys(s.settings || {}).length };
      } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.t - a.t);
}

// Sequential: writeParam refuses overlapping writes and reads each value back.
async function restoreSnapshot(id, names) {
  const snap = readSnapshot(id);
  if (!Array.isArray(names) || !names.length) throw httpError(400, 'Choose at least one setting to restore.');
  logChange(`restore from snapshot ${id}: ${names.length} setting(s)`);
  const results = [];
  for (const name of names) {
    const saved = snap.settings && snap.settings[name];
    if (!saved) { results.push({ name, error: 'Not in this snapshot.' }); continue; }
    const cur = state.settings && state.settings[name];
    if (cur && cur.value === saved.value) { results.push({ name, value: cur.value, confirmed: true, skipped: true }); continue; }
    try {
      results.push(await writeParam(name, saved.value));
    } catch (e) {
      if (!e.status) logChange(`${name}: restore failed: ${e.message}`);
      results.push({ name, error: e.message });
    }
  }
  return results;
}

// ---------- history ----------

function recordSample(curr) {
  const v = {};
  for (const k of HISTORY_KEYS) if (typeof curr[k] === 'number') v[k] = Math.round(curr[k] * 100) / 100;
  for (const k of HISTORY_SETTINGS) {
    const s = state.settings && state.settings[k];
    if (s && typeof s.value === 'number') v[k] = s.value;
  }
  for (const id of HISTORY_LIVE) {
    const l = state.live && state.live[id];
    if (!l) continue;
    if (typeof l.v === 'number') v[`i${id}`] = l.v;
    else if (l.v === 'on' || l.v === 'off') v[`i${id}`] = l.v === 'on' ? 1 : 0;
  }
  const now = Date.now();
  const last = history[history.length - 1];
  // Skip identical readings unless a minute has passed, so flat stretches stay cheap.
  if (last && now - last.t < 60000 && JSON.stringify(last.v) === JSON.stringify(v)) return;
  const sample = { t: now, v };
  history.push(sample);
  const cutoff = now - CONFIG.historyHours * 3600 * 1000;
  while (history.length && history[0].t < cutoff) history.shift();
  broadcast('sample', sample);
}

function loadHistory() {
  try {
    const data = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    const cutoff = Date.now() - CONFIG.historyHours * 3600 * 1000;
    return Array.isArray(data) ? data.filter((s) => s.t >= cutoff) : [];
  } catch {
    return [];
  }
}

function saveHistory() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(history));
  } catch (e) {
    console.warn(`could not save history: ${e.message}`);
  }
}

// ---------- push to browsers ----------

function statusPayload() {
  return { online: state.online, error: state.error, lastPollAt: state.lastPollAt };
}

function publishState() {
  state.updatedAt = Date.now();
  broadcast('state', state);
}

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

// ---------- http ----------

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
// Bundled web fonts, so the dashboard needs no outside requests. Font files never change
// under the same name, so browsers may keep them.
try {
  for (const f of fs.readdirSync(path.join(PUBLIC_DIR, 'fonts'))) {
    if (f.endsWith('.woff2')) STATIC[`/fonts/${f}`] = [`fonts/${f}`, 'font/woff2', 'public, max-age=31536000, immutable'];
  }
} catch { /* no fonts folder: the page falls back to system fonts */ }

// Fingerprint of the page's files. Open pages get it on connect and whenever the files change
// (e.g. after git pull), and reload themselves when it differs from what they loaded.
function uiFingerprint() {
  const h = crypto.createHash('sha1');
  for (const f of ['index.html', 'app.js', 'style.css']) {
    try { h.update(fs.readFileSync(path.join(PUBLIC_DIR, f))); } catch { /* missing file: still hashes the rest */ }
  }
  return h.digest('hex').slice(0, 12);
}
let uiVersion = uiFingerprint();
let uiWatchTimer = null;
try {
  fs.watch(PUBLIC_DIR, () => {
    clearTimeout(uiWatchTimer);
    uiWatchTimer = setTimeout(() => {
      const v = uiFingerprint();
      if (v !== uiVersion) { uiVersion = v; broadcast('version', { v }); }
    }, 1000); // git pull touches several files; wait until it settles
  });
} catch (e) {
  console.warn(`not watching ${PUBLIC_DIR} for changes: ${e.message}`);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('retry: 3000\n\n');
    res.write(`event: version\ndata: ${JSON.stringify({ v: uiVersion })}\n\n`);
    res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
    return;
  }

  if (url.pathname === '/api/state') return sendJson(res, state);
  if (url.pathname === '/api/history') return sendJson(res, history);
  if (url.pathname === '/api/param') return handleParamWrite(req, res);
  if (url.pathname === '/api/snapshots') return handleSnapshots(req, res);
  if (url.pathname === '/api/snapshots/restore') return handleRestore(req, res);
  const snap = url.pathname.match(/^\/api\/snapshots\/([^/]+)$/);
  if (snap) return handle(res, () => readSnapshot(snap[1]));

  const file = STATIC[url.pathname];
  if (file) {
    fs.readFile(path.join(PUBLIC_DIR, file[0]), (err, buf) => {
      if (err) { res.writeHead(500); return res.end('read error'); }
      res.writeHead(200, { 'Content-Type': file[1], 'Cache-Control': file[2] || 'no-cache' });
      res.end(buf);
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});

function sendJson(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(data));
}

// Only accept writes from this dashboard's own page: a JSON body (which other sites can't
// send cross-origin without a preflight we never answer), a matching Origin, and a Host
// that is localhost, an IP address or listed in ALLOWED_HOSTS (blocks DNS-rebinding hostnames).
function isTrustedWrite(req) {
  const host = req.headers.host || '';
  const hostname = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  const known = /^(localhost|\d{1,3}(\.\d{1,3}){3}|::1)$/.test(hostname) || CONFIG.allowedHosts.includes(hostname);
  if (!known) return false;
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}`) return false;
  return (req.headers['content-type'] || '').startsWith('application/json');
}

// Runs fn and sends its result, or its error with the status it carries.
async function handle(res, fn) {
  try {
    sendJson(res, await fn());
  } catch (e) {
    if (!e.status) logChange(`request failed: ${e.message}`);
    sendJson(res, { error: e.message }, e.status || 502);
  }
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > limit) req.destroy();
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { reject(httpError(400, 'Invalid JSON.')); }
    });
    req.on('error', reject);
  });
}

function trustedPost(req, res) {
  if (req.method !== 'POST') { sendJson(res, { error: 'Use POST.' }, 405); return false; }
  if (!isTrustedWrite(req)) { sendJson(res, { error: 'Request rejected.' }, 403); return false; }
  return true;
}

function handleParamWrite(req, res) {
  if (!trustedPost(req, res)) return;
  handle(res, async () => {
    const { name, value } = await readJson(req, 1000);
    if (typeof name !== 'string') throw httpError(400, 'Missing setting name.');
    return writeParam(name, value);
  });
}

function handleSnapshots(req, res) {
  if (req.method === 'GET') return sendJson(res, listSnapshots());
  if (!trustedPost(req, res)) return;
  handle(res, async () => saveSnapshot((await readJson(req, 1000)).note));
}

function handleRestore(req, res) {
  if (!trustedPost(req, res)) return;
  handle(res, async () => {
    const { id, names } = await readJson(req, 50000);
    if (typeof id !== 'string') throw httpError(400, 'Missing snapshot id.');
    return restoreSnapshot(id, names);
  });
}

server.listen(CONFIG.port, CONFIG.bind, () => {
  console.log(`ecoNET dashboard: http://${CONFIG.bind === '0.0.0.0' ? 'localhost' : CONFIG.bind}:${CONFIG.port}`);
  console.log(`polling device at http://${CONFIG.host}/econet/${CONFIG.readOnly ? ' (read-only)' : ''}`);
  console.log(`data directory: ${DATA_DIR}`);
});

// Saved every minute: on Windows a killed process gets no chance to save on exit.
setInterval(saveHistory, 60000);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { saveHistory(); process.exit(0); });
}

// Settings and device info first so the first pushed state is complete.
(async () => {
  await Promise.all([pollEdit(false), pollSys(false)]);
  setTimeout(pollEdit, CONFIG.editIntervalMs);
  setTimeout(pollSys, CONFIG.sysIntervalMs);
  pollReg();
})();
