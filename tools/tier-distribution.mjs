/* 测量：真人跟唱时的档位分布（一次性调查，用于回答"为什么只有 good"）。
 * 复用 tools/test-score.mjs 的目标音与合成手法。 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const win = {};
win.window = win;
vm.createContext(win);
for (const f of ['game/data/melodies.js', 'game/js/core/pitch.js', 'game/js/core/fleet.js',
  'game/js/core/melody.js', 'game/js/core/segment.js', 'game/js/core/score.js']) {
  vm.runInContext(readFileSync(f, 'utf8'), win, { filename: f });
}
const { Siren } = win;
const { Score, Melody, Pitch, Fleet } = Siren;
const BPM = 92;

const twinkle = win.Siren.MELODIES[0].phrases[0];
const targetDegrees = { degrees: twinkle.degrees, eighths: twinkle.eighths, scale: 'major' };
const target = Score._buildTarget(targetDegrees, (d) => Melody.toMidi(d, targetDegrees.scale), BPM);

/** 合成"人声"：onsetShiftMs=整体跟唱延迟，cents=音准偏差，jitter=抖动幅度 */
function sing(notes, { onsetShiftMs = 0, cents = 0, onsetJitter = 0, centsJitter = 0, seed = 1 } = {}) {
  const rng = Fleet.mulberry32(seed);
  return notes.map((n) => {
    const c = cents + (centsJitter ? (rng() * 2 - 1) * centsJitter : 0);
    const hz = Pitch.midiToHz(n.midi) * Math.pow(2, c / 1200);
    const onsetMs = n.onsetMs + onsetShiftMs + (onsetJitter ? (rng() * 2 - 1) * onsetJitter : 0);
    return { hz, midi: Pitch.hzToMidi(hz), startMs: onsetMs, onsetMs, durationMs: n.durationMs || 326 };
  }).sort((a, b) => a.onsetMs - b.onsetMs);
}

/** 跑 N 次取档位分布（每次换 seed，模拟"人每次唱得都不一样"） */
function distribution(opts, runs = 400) {
  const tally = { perfect: 0, great: 0, good: 0, miss: 0 };
  let total = 0;
  for (let r = 0; r < runs; r += 1) {
    const actual = sing(target, { ...opts, seed: r + 1 });
    for (const jd of Score._judgeNotes(target, actual)) {
      tally[jd.tier] += 1; total += 1;
    }
  }
  const pct = {};
  for (const k of Object.keys(tally)) pct[k] = (tally[k] / total * 100);
  return pct;
}

const fmt = (p) => Object.keys(p).map((k) => k + ' ' + p[k].toFixed(1) + '%').join('  ');

console.log('目标乐句：《小星星》第 1 句，' + target.length + ' 个音');
console.log('');
console.log('=== 各档位阈值 ===');
for (const t of Score._tiers()) {
  console.log('  ' + t.name.padEnd(8) + '|cents| ≤ ' + String(t.cents).padStart(4) +
    '  且  |onset| ≤ ' + String(t.onsetMs).padStart(4) + 'ms');
}
console.log('');
console.log('=== 音准好、只顾跟节奏（音准 ±25 音分抖动）===');
for (const shift of [0, 60, 100, 150, 200, 250, 300, 400]) {
  console.log('  整体延迟 ' + String(shift).padStart(4) + 'ms → ' +
    fmt(distribution({ onsetShiftMs: shift, centsJitter: 25, onsetJitter: 35 })));
}
console.log('');
console.log('=== 节奏好、音准略偏（延迟 100ms 固定）===');
for (const c of [0, 20, 40, 60, 80, 100, 150]) {
  console.log('  音准偏差 ' + String(c).padStart(4) + ' 音分 → ' +
    fmt(distribution({ onsetShiftMs: 100, cents: c, centsJitter: 15, onsetJitter: 30 })));
}
console.log('');
console.log('=== 最好的情况：几乎完美的跟唱 ===');
console.log('  延迟 0ms、音准 ±10 音分 → ' + fmt(distribution({ onsetShiftMs: 0, centsJitter: 10, onsetJitter: 20 })));
console.log('  延迟 40ms、音准 ±15 音分 → ' + fmt(distribution({ onsetShiftMs: 40, centsJitter: 15, onsetJitter: 25 })));
