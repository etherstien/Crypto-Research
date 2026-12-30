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

// ── Spot-flow OBSERVATION (Option A trial): display only, engine untouched ──
// Synthetic daily klines: quoteVolume k[7], takerBuyQuote k[10].
const kl = (date, qv, tbq) => [Date.parse(date + 'T00:00:00Z'), '1', '1', '1', '1',
  '0', 0, String(qv), 0, '0', String(tbq), '0'];
const spotKl = write('spot.json', [
  kl('2026-12-14', 4e9, 2.4e9),   // extra day: only the last 5 completed count
  kl('2026-12-15', 2e9, 1.2e9),   // +400M
  kl('2026-12-16', 2e9, 0.8e9),   // -400M
  kl('2026-12-17', 1e9, 0.5e9),   //    0M (balanced day is a valid zero)
  kl('2026-12-18', 3e9, 1.65e9),  // +300M
  kl('2026-12-19', 2e9, 1.05e9),  // +100M
  kl('2026-12-20', 9e9, 9e9),     // forming day: must be excluded
]);
function runSpot(name, prevPath, spotPath) {
  const out = path.join(TMP, name + '.json');
  const argv = [COLLECTOR, '--bars', bD, '--today', '2026-12-20',
    '--now', '2026-12-20T07:00:00Z', '--out', out];
  if (prevPath) argv.push('--prev', prevPath);
  if (spotPath) argv.push('--spot', spotPath);
  execFileSync('node', argv, { stdio: 'pipe' });
  return load(out);
}
const noObs = runSpot('s_noobs', sBase, null);
const obs = runSpot('s_obs', sBase, spotKl);
const o = obs.spot_flow_observation;
assert.ok(o && o.mode === 'observation', 'observation recorded');
assert.deepEqual(o.days.map(d => d.delta_usdt_m), [400, -400, 0, 300, 100],
  'per-day taker delta = 2*takerBuyQuote - quoteVolume (USDT), forming day excluded');
assert.equal(o.total_usdt_m, 400);
assert.match(o.venue, /single venue/);
assert.match(o.basis, /USDT/, 'basis names the quote unit');
// Trial accounting: only days on/after the actual start qualify — the 4 seed
// days before observation_started (2026-12-19) are excluded. 1 of 30 days
// qualifies, so completion projects 29 days past the current expected date,
// and the trial is not complete.
assert.equal(o.observation_started, '2026-12-19');
assert.equal(o.required_days, 30);
assert.equal(o.qualifying_days, 1, 'seed days before the trial start do not qualify');
assert.equal(o.observe_until, '2027-01-17', 'projected completion = expected + days still needed');
assert.equal(o.trial_complete, false);
// Engine isolation: the result (signal, context, brief) must be byte-identical
// with and without the observation — it can never move the action.
const core = s => JSON.stringify({ r: s.result, b: s.brief });
assert.equal(core(obs), core(noObs), 'observation never reaches the engine');
assert.ok(obs.result.context.missing.includes('spot flow'),
  'demand input still reads missing - BUY/SELL confirmation stays impossible');

// Five-day validation: the window must be exactly the 5 consecutive completed
// UTC days ending yesterday — a gap, a duplicated day, an impossible
// takerBuy > quoteVolume, or a feed that stops early all reject the window
// (held+stale with a previous observation, absent without one).
const klDrop = d => JSON.parse(fs.readFileSync(spotKl, 'utf8'))
  .filter(k => new Date(k[0]).toISOString().slice(0, 10) !== d);
const gap = runSpot('s_gap', write('prev_gap.json', obs), write('spot_gap.json', klDrop('2026-12-17')));
assert.equal(gap.spot_flow_observation.stale, true, 'gap day -> held, not mislabelled');
assert.equal(gap.spot_flow_observation.total_usdt_m, o.total_usdt_m);
const stale5 = runSpot('s_stale5', null, write('spot_stale.json', klDrop('2026-12-19')));
assert.equal(stale5.spot_flow_observation, null,
  'feed ending before yesterday is not presented as the last 5 days');
const dup = JSON.parse(fs.readFileSync(spotKl, 'utf8'));
dup.push(dup[2].slice());
assert.equal(runSpot('s_dup', null, write('spot_dup.json', dup)).spot_flow_observation,
  null, 'duplicated day rejected');
const bad = JSON.parse(fs.readFileSync(spotKl, 'utf8'));
bad[3][10] = String(2e9);                       // takerBuyQuote > quoteVolume
assert.equal(runSpot('s_bad', null, write('spot_bad.json', bad)).spot_flow_observation,
  null, 'takerBuy above total volume rejected');

// Strict volume parsing: null, blank and zero volumes are MISSING data and
// must reject the window (never coerce to a zero flow) — with no previous
// observation the snapshot carries none at all.
for (const [label, value, idx] of [
  ['null quoteVolume', null, 7],
  ['blank takerBuyQuote', '  ', 10],
  ['zero quoteVolume', '0', 7],
  ['non-numeric quoteVolume', 'n/a', 7],
]) {
  const broken = JSON.parse(fs.readFileSync(spotKl, 'utf8'));
  broken[3][idx] = value;                       // 2026-12-17, inside the window
  const s = runSpot('s_' + idx + String(label).replace(/\W/g, ''), null,
    write(`spot_${label.replace(/\W/g, '_')}.json`, broken));
  assert.equal(s.spot_flow_observation, null, label + ' -> window rejected, never zero');
}

// USDT accuracy: the 5-day total comes from the unrounded USDT deltas and is
// rounded once — five days of +140k USDT each total 0.7M, not the 0.5M a sum
// of per-day-rounded (0.1M) values would give.
const tiny = ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19']
  .map(d => kl(d, 2e9, 1e9 + 70000));
const prec = runSpot('s_prec', null, write('spot_prec.json', tiny)).spot_flow_observation;
assert.equal(prec.total_usdt_m, 0.7, 'total computed from raw USDT, rounded once');
assert.deepEqual(prec.days.map(d => d.delta_usdt_m), [0.1, 0.1, 0.1, 0.1, 0.1]);

// Persistence: start date carries across runs; a feed-down run holds values.
const obs2 = runSpot('s_obs2', write('prev_obs.json', obs), spotKl);
assert.equal(obs2.spot_flow_observation.observation_started, o.observation_started);
const held = runSpot('s_obs3', write('prev_obs2.json', obs), null);
assert.equal(held.spot_flow_observation.total_usdt_m, o.total_usdt_m, 'held on feed failure');
assert.equal(held.spot_flow_observation.stale, true);

// Persistent 30-day log: every observed completed day accumulates, one entry
// per date, surviving reruns (idempotent), feed-down runs (held) and the next
// day's run (grows by the new day), so the trial ends with a reviewable record.
assert.deepEqual(o.log.map(e => e.date),
  ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19'],
  'first run seeds the log with its window');
assert.equal(o.log_days, 5);
assert.deepEqual(obs2.spot_flow_observation.log, o.log, 'same-date rerun leaves the log unchanged');
assert.deepEqual(held.spot_flow_observation.log, o.log, 'feed-down run holds the log');
const spotKl2 = write('spot2.json', [                       // next day's fetch window
  kl('2026-12-16', 2e9, 0.8e9),   // -400M
  kl('2026-12-17', 1e9, 0.5e9),   //    0M
  kl('2026-12-18', 3e9, 1.65e9),  // +300M
  kl('2026-12-19', 2e9, 1.05e9),  // +100M
  kl('2026-12-20', 4e9, 2.1e9),   // +200M (newly completed day)
  kl('2026-12-21', 9e9, 9e9),     // forming day: excluded
]);
const outNext = path.join(TMP, 's_next.json');
execFileSync('node', [COLLECTOR, '--bars', bD1, '--today', '2026-12-21',
  '--now', '2026-12-21T07:00:00Z', '--out', outNext,
  '--prev', write('prev_next.json', obs), '--spot', spotKl2], { stdio: 'pipe' });
const nextObs = load(outNext).spot_flow_observation;
assert.deepEqual(nextObs.log.map(e => e.date),
  ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20'],
  'next day appends exactly the new completed day');
assert.equal(nextObs.log_days, 6);
assert.equal(nextObs.log[5].delta_usdt_m, 200);
assert.equal(nextObs.observation_started, o.observation_started, 'trial start never moves');
assert.equal(nextObs.qualifying_days, 2);
assert.equal(nextObs.observe_until, '2027-01-17',
  'with no missed day the projected completion holds steady');

// Automatic extension: a missed collection day (outside any later 5-day
// window) lowers the qualifying count, so the projected completion moves out
// by exactly the missed day; it is never shortened.
const spotKl3 = write('spot3.json', [
  kl('2026-12-21', 2e9, 1.2e9), kl('2026-12-22', 2e9, 0.8e9), kl('2026-12-23', 1e9, 0.5e9),
  kl('2026-12-24', 3e9, 1.65e9), kl('2026-12-25', 2e9, 1.05e9), kl('2026-12-26', 9e9, 9e9),
]);
const bGap = write('bars_gap.json', mkBars('2026-12-25', [floor - 900, floor - 950, floor - 940]));
const outGap = path.join(TMP, 's_gaprun.json');
execFileSync('node', [COLLECTOR, '--bars', bGap, '--today', '2026-12-26',
  '--now', '2026-12-26T07:00:00Z', '--out', outGap,
  '--prev', write('prev_gaprun.json', obs), '--spot', spotKl3], { stdio: 'pipe' });
const gapObs = load(outGap).spot_flow_observation;
assert.deepEqual(gapObs.log.map(e => e.date).slice(-6),
  ['2026-12-19', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'],
  '2026-12-20 was never collected and stays out of the record');
assert.equal(gapObs.qualifying_days, 6, 'the missed day does not qualify');
assert.equal(gapObs.observe_until, '2027-01-18',
  'projected completion extended by exactly the missed day');

// Trial completion: 30 qualifying days flag trial_complete, observe_until
// fixes to the day the requirement was met, the log freezes as the trial's
// record on later runs — and the engine still never sees any of it.
const histLog = [];
for (let t = Date.parse('2026-11-20T00:00:00Z'); t <= Date.parse('2026-12-19T00:00:00Z'); t += 86400000)
  histLog.push({ date: new Date(t).toISOString().slice(0, 10), delta_usdt_m: 1 });
const prevFull = { spot_flow_observation: {
  mode: 'observation', observation_started: '2026-11-20', log: histLog } };
const full = runSpot('s_full', write('prev_full.json', prevFull), spotKl);
const fullNoSpot = runSpot('s_fullnospot', write('prev_full2.json', prevFull), null);
const fo = full.spot_flow_observation;
assert.equal(fo.qualifying_days, 30);
assert.equal(fo.trial_complete, true);
assert.equal(fo.observe_until, '2026-12-19', 'completion date = 30th qualifying day');
assert.equal(core(full), core(fullNoSpot), 'a complete trial still never reaches the engine');
assert.ok(full.result.context.missing.includes('spot flow'),
  'spot flow is never auto-activated: still a missing input after completion');
const outFroz = path.join(TMP, 's_frozen.json');
execFileSync('node', [COLLECTOR, '--bars', bD1, '--today', '2026-12-21',
  '--now', '2026-12-21T07:00:00Z', '--out', outFroz,
  '--prev', write('prev_frozen.json', full), '--spot', spotKl2], { stdio: 'pipe' });
const froz = load(outFroz).spot_flow_observation;
assert.deepEqual(froz.log, fo.log, 'completed trial log is frozen');
assert.equal(froz.trial_complete, true);
assert.equal(froz.observe_until, '2026-12-19', 'completion date stable after the trial');

fs.rmSync(TMP, { recursive: true, force: true });
console.log('check-collector: all range-persistence and observation cases passed');
