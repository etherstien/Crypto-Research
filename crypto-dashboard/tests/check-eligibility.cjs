// Regression tests for the shared market-eligibility check (web/eligibility.js)
// that gates watchlist BUY upgrades. Run: node check-eligibility.cjs
const { marketEligibility } = require('../../web/eligibility.js');
const assert = require('node:assert/strict');

const NOW = Date.parse('2026-12-30T12:00:00Z');
const d = n => { // n days before NOW, formatted like the cycle payload's dates
  const t = new Date(NOW - n * 86400000);
  return t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
};
const etf5 = vals => vals.map((v, i) => ({ date: d(vals.length - i), net_usd_m: v }));

function payload(patch = {}) {
  const base = {
    rules_version: 2,
    generated_at: new Date(NOW - 6 * 3600000).toISOString().slice(0, 19) + '+00:00',
    gates: {
      killed: false, all_closed: false, closed: 1,
      gates: [{ key: 'g1', status: 'CLOSED' }, { key: 'g2', status: 'OPEN' },
              { key: 'g3', status: 'OPEN' }, { key: 'g4', status: 'OPEN' }],
    },
    metrics: { etf_last5: etf5([120, 80, -30, 200, 50]) },  // net +420
  };
  return Object.assign(JSON.parse(JSON.stringify(base)), patch);
}
const run = p => marketEligibility(p, NOW);
const blocked = (p, why) => { const r = run(p); assert.equal(r.eligible, false, why + ' -> ' + JSON.stringify(r)); return r; };

// Baseline: the reviewer's qualified case — G1 CLOSED, all_closed false,
// killed false, five current valid net-positive sessions -> eligible, path B.
let r = run(payload());
assert.equal(r.eligible, true); assert.match(r.path, /range breakout/);

// Path A: all four gates closed (and which path is reported)
r = run(payload({ gates: { killed: false, all_closed: true, closed: 4,
  gates: [{key:'g1',status:'CLOSED'},{key:'g2',status:'CLOSED'},{key:'g3',status:'CLOSED'},{key:'g4',status:'CLOSED'}] } }));
assert.equal(r.eligible, true); assert.match(r.path, /all four/);

// Each of these must independently block BUY:
blocked(null, 'missing cycle.json');
blocked(payload({ rules_version: undefined }), 'previous rule set');
blocked(payload({ rules_version: 1 }), 'rules version 1');
blocked(payload({ generated_at: undefined }), 'no timestamp');
blocked(payload({ generated_at: new Date(NOW - 48 * 3600000).toISOString() }), 'stale payload (48h)');
let p = payload(); p.gates.killed = undefined; blocked(p, 'unknown kill check');
p = payload(); p.gates.killed = true; blocked(p, 'killed');
p = payload(); p.gates.killed = true; p.gates.all_closed = true; blocked(p, 'contradictory state');
p = payload(); p.gates.gates = []; blocked(p, 'malformed gates');
p = payload(); p.gates.gates[0].status = 'OPEN'; blocked(p, 'g1 not closed');
p = payload(); p.metrics.etf_last5 = etf5([300]); blocked(p, 'single positive session');
p = payload(); p.metrics.etf_last5 = etf5([120, 80, -30, 200, 50]); p.metrics.etf_last5[2].net_usd_m = null;
blocked(p, 'missing amount');
p = payload(); p.metrics.etf_last5 = Array(5).fill({ date: d(1), net_usd_m: 100 });
blocked(p, 'five duplicated dates');
p = payload(); p.metrics.etf_last5 = etf5([10, 10, 10, 10, -80]); blocked(p, 'net negative');
p = payload(); p.metrics.etf_last5 = etf5([10, 10, 10, 10, -40]); blocked(p, 'net exactly zero');
p = payload(); p.metrics.etf_last5 = [15, 14, 13, 12, 11].map(n => ({ date: d(n), net_usd_m: 100 }));
blocked(p, 'sessions stale (newest 11 days old)');

// A real reported zero is a valid session (net still positive overall).
p = payload(); p.metrics.etf_last5 = etf5([120, 0, 80, 0, 50]);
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
