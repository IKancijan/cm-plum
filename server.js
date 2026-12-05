// ecoNET-300 dashboard server.
// Polls the controller, keeps a rolling history, and pushes changes to browsers over
// Server-Sent Events. The only write it performs is POST /api/param -> newParam, limited
// to settings that have a real min..max range (see isWritable in lib/model.js). Parsing and every derived
// event (runs, defrosts, limit crossings) come from lib/model.js, shared with the page.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const CONFIG = {
  host: process.env.ECONET_HOST || '192.168.1.180',
  devicePort: Number(process.env.ECONET_PORT) || 80,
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
  hourlyDays: 90,               // hourly summaries for the heating curve view
  readOnly: process.env.READONLY === '1',
  // Extra hostnames (besides localhost and IP addresses) allowed to change settings,
  // e.g. "raspberrypi.local,heatpump.lan". Comma-separated, case-insensitive.
  allowedHosts: (process.env.ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
};

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const HOURLY_FILE = path.join(DATA_DIR, 'hourly.jsonl');
const HOURLY_DELETED_FILE = path.join(DATA_DIR, 'hourly-deleted.jsonl'); // removed hours, kept for undo by hand
const CHANGES_LOG = path.join(DATA_DIR, 'changes.log');
const SNAPSHOT_DIR = path.join(DATA_DIR, 'snapshots');

// What gets recorded and how API responses are read lives in lib/model.js, shared with the page.
const Model = require('./lib/model');
const { createDevice } = require('./lib/device');
const MODEL_JS = fs.readFileSync(require.resolve('./lib/model'));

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
  readOnly: CONFIG.readOnly, // the page hides changing and deleting when true
};

let history = loadHistory();
const clients = new Set();

// ---------- device access ----------

const device = createDevice({ host: CONFIG.host, port: CONFIG.devicePort, user: CONFIG.user, pass: CONFIG.pass, timeoutMs: CONFIG.requestTimeoutMs });

// The last answer of each polled endpoint, exactly as the controller sent it, kept in memory only.
// scripts/capture.js reads these from /api/raw so test fixtures never cost the controller a request.
const lastRaw = {};

async function fetchDevice(endpoint) {
  const json = await device.fetchJson(endpoint);
  if (!endpoint.includes('?')) lastRaw[endpoint] = { t: Date.now(), body: json };
  return json;
}

// ---------- polling ----------

async function pollReg() {
  try {
    const reg = await fetchDevice('regParams');
    markOnline();

    const { values, versions } = Model.parseRegParams(reg);
    const versionsChanged = state.versions &&
      (versions.settings !== state.versions.settings || versions.editable !== state.versions.editable);
    state.versions = versions;

    const valuesChanged = JSON.stringify(values) !== JSON.stringify(state.values);
    state.values = values;
    regLog.write(Date.now(), values);
    recordSample(values);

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
    const { info, alarms } = Model.parseSysParams(sys);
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

    const { settings, live } = Model.parseEditParams(edit, { readOnly: CONFIG.readOnly });
    const changed = JSON.stringify(settings) !== JSON.stringify(state.settings);
    state.settings = settings;
    const liveChanged = updateLive(live);
    if ((changed || liveChanged) && reschedule) publishState();
  } catch (e) {
    markOffline(e);
  }
  if (reschedule) setTimeout(pollEdit, CONFIG.editIntervalMs);
}

function updateLive(parsed) {
  const now = Date.now();
  const live = {};
  let moved = false;
  for (const [id, l] of Object.entries(parsed)) {
    const prev = state.live && state.live[id];
    const changed = !prev || prev.v !== l.v;
    live[id] = { ...l, changedAt: changed ? (prev ? now : null) : prev.changedAt };
    if (changed) moved = true;
  }
  state.live = live;
  liveLog.write(now, Object.fromEntries(Object.entries(live).map(([id, l]) => [id, l.v])));
  return moved;
}

// Raw API values go to daily files: one full snapshot per day, then only what changed.
// info-<day>.jsonl holds every live value (editParams.informationParams), reg-<day>.jsonl every
// regParams value. The chart history keeps only a few of them; these logs are the full record,
// used to check what a value means before the page relies on it (see scripts/find-flags.js).
function dailyLog(prefix) {
  let day = null;
  let last = null;
  const pattern = new RegExp(`^${prefix}-(\\d{4}-\\d{2}-\\d{2})\\.jsonl$`);
  return {
    write(now, values) {
      const today = new Date(now).toISOString().slice(0, 10);
      const newDay = today !== day;
      let line;
      if (newDay || !last) {
        line = { t: now, full: values };
      } else {
        const c = {};
        for (const [k, v] of Object.entries(values)) if (JSON.stringify(v) !== JSON.stringify(last[k])) c[k] = v;
        for (const k of Object.keys(last)) if (!(k in values)) c[k] = null;
        if (!Object.keys(c).length) return;
        line = { t: now, c };
      }
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.appendFileSync(path.join(DATA_DIR, `${prefix}-${today}.jsonl`), `${JSON.stringify(line)}\n`);
        if (newDay) prune(now);
        day = today;
        last = values;
      } catch (e) {
        console.warn(`could not write ${prefix} log: ${e.message}`);
      }
    },
  };
  function prune(now) {
    const oldest = new Date(now - CONFIG.infoLogDays * 86400000).toISOString().slice(0, 10);
    for (const f of fs.readdirSync(DATA_DIR)) {
      const m = f.match(pattern);
      if (m && m[1] < oldest) fs.unlinkSync(path.join(DATA_DIR, f));
    }
  }
}
const liveLog = dailyLog('info');
const regLog = dailyLog('reg');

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
  const v = Model.buildSample(curr, state.settings, state.live);
  const now = Date.now();
  const last = history[history.length - 1];
  // Skip identical readings unless a minute has passed, so flat stretches stay cheap.
  if (last && now - last.t < 60000 && JSON.stringify(last.v) === JSON.stringify(v)) return;
  const sample = { t: now, v };
  history.push(sample);
  const cutoff = now - CONFIG.historyHours * 3600 * 1000;
  while (history.length && history[0].t < cutoff) history.shift();
  broadcast('sample', sample);
  updateAnalysis();
  closeHours(now);
}

// ---------- hourly summaries (heating curve view) ----------
// One line per completed hour in data/hourly.jsonl, kept CONFIG.hourlyDays. Built by
// Model.hourlySummary from the 24 h history; on the first run every complete hour already in
// history is written, so the view has a day of data straight away.

let hourly = loadHourly();
let hourlyPrunedDay = null;
// The newest hour ever written, including hours deleted since. closeHours starts after it, so a
// deleted stretch that is still in the 24 h history isn't written again an hour later.
let hourlyWrittenUntil = Math.max(hourly.length ? hourly[hourly.length - 1].t : -Infinity, newestDeletedHour());

function newestDeletedHour() {
  try {
    return fs.readFileSync(HOURLY_DELETED_FILE, 'utf8').split('\n').filter(Boolean)
      .reduce((m, l) => { try { return Math.max(m, JSON.parse(l).t); } catch { return m; } }, -Infinity);
  } catch {
    return -Infinity;
  }
}

function loadHourly() {
  try {
    const cutoff = Date.now() - CONFIG.hourlyDays * 86400000;
    return fs.readFileSync(HOURLY_FILE, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((h) => h && h.t >= cutoff)
      .sort((a, b) => a.t - b.t);
  } catch {
    return [];
  }
}

function closeHours(now) {
  const currentHour = Math.floor(now / Model.HOUR_MS) * Model.HOUR_MS;
  const lastWritten = Math.max(hourly.length ? hourly[hourly.length - 1].t : -Infinity, hourlyWrittenUntil);
  const from = Math.max(lastWritten + Model.HOUR_MS, history.length ? history[0].t : currentHour);
  if (from >= currentHour) return;
  const fresh = Model.hourlySummary(history, state.settings, { from, to: currentHour }).filter((h) => h.t > lastWritten);
  if (!fresh.length) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(HOURLY_FILE, fresh.map((h) => `${JSON.stringify(h)}\n`).join(''));
  } catch (e) {
    console.warn(`could not write hourly summary: ${e.message}`);
    return;
  }
  hourly.push(...fresh);
  hourlyWrittenUntil = Math.max(hourlyWrittenUntil, fresh[fresh.length - 1].t);
  for (const h of fresh) broadcast('hourly', h);
  pruneHourly(now);
}

// Removes the hourly summaries with from <= t < to (one settings stretch on the /curve page).
// The removed lines are appended to hourly-deleted.jsonl first, so they can be put back by hand.
function deleteHourly(from, to) {
  if (CONFIG.readOnly) throw httpError(403, 'The dashboard is read-only.');
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw httpError(400, 'Give a time range: from < to.');
  const removed = hourly.filter((h) => h.t >= from && h.t < to);
  if (!removed.length) throw httpError(404, 'No recorded hours in that range.');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.appendFileSync(HOURLY_DELETED_FILE, removed.map((h) => `${JSON.stringify({ ...h, deletedAt: Date.now() })}\n`).join(''));
  hourly = hourly.filter((h) => !(h.t >= from && h.t < to));
  fs.writeFileSync(HOURLY_FILE, hourly.map((h) => `${JSON.stringify(h)}\n`).join(''));
  hourlyWrittenUntil = Math.max(hourlyWrittenUntil, removed[removed.length - 1].t);
  logChange(`hourly: deleted ${removed.length} hour(s) from ${new Date(removed[0].t).toISOString()} to ${new Date(removed[removed.length - 1].t).toISOString()} (kept in hourly-deleted.jsonl)`);
  broadcast('hourly-changed', { count: hourly.length });
  return { deleted: removed.length, remaining: hourly.length };
}

function pruneHourly(now) {
  const day = new Date(now).toISOString().slice(0, 10);
  if (day === hourlyPrunedDay) return;
  hourlyPrunedDay = day;
  const cutoff = now - CONFIG.hourlyDays * 86400000;
  if (!hourly.length || hourly[0].t >= cutoff) return;
  hourly = hourly.filter((h) => h.t >= cutoff);
  try {
    fs.writeFileSync(HOURLY_FILE, hourly.map((h) => `${JSON.stringify(h)}\n`).join(''));
  } catch (e) {
    console.warn(`could not prune hourly summary: ${e.message}`);
  }
}

// Runs and defrosts derived from the history by lib/model.js. The page draws its defrost bands,
// run markers and cycle list from this one object.
let analysis = null;
let analysisJson = '';

function computeAnalysis() {
  return Model.analyze(history, { settings: state.settings, alarms: state.alarms });
}

function updateAnalysis() {
  analysis = computeAnalysis();
  const json = JSON.stringify(analysis);
  if (json === analysisJson) return;
  analysisJson = json;
  broadcast('analysis', analysis);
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
  '/ui.js': ['ui.js', 'text/javascript; charset=utf-8'],
  '/curve': ['curve.html', 'text/html; charset=utf-8'],
  '/curve.js': ['curve.js', 'text/javascript; charset=utf-8'],
  '/manual-curves.json': ['manual-curves.json', 'application/json'],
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
  for (const f of ['index.html', 'app.js', 'ui.js', 'curve.html', 'curve.js', 'style.css']) {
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
    res.write(`event: analysis\ndata: ${analysisJson || JSON.stringify(computeAnalysis())}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
    return;
  }

  if (url.pathname === '/model.js') {
    // The copy this server process loaded, so the page always runs the same model as the server.
    return sendBody(res, 200, 'text/javascript; charset=utf-8', MODEL_JS, 'no-cache');
  }
  if (url.pathname === '/api/state') return sendJson(res, state);
  if (url.pathname === '/api/history') {
    // ?from=&to= (ms) return a slice, so the page can load the visible window first.
    const bound = (name, fallback) => {
      const v = Number(url.searchParams.get(name));
      return url.searchParams.has(name) && Number.isFinite(v) ? v : fallback;
    };
    const from = bound('from', -Infinity);
    const to = bound('to', Infinity);
    return sendJson(res, history.filter((s) => s.t >= from && s.t < to));
  }
  if (url.pathname === '/api/analysis') return sendJson(res, analysis || computeAnalysis());
  if (url.pathname === '/api/raw') return sendJson(res, lastRaw);
  if (url.pathname === '/api/hourly') return sendJson(res, hourly);
  if (url.pathname === '/api/param') return handleParamWrite(req, res);
  if (url.pathname === '/api/snapshots') return handleSnapshots(req, res);
  if (url.pathname === '/api/snapshots/restore') return handleRestore(req, res);
  if (url.pathname === '/api/hourly/delete') {
    if (!trustedPost(req, res)) return;
    return handle(res, async () => {
      const { from, to } = await readJson(req, 1000);
      return deleteHourly(Number(from), Number(to));
    });
  }
  const snap = url.pathname.match(/^\/api\/snapshots\/([^/]+)$/);
  if (snap) return handle(res, () => readSnapshot(snap[1]));

  const file = STATIC[url.pathname];
  if (file) {
    fs.readFile(path.join(PUBLIC_DIR, file[0]), (err, buf) => {
      if (err) { res.writeHead(500); return res.end('read error'); }
      sendBody(res, 200, file[1], buf, file[2]);
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});

function sendJson(res, data, status = 200) {
  sendBody(res, status, 'application/json', JSON.stringify(data), 'no-cache');
}

// Sends a body, gzipped when the browser accepts it and it's worth it. The 24 h history is about
// 6.7 MB of JSON and gzips to about 0.16 MB, which matters on a phone over mobile data.
// Already-compressed files (woff2 fonts) go as they are; the /events stream never comes here.
const GZIP_MIN = 1024;
function sendBody(res, status, type, body, cache) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const accepts = /\bgzip\b/.test((res.req && res.req.headers['accept-encoding']) || '');
  const compressible = !/^font\//.test(type);
  const headers = { 'Content-Type': type, 'Cache-Control': cache || 'no-cache' };
  if (compressible) headers.Vary = 'Accept-Encoding';
  if (!accepts || !compressible || buf.length < GZIP_MIN) {
    res.writeHead(status, headers);
    return res.end(buf);
  }
  zlib.gzip(buf, { level: 6 }, (err, gz) => {
    if (err) { res.writeHead(status, headers); return res.end(buf); }
    res.writeHead(status, { ...headers, 'Content-Encoding': 'gzip' });
    res.end(gz);
  });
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
