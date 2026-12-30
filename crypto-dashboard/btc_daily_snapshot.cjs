/*
  BTC daily signal snapshot (server side).
  Runs in the nightly workflow after the cycle monitor, computes the v1.2
  research signal from completed daily candles, and writes web/btc-daily.json
  for the frontend card. No orders are placed; this is a dated research
  snapshot the page renders read-only.

  Usage (CI):      node crypto-dashboard/btc_daily_snapshot.cjs
  Offline test:    node btc_daily_snapshot.cjs --bars bars.json \
                     [--cycle cycle.json] [--prev prev-snapshot.json] \
                     [--today YYYY-MM-DD] [--now ISO] --out out.json

  Contracts (see web/btc-daily.js and the Dec-30 follow-up review):
  - History: one instrument and venue only - BTCUSDT daily on the Binance
    mirror, UTC day boundary - kept as an incremental validated series in
    crypto-dashboard/btc_history.json (paginated seed from 2017-08, dedup,
    contiguity check, forming bar never stored). The research reference
    btc.csv (BTC/USD composite) is a different series and is never spliced
    in, so live percentages and the dated replay can legitimately differ.
  - expectedDate comes from the clock (yesterday UTC), never from the data:
    a stale feed reads DATA HOLD / UNAVAILABLE, not an old call.
  - Range: high/low of 20 completed days frozen 2 days before the signal.
    The frozen range and its archive persist at the snapshot's top level,
    independent of whether the run produced a valid result; the range
    rotates at most once per NEW decision date (same-date reruns are
    idempotent), renews only after a confirmed break (BREAKDOWN or TWO
    CLOSES ABOVE - a first close above does not reset resistance) or
    30-day expiry, and each retirement records the reason and date.
  - Cycle-derived context (ETF sessions, BTC-terms OI, funding) is used
    only when the cycle payload is rules_version >= 2 and generated within
    36h; its generated_at is recorded as input_asof and the inputs are
    otherwise left unknown, never stamped as current.
  - Funding proxy: ONE documented proxy - metrics.funding_30d_ann_pct > 20
    (the monitor's overheated threshold, 30-day lookback) - recorded in the
    snapshot as funding_proxy. The brief's trailing-90-day percentile needs
    funding history we don't store yet.
  - spotCvd5d and realizedCap30dChange have no verified feed: omitted,
    never zero-filled. Demand reads UNKNOWN, a breakout caps at INCOMPLETE,
    and the long-term label can never claim capital growth.
*/
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { btcSignal, btcBrief } = require(path.join(__dirname, '..', 'web', 'btc-daily.js'));
const { eligParseSessionDate, eligIsSession, eligNextSession } =
  require(path.join(__dirname, '..', 'web', 'eligibility.js'));

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const WEB = path.join(__dirname, '..', 'web');
const OUT = args.out || path.join(WEB, 'btc-daily.json');
const HISTORY = args.history || path.join(__dirname, 'btc_history.json');
const CYCLE_MAX_AGE_H = 36;
const ETF_MAX_LAG_D = 7;

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'dashboard-research/1.0' } });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}

async function fetchKlines(startMs) {
  // Same mirror order as cycle_monitor.py: data-api.binance.vision is not
  // geo-blocked from US CI runners; api.binance.com returns 451 there.
  for (const host of ['https://data-api.binance.vision', 'https://api.binance.com']) {
    try {
      const kl = await getJson(`${host}/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=1000` +
        (startMs ? `&startTime=${startMs}` : ''));
      if (Array.isArray(kl)) return kl;
    } catch { /* try next host */ }
  }
  return null;
}

function toBar(k) {
  return { date: new Date(k[0]).toISOString().slice(0, 10),
           open: +k[1], high: +k[2], low: +k[3], close: +k[4] };
}

// ── Spot-flow OBSERVATION (owner-approved 30-day trial, Option A) ──────────
// Binance daily klines carry USDT quote volume (k[7]) and taker-buy quote
// volume (k[10]); taker sell = quoteVolume - takerBuyQuote, so the day's
// taker net flow in USDT is 2*takerBuyQuote - quoteVolume with no trade-level
// paging. This is a SINGLE-VENUE read (Binance BTCUSDT spot), labelled as
// such — never "market spot flow" — and in observation mode it is stored and
// displayed only: it is NOT handed to the engine, so demand stays UNKNOWN and
// neither a confirmed BUY nor a confirmed SELL can fire from it. Feeding it
// into context.spotCvd5d requires owner approval and an engine-semantics
// review after the observation window.
const OBS_TRIAL_DAYS = 30;
const OBS_NOTE = 'observation only - not in the signal; spot flow still counts as a '
  + 'missing input; cannot activate BUY or SELL until approved';

// Strict volume parse: null, blank, non-numeric or negative values are
// rejected as MISSING before any numeric conversion — JavaScript's +null and
// +'' coerce to 0, and missing data must never become a zero flow.
function parseVol(v) {
  const n = typeof v === 'number' ? v
    : (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// Validated five-day window: exactly the 5 consecutive completed UTC days
// ending the day before todayStr, each date seen once in the feed, volumes
// strictly parsed (parseVol), quoteVolume positive (a zero-volume BTCUSDT day
// is encoded-missing, not data) and takerBuyQuote never above quoteVolume.
// Anything else returns null, so the snapshot holds the previous observation
// flagged stale instead of presenting a wrong, zero-filled or mislabelled
// window. The total is computed from the unrounded USDT deltas, rounded once.
function spotFlowFromKlines(kl, todayStr) {
  if (!Array.isArray(kl)) return null;
  const byDate = new Map();
  for (const k of kl) {
    if (!Array.isArray(k) || !Number.isFinite(+k[0])) return null;  // unreadable feed
    const date = new Date(+k[0]).toISOString().slice(0, 10);
    if (byDate.has(date)) return null;           // duplicated day: broken feed
    byDate.set(date, { qv: parseVol(k[7]), tbq: parseVol(k[10]) });
  }
  const end = Date.parse(todayStr + 'T00:00:00Z') - 86400000;
  const days = [];
  let totalUsdt = 0;
  for (let i = 4; i >= 0; i--) {                 // the 5 days ending yesterday UTC
    const date = new Date(end - i * 86400000).toISOString().slice(0, 10);
    const d = byDate.get(date);
    if (!d || d.qv === null || d.tbq === null || d.qv <= 0 || d.tbq > d.qv) return null;
    const deltaUsdt = 2 * d.tbq - d.qv;
    totalUsdt += deltaUsdt;
    days.push({ date, delta_usdt_m: Math.round(deltaUsdt / 1e6 * 10) / 10 });
  }
  return { days, total_usdt_m: Math.round(totalUsdt / 1e6 * 10) / 10 };
}

// Persistent trial log: one entry per observed completed day, newest run wins
// on a date, sorted, capped a little above the trial length. It rides inside
// spot_flow_observation, so a feed-down run holds it unchanged and a
// same-date rerun merges to the same bytes (reruns stay idempotent).
function mergeObservationLog(prevObs, days) {
  const byDate = new Map();
  for (const e of (prevObs && prevObs.log) || []) byDate.set(e.date, e.delta_usdt_m);
  for (const d of days) byDate.set(d.date, d.delta_usdt_m);
  return [...byDate.keys()].sort()
    .slice(-(OBS_TRIAL_DAYS + 10))
    .map(date => ({ date, delta_usdt_m: byDate.get(date) }));
}

// Trial accounting: the trial needs OBS_TRIAL_DAYS VALID daily observations
// counted from the actual trial start — log entries dated on/after
// observation_started. Seed days observed before the start don't qualify,
// duplicate runs can't double-count (the log holds one entry per date), and
// failed collection days simply have no entry (a day later backfilled by a
// valid 5-day window becomes a valid observation of that day). While fewer
// than OBS_TRIAL_DAYS days qualify, observe_until is the PROJECTED completion
// (expected + days still needed), so outages extend the period automatically;
// once enough days qualify, it fixes to the date the requirement was met and
// trial_complete is stamped. Completion only ever flags — activating spot
// flow in the signal still requires the owner's explicit approval.
function buildSpotObservation(flow, expected, prev) {
  const prevObs = prev && prev.spot_flow_observation;
  if (!flow) return prevObs ? {
    ...prevObs, stale: true,
    note: 'feed unavailable this run - held values, still NOT used by the signal',
  } : null;
  const started = (prevObs && prevObs.observation_started) || expected;
  // Once the trial has completed, the log is the trial's record and freezes:
  // later runs must not grow it into the capped merge and trim away early
  // qualifying days (which would un-complete a completed trial).
  const log = (prevObs && prevObs.trial_complete && Array.isArray(prevObs.log))
    ? prevObs.log : mergeObservationLog(prevObs, flow.days);
  const qualifying = log.filter(e => e.date >= started);
  const complete = qualifying.length >= OBS_TRIAL_DAYS;
  const observeUntil = complete
    ? qualifying[OBS_TRIAL_DAYS - 1].date
    : new Date(Date.parse(expected + 'T00:00:00Z')
        + (OBS_TRIAL_DAYS - qualifying.length) * 86400000).toISOString().slice(0, 10);
  return {
    mode: 'observation',
    venue: 'Binance BTCUSDT spot (single venue, ~1/3 of global spot)',
    basis: 'taker buy minus taker sell, USDT quote volume, daily klines, completed UTC days',
    window_days: 5,
    days: flow.days,
    total_usdt_m: flow.total_usdt_m,
    log,
    log_days: log.length,
    observation_started: started,
    required_days: OBS_TRIAL_DAYS,
    qualifying_days: qualifying.length,
    observe_until: observeUntil,
    trial_complete: complete,
    note: OBS_NOTE,
  };
}

function contiguous(bars) {
  for (let i = 1; i < bars.length; i++) {
    if (Date.parse(bars[i].date) - Date.parse(bars[i - 1].date) !== 86400000) return bars[i].date;
  }
  return null;
}

// Incremental validated history: seed with pagination when empty, else fetch
// from the last stored date; dedup by date, verify contiguity, never store
// the forming bar. On any validation failure, keep the old series untouched.
async function updateHistory(todayStr) {
  let hist = readJson(HISTORY);
  if (!Array.isArray(hist)) hist = [];
  let start = hist.length ? Date.parse(hist[hist.length - 1].date) + 86400000
                          : Date.parse('2017-08-17T00:00:00Z');   // BTCUSDT listing
  let fetched = 0;
  for (let page = 0; page < 8; page++) {                           // seed needs ~4
    if (start >= Date.now()) break;
    const kl = await fetchKlines(start);
    if (!Array.isArray(kl) || !kl.length) break;
    const bars = kl.map(toBar).filter(b => b.date < todayStr &&    // drop forming/today
      (!hist.length || b.date > hist[hist.length - 1].date));      // dedup
    if (!bars.length) break;
    for (const b of bars) {
      if (![b.open, b.high, b.low, b.close].every(x => Number.isFinite(x) && x > 0)) return hist;
    }
    if (hist.length &&
        Date.parse(bars[0].date) - Date.parse(hist[hist.length - 1].date) !== 86400000) {
      console.error('history gap at ' + bars[0].date + ' - keeping old series');
      return hist;
    }
    hist = hist.concat(bars);
    fetched += bars.length;
    if (kl.length < 1000) break;
    start = kl[kl.length - 1][0] + 86400000;
  }
  const bad = contiguous(hist);
  if (bad) { console.error('history not contiguous at ' + bad); return readJson(HISTORY) || []; }
  if (fetched) {
    try { fs.writeFileSync(HISTORY, JSON.stringify(hist)); } catch {}
    console.log(`history: +${fetched} bars, total ${hist.length} (${hist[0]?.date}..${hist[hist.length - 1]?.date})`);
  }
  return hist;
}

// The last SUCCESSFULLY processed decision date and the break state it ended
// in, read with legacy-snapshot fallbacks. A failed attempt's expectedDate
// never marks a day as processed: DATA HOLD snapshots carry these two fields
// forward unchanged, so the retirement a break earned survives an outage.
function decisionState(prevSnap) {
  if (!prevSnap) return { date: null, break_: null };
  if (typeof prevSnap.last_decision_date === 'string')
    return { date: prevSnap.last_decision_date, break_: prevSnap.pending_break || null };
  // pre-persistence snapshot: trust its expectedDate only if the run succeeded
  const ok = prevSnap.result && prevSnap.result.status === 'RESEARCH';
  const st = ok && prevSnap.result.context && prevSnap.result.context.priceState;
  return { date: ok ? prevSnap.expectedDate : null,
           break_: (st === 'BREAKDOWN' || st === 'TWO CLOSES ABOVE') ? st : null };
}

// Frozen range with idempotent persistence. prevSnap carries frozen_range and
// range_history at top level, surviving DATA HOLD runs. Range transitions are
// resolved only on a run with validated candles (the caller guarantees bars),
// keyed on the last successful decision date — reruns of an already-processed
// date reuse everything, and the rotation a confirmed break earns happens on
// the FIRST SUCCESSFUL run of a later date, outage or not.
function resolveRange(bars, expectedDate, prevSnap) {
  const end = bars.length - 1;
  const validDates = new Set(bars.slice(end - 30, end - 1).map(b => b.date));
  const history = Array.isArray(prevSnap && prevSnap.range_history)
    ? prevSnap.range_history.slice(-19) : [];
  const prevRange = (prevSnap && prevSnap.frozen_range) ||
    (prevSnap && prevSnap.result && prevSnap.result.context && prevSnap.result.context.range) || null;
  const prev = decisionState(prevSnap);

  // This decision date was already successfully processed: idempotent reuse.
  if (prev.date === expectedDate && prevRange)
    return { range: prevRange, history };

  const broke = prev.break_ === 'BREAKDOWN' || prev.break_ === 'TWO CLOSES ABOVE';
  if (prevRange && validDates.has(prevRange.rangeSetOn) && !broke)
    return { range: prevRange, history };                          // keep frozen

  if (prevRange) history.push({ ...prevRange, retired: expectedDate,
    reason: broke ? prev.break_ : 'expired' });
  const win = bars.slice(end - 21, end - 1);     // 20 completed days, ends 2 days back
  return {
    range: { floor: Math.min(...win.map(b => b.low)),
             ceiling: Math.max(...win.map(b => b.high)),
             rangeSetOn: win[win.length - 1].date },
    history,
  };
}

function cycleContext(cycle, nowMs) {
  // Returns { fields, input_asof, funding_proxy, omitted[] } - inputs are used
  // only from a current, current-rules payload; otherwise left unknown.
  const out = { fields: {}, input_asof: null, funding_proxy: null, omitted: [] };
  if (!cycle) { out.omitted.push('cycle.json unavailable'); return out; }
  if (!(cycle.rules_version >= 2)) { out.omitted.push('cycle payload from previous rule set'); return out; }
  const gen = Date.parse(cycle.generated_at || '');
  if (!Number.isFinite(gen)) { out.omitted.push('cycle payload has no valid timestamp'); return out; }
  if ((nowMs - gen) / 3600000 > CYCLE_MAX_AGE_H) {
    out.omitted.push(`cycle payload stale (${Math.round((nowMs - gen) / 3600000)}h)`); return out;
  }
  out.input_asof = cycle.generated_at;

  const met = cycle.metrics || {};
  // Same session-calendar validation as web/eligibility.js (shared helpers):
  // five actual, consecutive, published US trading sessions — plus the
  // producer's own window verdict. Anything else is unknown, never zero.
  const etf = Array.isArray(met.etf_last5) ? met.etf_last5 : [];
  const dts = etf.map(f => f && eligParseSessionDate(f.date));
  let etfOk = etf.length === 5 && dts.every(Number.isFinite)
    && dts.every(d => eligIsSession(d) === true)
    && etf.every(f => Number.isFinite(f.net_usd_m))
    && met.etf_window && met.etf_window.status === 'ok'
    && dts[4] <= gen && gen - dts[4] <= ETF_MAX_LAG_D * 86400000;
  for (let i = 1; etfOk && i < 5; i++)
    if (eligNextSession(dts[i - 1]) !== dts[i]) etfOk = false;
  if (etfOk) out.fields.etfNet5Sessions = etf.reduce((s, f) => s + f.net_usd_m, 0) * 1e6;
  else out.omitted.push('ETF sessions not a validated published-session window');

  const drv = cycle.gates && cycle.gates.drivers;
  if (drv && Number.isFinite(drv.oi_7d)) out.fields.oiBtc7dChange = drv.oi_7d;
  else out.omitted.push('BTC-terms 7d OI unavailable');

  const funding = met.funding_30d_ann_pct;                 // the ONE documented proxy
  if (Number.isFinite(funding)) {
    out.fields.fundingHot = funding > 20;
    out.funding_proxy = { source: 'metrics.funding_30d_ann_pct', lookback_days: 30,
      threshold_ann_pct: 20, value_ann_pct: funding, hot: funding > 20 };
  } else out.omitted.push('funding (30d annualised) unavailable');
  return out;
}

async function main() {
  const nowMs = args.now ? Date.parse(args.now) : Date.now();
  const todayStr = args.today || new Date(nowMs).toISOString().slice(0, 10);
  const expected = new Date(Date.parse(todayStr + 'T00:00:00Z') - 86400000)
    .toISOString().slice(0, 10);               // last fully completed UTC day

  let bars;
  if (args.bars) {
    bars = readJson(args.bars);                // null on failure -> DATA HOLD below
    if (Array.isArray(bars) && bars.length && bars[bars.length - 1].date >= todayStr)
      bars = bars.slice(0, -1);
  } else {
    bars = await updateHistory(todayStr);
  }
  // Observation-only spot flow: raw klines from --spot in offline runs, else
  // the last ~8 daily klines from the same mirror. Failure -> held/absent.
  const spotKl = args.spot ? readJson(args.spot)
    : (args.bars ? null : await fetchKlines(Date.now() - 8 * 86400000));
  const spotFlow = spotFlowFromKlines(spotKl, todayStr);

  const cycle = args.cycle ? readJson(args.cycle) : readJson(path.join(WEB, 'cycle.json'));
  const prev = args.prev ? readJson(args.prev) : readJson(OUT);

  let result, range = (prev && prev.frozen_range) || null,
      history = (prev && prev.range_history) || [],
      cctx = { input_asof: null, funding_proxy: null, omitted: [] };
  if (!Array.isArray(bars) || bars.length < 231) {
    // Feed failure: the frozen range, archive and decision state carry
    // forward untouched — this attempt's expectedDate marks nothing processed.
    result = { status: 'DATA HOLD', reason: 'Price feed unavailable or too short' };
  } else {
    const r = resolveRange(bars, expected, prev);
    range = r.range; history = r.history;
    cctx = cycleContext(cycle, nowMs);
    const ctx = { asOf: expected, ...range, ...cctx.fields };
    result = btcSignal(bars, expected, { context: ctx });
  }
  const brief = btcBrief(result, expected);
  // Decision state persists independently of this run's outcome: only a
  // successful (RESEARCH) run advances it or records a new break state.
  const carried = decisionState(prev);
  const succeeded = result.status === 'RESEARCH';
  const st = succeeded && result.context && result.context.priceState;
  const snapshot = {
    generated_at: new Date(nowMs).toISOString().slice(0, 19) + '+00:00',
    expectedDate: expected,
    engine_version: '1.2',
    venue: 'BTCUSDT daily, Binance mirror, UTC close',
    result,
    brief,                                     // server-side render, for diffing/logs
    frozen_range: range,
    range_history: history,
    last_decision_date: succeeded ? expected : carried.date,
    pending_break: succeeded
      ? ((st === 'BREAKDOWN' || st === 'TWO CLOSES ABOVE') ? st : null)
      : carried.break_,
    input_asof: cctx.input_asof,               // when the cycle-derived inputs were observed
    funding_proxy: cctx.funding_proxy,
    inputs_omitted: cctx.omitted,
    // Display-only observation; deliberately NOT part of result/context.
    spot_flow_observation: buildSpotObservation(spotFlow, expected, prev),
  };
  fs.writeFileSync(OUT, JSON.stringify(snapshot));
  console.log(`btc-daily: ${brief.signal} (${result.status}) asOf ${expected}` +
    (result.context ? ` coverage ${result.context.coverage} missing [${result.context.missing}]` : '') +
    (cctx.omitted.length ? ` omitted: ${cctx.omitted.join('; ')}` : ''));
  // Never fail the workflow: an UNAVAILABLE card is the designed degraded state.
}

main().catch(e => { console.error('btc_daily_snapshot:', e.message); process.exitCode = 0; });
