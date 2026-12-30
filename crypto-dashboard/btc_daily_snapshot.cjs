/*
  BTC daily signal snapshot (server side).
  Runs in the nightly workflow after the cycle monitor, computes the v1.2
  research signal from completed daily candles, and writes web/btc-daily.json
  for the frontend card. No orders are placed; this is a dated research
  snapshot the page renders read-only.

  Usage (CI):      node crypto-dashboard/btc_daily_snapshot.cjs
  Offline test:    node btc_daily_snapshot.cjs --bars bars.json \
                     [--cycle cycle.json] [--prev prev-snapshot.json] \
                     [--today YYYY-MM-DD] --out out.json

  Input contract (see web/btc-daily.js):
  - Bars: Binance mirror daily BTCUSDT klines, oldest first; the last
    (forming) candle is dropped. expectedDate is derived from the clock
    (yesterday UTC), never from the data: if the feed is stale the engine
    returns DATA HOLD and the card shows UNAVAILABLE rather than an old call.
  - Range: high/low of 20 completed days frozen 2 days before the signal,
    kept (frozen) until it breaks or expires at 30 days; retired ranges are
    archived in the snapshot. The confirmation days are never in the range.
  - Flows: etfNet5Sessions = sum of the 5 completed US spot-ETF sessions the
    cycle monitor collected (Farside). spotCvd5d has NO free verified feed in
    this project, so it is OMITTED (never zero-filled) — the engine reports
    demand UNKNOWN and a breakout can reach at most INCOMPLETE, by design.
  - Leverage: oiBtc7dChange = the cycle payload's BTC-terms 7d OI change.
    fundingHot approximates "funding hot" as 30d annualised funding > 20%
    (the cycle monitor's own overheated threshold); the trailing-90-day
    percentile the brief suggests needs funding history we don't store yet.
  - realizedCap30dChange: no feed wired yet — omitted, so long-term trend
    can read FALLING TREND / TRANSITION but never claims capital growth.
*/
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { btcSignal, btcBrief } = require(path.join(__dirname, '..', 'web', 'btc-daily.js'));

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const WEB = path.join(__dirname, '..', 'web');
const OUT = args.out || path.join(WEB, 'btc-daily.json');

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'dashboard-research/1.0' } });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}

async function fetchBars() {
  if (args.bars) return JSON.parse(fs.readFileSync(args.bars, 'utf8'));
  // Same mirror order as cycle_monitor.py: data-api.binance.vision is not
  // geo-blocked from US CI runners; api.binance.com returns 451 there.
  let kl = null;
  for (const host of ['https://data-api.binance.vision', 'https://api.binance.com']) {
    try {
      kl = await getJson(`${host}/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=600`);
      if (Array.isArray(kl) && kl.length) break;
    } catch { kl = null; }
  }
  if (!Array.isArray(kl) || !kl.length) return null;
  return kl.map(k => ({
    date: new Date(k[0]).toISOString().slice(0, 10),
    open: +k[1], high: +k[2], low: +k[3], close: +k[4],
  }));
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function buildContext(bars, expectedDate, cycle, prev) {
  const ctx = { asOf: expectedDate };
  const end = bars.length - 1;

  // --- frozen 20-day range -------------------------------------------------
  // Valid window for rangeSetOn per the engine: bars[end-30 .. end-2].
  const validDates = new Set(bars.slice(end - 30, end - 1).map(b => b.date));
  const prevResult = prev && prev.result;
  const prevRange = prevResult && prevResult.context && prevResult.context.range;
  const prevState = prevResult && prevResult.context && prevResult.context.priceState;
  const rangeBroken = prevState === 'BREAKDOWN' || prevState === 'TWO CLOSES ABOVE';
  const history = Array.isArray(prev && prev.range_history) ? prev.range_history.slice(-19) : [];
  let range = null;
  if (prevRange && validDates.has(prevRange.rangeSetOn) && !rangeBroken) {
    range = prevRange;                       // keep the frozen range
  } else {
    if (prevRange) history.push({ ...prevRange, retired: expectedDate,
      reason: rangeBroken ? prevState : 'expired' });
    const win = bars.slice(end - 21, end - 1);   // 20 completed days, ends 2 days back
    range = {
      floor: Math.min(...win.map(b => b.low)),
      ceiling: Math.max(...win.map(b => b.high)),
      rangeSetOn: win[win.length - 1].date,
    };
  }
  Object.assign(ctx, range);

  // --- flows / leverage from the cycle payload -----------------------------
  const met = (cycle && cycle.metrics) || {};
  const etf5 = Array.isArray(met.etf_last5) ? met.etf_last5 : [];
  if (etf5.length === 5 && etf5.every(f => Number.isFinite(f.net_usd_m)))
    ctx.etfNet5Sessions = etf5.reduce((s, f) => s + f.net_usd_m, 0) * 1e6;
  const drv = cycle && cycle.gates && cycle.gates.drivers;
  if (drv && Number.isFinite(drv.oi_7d)) ctx.oiBtc7dChange = drv.oi_7d;
  const funding = drv && drv.funding_14d_ann_pct != null ? drv.funding_14d_ann_pct
    : met.funding_30d_ann_pct;
  if (Number.isFinite(funding)) ctx.fundingHot = funding > 20;
  // spotCvd5d, realizedCap30dChange: intentionally omitted (no verified feed).

  return { ctx, history };
}

async function main() {
  const todayStr = args.today || new Date().toISOString().slice(0, 10);
  const expected = new Date(Date.parse(todayStr + 'T00:00:00Z') - 86400000)
    .toISOString().slice(0, 10);               // last fully completed UTC day

  let bars = await fetchBars();
  if (Array.isArray(bars) && bars.length && bars[bars.length - 1].date >= todayStr)
    bars = bars.slice(0, -1);                  // drop the forming candle

  const cycle = args.cycle ? readJson(args.cycle) : readJson(path.join(WEB, 'cycle.json'));
  const prev = args.prev ? readJson(args.prev) : readJson(OUT);

  let result, history = [];
  if (!Array.isArray(bars) || bars.length < 231) {
    result = { status: 'DATA HOLD', reason: 'Price feed unavailable or too short' };
  } else {
    const built = buildContext(bars, expected, cycle, prev);
    history = built.history;
    result = btcSignal(bars, expected, { context: built.ctx });
  }
  const brief = btcBrief(result, expected);
  const snapshot = {
    generated_at: new Date().toISOString().slice(0, 19) + '+00:00',
    expectedDate: expected,
    engine_version: '1.2',
    result,
    brief,                                     // server-side render, for diffing/logs
    range_history: history,
  };
  fs.writeFileSync(OUT, JSON.stringify(snapshot));
  console.log(`btc-daily: ${brief.signal} (${result.status}) asOf ${expected}` +
    (result.context ? ` coverage ${result.context.coverage} missing [${result.context.missing}]` : ''));
  // Never fail the workflow: an UNAVAILABLE card is the designed degraded state.
}

main().catch(e => { console.error('btc_daily_snapshot:', e.message); process.exitCode = 0; });
