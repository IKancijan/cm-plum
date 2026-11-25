#!/usr/bin/env node
// Looks through the recordings for what the data says about defrosts.
//
//   node scripts/find-flags.js [folder]      (default: data/, or test/fixtures/logs/)
//
// 1. Lists every stretch in history.json where the water left the heat pump colder than it came
//    in while the compressor ran, long or short, so the defrost thresholds in lib/model.js can be
//    set from the gap between real defrosts and start-up dips.
// 2. For every value in the info-*.jsonl (live values) and reg-*.jsonl (regParams) logs, counts how
//    often it changed at the start or end of a defrost and how often anywhere else. A value that
//    changes at every defrost and nowhere else is a defrost flag candidate, to be checked on the
//    panel during a defrost before lib/model.js uses it.

const fs = require('fs');
const path = require('path');
const M = require('../lib/model');

const ROOT = path.join(__dirname, '..');
const dir = process.argv[2] ? path.resolve(process.argv[2])
  : fs.existsSync(path.join(ROOT, 'data', 'history.json')) ? path.join(ROOT, 'data') : path.join(ROOT, 'test', 'fixtures', 'logs');
const BOUNDARY_MS = 90000;

const fmt = (t) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const dur = (ms) => `${Math.round(ms / 1000)} s`;

function reversedStretches(samples) {
  const out = [];
  let cur = null;
  for (let i = 0; i < samples.length; i++) {
    const p = samples[i];
    const inT = M.reading(p.v.MODwaterinlettemp);
    const outT = M.reading(p.v.MODwateroutlettemp);
    const f = M.freqValue(p);
    const gap = i > 0 && p.t - samples[i - 1].t > M.GAP_MS;
    const rev = f > 0 && inT != null && outT != null && inT > outT;
    if (cur && (gap || !rev)) { cur.end = gap ? samples[i - 1].t : p.t; out.push(cur); cur = null; }
    if (!rev) continue;
    if (!cur) cur = { start: p.t, maxDelta: 0, fMin: f, fMax: f, outdoor: M.reading(p.v.TempWthr), sinceStart: null };
    cur.maxDelta = Math.max(cur.maxDelta, inT - outT);
    cur.fMin = Math.min(cur.fMin, f);
    cur.fMax = Math.max(cur.fMax, f);
  }
  if (cur) { cur.end = samples[samples.length - 1].t; out.push(cur); }
  const starts = M.findCycles(samples).filter((c) => !c.beforeHistory).map((c) => c.start);
  for (const s of out) {
    const before = starts.filter((t) => t <= s.start).pop();
    s.sinceStart = before != null ? s.start - before : null;
  }
  return out;
}

// { key: [[t, value], ...] } from daily logs: a full snapshot, then only the changes.
function readChangeLogs(prefix) {
  const series = {};
  const files = fs.readdirSync(dir).filter((f) => new RegExp(`^${prefix}-\\d{4}-\\d{2}-\\d{2}\\.jsonl$`).test(f)).sort();
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      for (const [k, v] of Object.entries(rec.full || rec.c || {})) {
        const list = series[k] || (series[k] = []);
        const last = list[list.length - 1];
        if (!last || JSON.stringify(last[1]) !== JSON.stringify(v)) list.push([rec.t, v, !!rec.full]);
      }
    }
  }
  return { series, files };
}

function main() {
  const histFile = path.join(dir, 'history.json');
  if (!fs.existsSync(histFile)) { console.error(`no history.json in ${dir}`); process.exit(1); }
  const samples = JSON.parse(fs.readFileSync(histFile, 'utf8'));
  console.log(`${samples.length} samples, ${fmt(samples[0].t)} to ${fmt(samples[samples.length - 1].t)} (${dir})\n`);

  console.log('Stretches with water out colder than in while the compressor ran:');
  console.log('start                  length  max in-out  Hz        outdoor  after start  counted as defrost');
  const stretches = reversedStretches(samples);
  const defrosts = M.findDefrosts(samples);
  for (const s of stretches) {
    const counted = defrosts.some((d) => d.start <= s.end && d.end >= s.start);
    console.log(`${fmt(s.start).padEnd(22)} ${dur(s.end - s.start).padStart(6)}  ${String(s.maxDelta).padStart(9)}  ${`${s.fMin}-${s.fMax}`.padEnd(8)}  ${String(s.outdoor).padStart(7)}  ${s.sinceStart == null ? '—'.padStart(11) : dur(s.sinceStart).padStart(11)}  ${counted ? 'yes' : 'no'}`);
  }
  console.log(`\n${defrosts.length} defrost(s) with the current rule (${M.DEFROST_BASIS}, at least ${M.DEFROST_DELTA} °C for ${dur(M.DEFROST_MIN_MS)}).\n`);
  if (!defrosts.length) return;

  for (const prefix of ['info', 'reg']) {
    const { series, files } = readChangeLogs(prefix);
    if (!files.length) { console.log(`No ${prefix}-*.jsonl logs in ${dir}.\n`); continue; }
    const from = samples[0].t;
    const to = samples[samples.length - 1].t;
    const near = (t) => defrosts.findIndex((d) => Math.abs(t - d.start) <= BOUNDARY_MS || Math.abs(t - d.end) <= BOUNDARY_MS);
    const rows = [];
    for (const [k, list] of Object.entries(series)) {
      const changes = list.filter(([t, , full]) => !full && t >= from && t <= to);
      if (!changes.length) continue;
      const hit = new Set();
      let atBoundary = 0;
      for (const [t] of changes) { const n = near(t); if (n >= 0) { hit.add(n); atBoundary++; } }
      rows.push({ k, changes: changes.length, atBoundary, covered: hit.size, score: (hit.size / defrosts.length) * (atBoundary / changes.length) });
    }
    rows.sort((a, b) => b.score - a.score);
    console.log(`${prefix === 'info' ? 'Live values (#id)' : 'regParams values'} that change around defrosts (${files.length} log file(s)):`);
    console.log('value                          defrosts hit  changes at a defrost / all changes');
    for (const r of rows.slice(0, 15)) {
      if (!r.covered) break;
      console.log(`${(prefix === 'info' ? `#${r.k}` : r.k).padEnd(30)} ${`${r.covered}/${defrosts.length}`.padStart(12)}  ${r.atBoundary}/${r.changes}`);
    }
    console.log('');
  }
}

main();
