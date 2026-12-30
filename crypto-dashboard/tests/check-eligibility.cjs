// Regression tests for the shared market-eligibility check (web/eligibility.js)
// that gates watchlist BUY upgrades. Run: node check-eligibility.cjs
const elig = require('../../web/eligibility.js');
const { marketEligibility } = elig;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const NOW = Date.parse('2026-12-30T12:00:00Z');

// The known-positive window for a 2026-12-30 scan, from farside.co.uk/btc/
// displayed daily totals (USD millions, rounded) — reviewer-supplied reference.
// Dec 25 was the Christmas closure, Dec 26-27 a weekend: five SESSIONS, not
// five calendar days. Net +359.3.
const FARSIDE_5 = [
  { date: '22 Dec 2026', net_usd_m: -77.3 },
  { date: '23 Dec 2026', net_usd_m: 19.8 },
  { date: '24 Dec 2026', net_usd_m: 281.7 },
  { date: '28 Dec 2026', net_usd_m: 147.8 },
  { date: '29 Dec 2026', net_usd_m: -12.7 },
];
const withVals = vals => FARSIDE_5.map((f, i) => ({ date: f.date, net_usd_m: vals[i] }));

function payload(patch = {}) {
  const base = {
    rules_version: 2,
    generated_at: new Date(NOW - 6 * 3600000).toISOString().slice(0, 19) + '+00:00',
    gates: {
      killed: false, kill_evaluated: true, all_closed: false, closed: 1,
      gates: [{ key: 'g1', status: 'CLOSED' }, { key: 'g2', status: 'OPEN' },
              { key: 'g3', status: 'OPEN' }, { key: 'g4', status: 'OPEN' }],
    },
    metrics: {
      etf_last5: JSON.parse(JSON.stringify(FARSIDE_5)),
      etf_window: { status: 'ok', reason: '5 consecutive sessions ending 2026-12-29',
                    expected_latest: '2026-12-29' },
    },
  };
  return Object.assign(JSON.parse(JSON.stringify(base)), patch);
}
const run = p => marketEligibility(p, NOW);
const blocked = (p, why) => { const r = run(p); assert.equal(r.eligible, false, why + ' -> ' + JSON.stringify(r)); return r; };

// ── Calendar table must be IDENTICAL to cycle_monitor.py's ──
const py = fs.readFileSync(path.join(__dirname, '..', 'cycle_monitor.py'), 'utf8');
const pyBlock = /NYSE_HOLIDAYS\s*=\s*\{([\s\S]*?)\}/.exec(py);
assert.ok(pyBlock, 'NYSE_HOLIDAYS not found in cycle_monitor.py');
const pyDates = (pyBlock[1].match(/\d{4}-\d{2}-\d{2}/g) || []).sort();
const jsDates = elig.ELIG_NYSE_HOLIDAYS.slice().sort();
assert.deepEqual(jsDates, pyDates, 'JS and Python holiday tables diverge');
assert.ok(new Set(jsDates).size === jsDates.length, 'duplicate holiday entries');

// ── Baseline: the reviewer's published Farside window -> eligible, path B ──
let r = run(payload());
assert.equal(r.eligible, true, JSON.stringify(r));
assert.match(r.path, /range breakout/);
assert.match(r.path, /\+359M/);

// Path A: all four gates closed (and which path is reported)
r = run(payload({ gates: { killed: false, kill_evaluated: true, all_closed: true, closed: 4,
  gates: [{key:'g1',status:'CLOSED'},{key:'g2',status:'CLOSED'},{key:'g3',status:'CLOSED'},{key:'g4',status:'CLOSED'}] } }));
assert.equal(r.eligible, true); assert.match(r.path, /all four/);

// ── The former positive fixture is now a REJECTION: five distinct ordered
// calendar dates spanning Christmas + a weekend are not five sessions. ──
let p = payload();
p.metrics.etf_last5 = ['25 Dec 2026', '26 Dec 2026', '27 Dec 2026', '28 Dec 2026', '29 Dec 2026']
  .map(date => ({ date, net_usd_m: 100 }));
r = blocked(p, 'consecutive CALENDAR days spanning holiday+weekend');
assert.match(r.reasons[0], /not a US trading session/);

// ── Session-calendar rejections ──
p = payload(); p.metrics.etf_last5[0].date = '21 Dec 2026';           // Mon, but then 21->23 gap
blocked(p, 'missing intervening session (Dec 22)');
p = payload(); p.metrics.etf_last5[4].date = '31 Dec 2026';           // future vs scan + gap
blocked(p, 'future session date');
p = payload(); p.metrics.etf_last5 = ['15','16','17','18','21'].map(dd =>
  ({ date: `${dd} Dec 2026`, net_usd_m: 100 }));
p.metrics.etf_window = { status: 'ok' };                               // even if producer claimed ok
r = blocked(p, 'stale window (newest 9 days before scan)');
p = payload(); p.metrics.etf_last5 = ['28 Dec 2029','29 Dec 2029','30 Dec 2029','31 Dec 2029','01 Jan 2030']
  .map(date => ({ date, net_usd_m: 100 }));
r = blocked(p, 'dates outside the calendar table');
assert.match(r.reasons[0], /calendar table/);
p = payload(); p.metrics.etf_window = { status: 'unknown', reason: 'pending publication' };
r = blocked(p, 'producer could not establish the window');
assert.match(r.reasons[0], /pending publication/);
p = payload(); delete p.metrics.etf_window;
blocked(p, 'producer window verdict missing');

// ── Gate-structure verification (the summary is never trusted) ──
// Fresh v2 payload, killed=false, all_closed=true, four OPEN gates, closed=4:
// the aggregate lies about every gate — must fail.
p = payload();
p.gates = { killed: false, kill_evaluated: true, all_closed: true, closed: 4,
  gates: [{key:'g1',status:'OPEN'},{key:'g2',status:'OPEN'},{key:'g3',status:'OPEN'},{key:'g4',status:'OPEN'}] };
r = blocked(p, 'all_closed claimed over four OPEN gates');
assert.match(r.reasons[0], /contradicts|contradictory/);
p = payload(); p.gates.closed = 3; blocked(p, 'closed count contradicts statuses');
p = payload(); p.gates.gates[1] = { key: 'g1', status: 'OPEN' }; blocked(p, 'duplicate g1, missing g2');
p = payload(); p.gates.gates[2] = { key: 'g3', status: 'MAYBE' }; blocked(p, 'unrecognized status');
p = payload(); p.gates.gates = p.gates.gates.slice(0, 3); blocked(p, 'three gates');
p = payload(); p.gates.gates.push({ key: 'g5', status: 'OPEN' }); blocked(p, 'five gates');

// ── Kill-check validity: unevaluated is unknown, never clear ──
p = payload(); p.gates.kill_evaluated = undefined;
r = blocked(p, 'kill check not evaluated (field missing)');
assert.match(r.reasons[0], /not evaluated/);
p = payload(); p.gates.kill_evaluated = false;
blocked(p, 'kill check not evaluated (fallback/missing input at scan)');
p = payload(); p.gates.killed = undefined; blocked(p, 'unknown kill state');
p = payload(); p.gates.killed = true; blocked(p, 'killed');
p = payload(); p.gates.killed = true; p.gates.all_closed = true;
p.gates.gates.forEach(g => g.status = 'CLOSED'); p.gates.closed = 4;
blocked(p, 'contradictory killed + all_closed');

// ── Original matrix (payload hygiene, flows) ──
blocked(null, 'missing cycle.json');
blocked(payload({ rules_version: undefined }), 'previous rule set');
blocked(payload({ rules_version: 1 }), 'rules version 1');
blocked(payload({ generated_at: undefined }), 'no timestamp');
blocked(payload({ generated_at: new Date(NOW - 48 * 3600000).toISOString() }), 'stale payload (48h)');
p = payload(); p.gates.gates[0].status = 'OPEN'; p.gates.closed = 0; blocked(p, 'g1 not closed');
p = payload(); p.metrics.etf_last5 = p.metrics.etf_last5.slice(0, 1); blocked(p, 'single session');
p = payload(); p.metrics.etf_last5[2].net_usd_m = null; blocked(p, 'missing amount');
p = payload(); p.metrics.etf_last5 = Array(5).fill({ date: '29 Dec 2026', net_usd_m: 100 });
blocked(p, 'five duplicated dates');
p = payload(); p.metrics.etf_last5 = withVals([10, 10, 10, 10, -80]); blocked(p, 'net negative');
p = payload(); p.metrics.etf_last5 = withVals([10, 10, 10, 10, -40]); blocked(p, 'net exactly zero');

// A real reported zero is a valid session (net still positive overall).
p = payload(); p.metrics.etf_last5 = withVals([120, 0, 80, 0, 50]);
assert.equal(run(p).eligible, true, 'reported zeros are valid');

// Boundary: exactly at the age limit passes, just over fails.
p = payload({ generated_at: new Date(NOW - 36 * 3600000 + 60000).toISOString() });
assert.equal(run(p).eligible, true, '36h boundary inside');
p = payload({ generated_at: new Date(NOW - 36 * 3600000 - 60000).toISOString() });
assert.equal(run(p).eligible, false, '36h boundary outside');

// Old cached data returned after a failed scan = stale generated_at (covered),
// and a frozen result still names the reason.
r = blocked(payload({ generated_at: new Date(NOW - 72 * 3600000).toISOString() }), 'old cache');
assert.match(r.reasons[0], /stale/);

console.log('check-eligibility: all cases passed');
