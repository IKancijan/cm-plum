// Builds history samples shaped like the ones server.js records ({ t, v }), for tests that need a
// controlled timeline. Real recordings live in test/fixtures/ (see scripts/capture.js).

const T0 = Date.UTC(2026, 10, 24, 17, 30);
const MIN = 60000;

// One sample every `stepS` seconds from T0 for `minutes`, values from fn(minuteSinceT0).
function timeline(minutes, fn, stepS = 5) {
  const out = [];
  for (let s = 0; s <= minutes * 60; s += stepS) {
    const m = s / 60;
    out.push({ t: T0 + s * 1000, v: fn(m) });
  }
  return out;
}

// An evening like the one in the bug report: the compressor never stops (30–65 Hz), outdoor
// 7.0–7.7 °C, and every ~70 min a 5-minute defrost where water out drops 6 °C below water in.
// Each defrost is followed by a 20-second start-up style dip that must not count.
function defrostEvening({ outdoor = (m) => 7.7 - 0.7 * Math.max(0, 1 - Math.abs(m - 320) / 30) } = {}) {
  const defrostAt = [20, 90, 160, 230, 300, 370, 440];
  const samples = timeline(500, (m) => {
    const inDefrost = defrostAt.some((d) => m >= d && m < d + 5);
    const dip = defrostAt.some((d) => m >= d + 30 && m < d + 30 + 20 / 60);
    return {
      TempWthr: Math.round(outdoor(m) * 10) / 10,
      MODOperatingfrequency: inDefrost ? 55 : 30 + Math.round(35 * Math.max(0, Math.sin(m / 11))),
      MODwaterinlettemp: 31,
      MODwateroutlettemp: inDefrost ? 25 : dip ? 29 : 35,
      TempCWU: 39, TempBuforDown: 32.2,
    };
  });
  return { samples, defrostAt: defrostAt.map((d) => T0 + d * MIN) };
}

module.exports = { T0, MIN, timeline, defrostEvening };
