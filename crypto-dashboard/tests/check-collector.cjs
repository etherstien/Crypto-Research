// Range-persistence tests for the daily-card collector (btc_daily_snapshot.cjs):
// a confirmed break's retirement must survive an outage, reruns must be
// idempotent, a failed attempt must not mark its day as processed, and a
// single close above resistance must never reset it.
// Run: node check-collector.cjs
'use strict';
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const COLLECTOR = path.join(__dirname, '..', 'btc_daily_snapshot.cjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'btc-collector-'));

// Deterministic synthetic series: flat range, then a two-close breakdown.
function mkBars(endDate, extraCloses = []) {
  const bars = [];
  let t = Date.parse(endDate + 'T00:00:00Z') - (299 + extraCloses.length) * 86400000;
  for (let i = 0; i < 300; i++, t += 86400000) {
    const c = 50000 + 300 * Math.sin(i / 7);                  // quiet range
    bars.push({ date: new Date(t).toISOString().slice(0, 10),
      open: c - 20, high: c + 150, low: c - 150, close: c });
  }
  for (const c of extraCloses) {
    bars.push({ date: new Date(t).toISOString().slice(0, 10),
      open: c + 20, high: c + 120, low: c - 120, close: c });
    t += 86400000;
  }
  return bars;
}
const write = (n, v) => { const p = path.join(TMP, n); fs.writeFileSync(p, JSON.stringify(v)); return p; };
function run(name, barsPath, today, prevPath) {
  const out = path.join(TMP, name + '.json');
  const argv = [COLLECTOR, '--bars', barsPath, '--today', today,
    '--now', today + 'T07:00:00Z', '--out', out];
  if (prevPath) argv.push('--prev', prevPath);
  execFileSync('node', argv, { stdio: 'pipe' });
  return out;
}
const load = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const strip = s => { const c = JSON.parse(JSON.stringify(s)); delete c.generated_at; return JSON.stringify(c); };

// mkBars(end, extras): the series always ENDS at `end`; extras replace the
// final bars. Baseline day = 2026-12-18, breakdown day D = 2026-12-19 (two
// closes below the floor), D+1 = 2026-12-20 (drift after the break).
const base = mkBars('2026-12-18');
const floor = Math.min(...base.slice(-31, -2).map(b => b.low));
const bD = write('bars_D.json', mkBars('2026-12-19', [floor - 900, floor - 950]));
const bD1 = write('bars_D1.json', mkBars('2026-12-20', [floor - 900, floor - 950, floor - 940]));

// Establish D: breakdown day processed successfully.
const sBase = run('s_base', write('bars_base.json', base), '2026-12-19');            // plain range day
const sD = run('s_D', bD, '2026-12-20', sBase);
const D = load(sD);
assert.equal(D.result.context.priceState, 'BREAKDOWN');
assert.equal(D.last_decision_date, '2026-12-19');
assert.equal(D.pending_break, 'BREAKDOWN');

// Path 1 — no outage: D+1 processes, the break retires the range exactly once.
const sD1 = run('s_D1', bD1, '2026-12-21', sD);
const D1 = load(sD1);
assert.equal(D1.range_history.length, load(sBase).range_history.length + 1, 'exactly one retirement');
assert.equal(D1.range_history.at(-1).reason, 'BREAKDOWN');
assert.notDeepEqual(D1.frozen_range, D.frozen_range, 'range rotated after the break');

// Path 2 — outage: D+1 fetch fails, then recovers. Final state must MATCH
// path 1 (minus timestamps): same range, same archive, one retirement.
const sHold = run('s_hold', path.join(TMP, 'missing.json'), '2026-12-21', sD);
const H = load(sHold);
assert.equal(H.result.status, 'DATA HOLD');
assert.equal(H.last_decision_date, '2026-12-19', 'failed attempt must not mark the day processed');
assert.equal(H.pending_break, 'BREAKDOWN', 'break state survives the outage');
assert.deepEqual(H.frozen_range, D.frozen_range, 'DATA HOLD keeps the frozen range');
assert.deepEqual(H.range_history, D.range_history, 'DATA HOLD keeps the archive');
const sRec = run('s_rec', bD1, '2026-12-21', sHold);
assert.equal(strip(load(sRec)), strip(D1),
  'recovery after outage must equal the run without an outage');

// Same-date rerun: byte-identical minus generated_at, no duplicate archive entry.
const sD1b = run('s_D1b', bD1, '2026-12-21', sD1);
assert.equal(strip(load(sD1b)), strip(D1), 'same-date rerun is idempotent');

// Stale-but-long cached history: candles end before the decision date ->
// DATA HOLD (never an old call stamped current), decision state carried.
const sStale = run('s_stale', bD1, '2026-12-24', sD1);
const St = load(sStale);
assert.equal(St.result.status, 'DATA HOLD');
assert.equal(St.last_decision_date, D1.last_decision_date);
assert.deepEqual(St.frozen_range, D1.frozen_range);

// Full archive stays capped at 20 entries after another rotation.
const fat = load(sD);
fat.range_history = Array.from({ length: 20 }, (_, i) =>
  ({ floor: 1, ceiling: 2, rangeSetOn: '2026-01-01', retired: '2026-06-01', reason: 'expired', i }));
const sFat = run('s_fat', bD1, '2026-12-21', write('prev_fat.json', fat));
assert.ok(load(sFat).range_history.length <= 20, 'archive capped');
assert.equal(load(sFat).range_history.at(-1).reason, 'BREAKDOWN', 'newest retirement kept');

// FIRST CLOSE ABOVE never resets resistance: one close above, then back
// inside — the range must be exactly the one resistance was set by.
const ceil = Math.max(...base.slice(-31, -2).map(b => b.high));
const bUp = write('bars_up.json', mkBars('2026-12-19', [ceil + 500]));               // one close above
const bBack = write('bars_back.json', mkBars('2026-12-20', [ceil + 500, ceil - 400]));
const sUp = run('s_up', bUp, '2026-12-20', sBase);
assert.equal(load(sUp).result.context.priceState, 'FIRST CLOSE ABOVE');
assert.equal(load(sUp).pending_break, null, 'a first close above is not a confirmed break');
const sBack = run('s_back', bBack, '2026-12-21', sUp);
assert.deepEqual(load(sBack).frozen_range, load(sUp).frozen_range,
  'FIRST CLOSE ABOVE did not reset resistance');
assert.equal(load(sBack).range_history.length, load(sUp).range_history.length);

fs.rmSync(TMP, { recursive: true, force: true });
console.log('check-collector: all range-persistence cases passed');
