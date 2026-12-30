"""
BTC Cycle Monitor
=================

Computes the bottom-detection checklist from the July 2026 cycle research:
which signals that marked the 2015 / 2018 / 2022 bear-market lows have fired
this cycle (MVRV<1 and NUPL<0 are one condition — NUPL = 1 − 1/MVRV — and
are scored once), the "referee lines", and the four rolling upside gates
(Dec-2026 revision: every gate level is derived from completed observations
each run; the Aug-2026 event-and-deadline gates are archived — once their
dates passed they could never close again).

All data sources are free and keyless:
  - CoinMetrics Community API : price, market cap, realized cap
                                -> MVRV, NUPL, realized price
                                (403-blocks GitHub CI runner IPs)
  - bitcoin-data.com          : MVRV / NUPL / realized price fallback
                                (BGeometrics free API) when CM is blocked
  - blockchain.info charts    : hash rate (hash ribbons), miner revenue
                                (Puell Multiple)
  - alternative.me            : Fear & Greed value + sub-25 streak
  - Binance/OKX futures       : 30d average funding rate (best-effort)
  - Farside Investors         : recent spot-ETF net flows (best-effort
                                scrape; NA if blocked)

Referee lines (fetched live each run; constants below are fallbacks only):
  - RECLAIM = live short-term-holder realized price (cost basis). Closes
    above it confirm the trend (Gate 3).
  - CAPITULATION = live realized price. Weekly close below => capitulation
    regime; all upside gates are killed until it is reclaimed.
  - DEEP FLOOR ~$49.7k long-term-holder realized price (2015/2018/2022
    capitulation marker).
  - CYCLE LOW is computed as the lowest daily close since the top — a low
    is invalidated the moment price trades below it, never cited after.

Usage:
  python cycle_monitor.py       # prints the checklist, writes cycle_cache.json
  Flask: GET /api/cycle
"""

import datetime as dt
import json
import os
import re
import sys
import time
from datetime import datetime, timezone

import requests

try:
    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(__file__), ".env"))
except ImportError:
    pass

CACHE_PATH = os.path.join(os.path.dirname(__file__), "cycle_cache.json")

# Referee-line FALLBACKS (live cohort data is fetched each run; these are
# used only when the feed is down — refresh when they drift)
STH_REALIZED_PRICE = 57200.0    # short-term-holder cost basis (reclaim line), Dec-2026
LTH_REALIZED_PRICE = 49700.0    # long-term-holder cost basis (deep floor)
CYCLE_TOP = 126296.0            # Oct 6 2025 top
CYCLE_TOP_DATE = "2025-10-06"
WINDOW_START = "2026-10-04"     # top + 363 days (historical template; archived once closed)
WINDOW_END = "2026-11-20"       # top + 410 days

# ── Upside-confirmation gates (rolling framework, Dec-2026 revision) ─────────
# The bottom checklist only fires if price goes LOWER — in a V-recovery it
# reads low forever and the model can never say "get in". These gates are the
# other half: what must be TRUE to treat the low as in. All four closing =
# flip. The Aug-2026 version anchored them to calendar events (PCE, FOMC, a
# Sep-30 deadline) and fixed price levels ($84.5k shelf, $72k kill); once
# those dates passed and levels broke, the gates were permanently dead and
# all_closed was unreachable. This revision derives every level from the data
# each run — completed observations only — so a future recovery can qualify
# without rewriting past outcomes. Thresholds are starting rules to backtest.
G1_WEEKLY_EMA_LEN = 50          # 50-week EMA — long-term trend context (G3)
G1_CLOSES_NEEDED = 3            # weekly closes above it: 2022's fakeout died at 2
G1_BREAKOUT_LOOKBACK = 30       # completed days that define the current range
G1_BREAKOUT_CLOSES = 2          # daily closes above the range high = early recovery
G2_ETF_WEEKLY_USD_M = 1000.0    # ETF net inflows >= $1B/week...
G2_ETF_WEEKS_NEEDED = 3         # ...for 3 consecutive completed weeks (regime, not spike)
# Perp funding sits at ~+0.01%/8h (~11% ann.) when longs/shorts are BALANCED —
# that baseline is what "flat" means. Spot-led = at/below baseline while price
# holds; re-levered shows as 20%+ ann. (Recalibrated 2026-08-26 from 5.0,
# which was stricter than neutral and near-unpassable in a rising market.)
G2_FUNDING_FLAT_MAX = 12.0
G3_RECLAIM_CLOSES = 2           # daily closes above live STH cost basis = trend reclaim
G4_OI_RISE_MAX = 5.0            # 30d BTC-denominated OI growth above this = re-levering
KILL_FUNDING_ANN = 20.0         # ~2x neutral with price flat = re-levered, not demand


def _get(url, params=None, timeout=30, retries=2, headers=None):
    last_err = None
    for attempt in range(retries + 1):
        try:
            r = requests.get(url, params=params, timeout=timeout,
                             headers=headers or {"User-Agent": "Mozilla/5.0 (cycle-monitor)"})
            if r.status_code == 429:
                time.sleep(10 * (attempt + 1))
                continue
            r.raise_for_status()
            return r
        except Exception as e:
            last_err = e
            if attempt == retries:
                print(f"  fetch failed: {url.split('?')[0]} -> {last_err}", file=sys.stderr)
                return None
            time.sleep(3)
    return None


def _get_json(url, params=None, **kw):
    r = _get(url, params, **kw)
    try:
        return r.json() if r is not None else None
    except ValueError:
        return None


def _sma(vals, n):
    return sum(vals[-n:]) / n if len(vals) >= n else None


def _ema(vals, n):
    if len(vals) < n:
        return None
    k = 2 / (n + 1)
    e = sum(vals[:n]) / n
    for v in vals[n:]:
        e = v * k + e * (1 - k)
    return e


def _ema_series(vals, n):
    """EMA value aligned to every index (None during warmup)."""
    if len(vals) < n:
        return [None] * len(vals)
    k = 2 / (n + 1)
    e = sum(vals[:n]) / n
    out = [None] * (n - 1) + [e]
    for v in vals[n:]:
        e = v * k + e * (1 - k)
        out.append(e)
    return out


# ---------------------------------------------------------------------------
# Fetchers
# ---------------------------------------------------------------------------

def fetch_binance_klines(interval, limit):
    """BTC closing prices. Primary: Binance's public data mirror
    (data-api.binance.vision — NOT geo-blocked like api.binance.com, which
    returns 451 from US CI runners). Fallback: Kraken OHLC (720 candles)."""
    for host in ("https://data-api.binance.vision", "https://api.binance.com"):
        data = _get_json(f"{host}/api/v3/klines",
                         params={"symbol": "BTCUSDT", "interval": interval, "limit": limit})
        if isinstance(data, list) and data:
            return [float(k[4]) for k in data if isinstance(k, list) and len(k) > 4]
    kr_interval = {"1d": 1440, "1w": 10080}.get(interval)
    if kr_interval:
        data = _get_json("https://api.kraken.com/0/public/OHLC",
                         params={"pair": "XBTUSD", "interval": kr_interval})
        result = (data or {}).get("result", {})
        for key, rows in result.items():
            if key != "last" and isinstance(rows, list):
                closes = [float(r[4]) for r in rows if isinstance(r, list) and len(r) > 4]
                return closes[-limit:]
    return []


def fetch_coinmetrics_latest():
    """Latest market cap + realized cap (light call). None if unreachable."""
    data = _get_json("https://community-api.coinmetrics.io/v4/timeseries/asset-metrics",
                     params={"assets": "btc",
                             "metrics": "CapMrktCurUSD,CapRealUSD,PriceUSD",
                             "frequency": "1d", "page_size": 10,
                             "sort": "time", "limit_per_asset": 10})
    rows = (data or {}).get("data", [])
    for r in reversed(rows):
        try:
            return {"price": float(r["PriceUSD"]),
                    "mcap": float(r["CapMrktCurUSD"]),
                    "rcap": float(r["CapRealUSD"])}
        except (KeyError, TypeError, ValueError):
            continue
    return None


def _bg_last(path):
    """bitcoin-data.com /v1/<metric>/last -> float, tolerant of field naming
    ({"d": "...", "unixTs": "...", "nupl": "0.47"} — the metric key varies)."""
    data = _get_json(f"https://bitcoin-data.com/v1/{path}/last")
    if isinstance(data, list) and data:
        data = data[-1]
    if not isinstance(data, dict):
        return None
    for k, v in data.items():
        if k.lower() in ("d", "date", "unixts", "time", "timestamp"):
            continue
        try:
            return float(v)
        except (TypeError, ValueError):
            continue
    return None


def fetch_onchain_metrics(price=None):
    """MVRV / NUPL / realized price with fallback chain:
    CoinMetrics community API (403s GitHub runners) -> bitcoin-data.com.

    MVRV and NUPL are DERIVED from realized price and the live spot price
    whenever realized price is available: for the same supply and timestamp,
    MVRV = spot / realized price and NUPL = 1 - 1/MVRV exactly. Fetching the
    three series independently (the old behavior) mixed vintages — the page
    once showed MVRV 0.95 next to a price/realized-price pair implying 0.986.
    Deriving keeps every displayed number consistent with every other, and
    saves two bitcoin-data.com calls against its 8-req/hour quota."""
    cm = fetch_coinmetrics_latest()
    if cm:
        # rcap * PriceUSD / mcap == rcap / supply == realized price, exactly
        rp = cm["rcap"] * cm["price"] / cm["mcap"]
        p = price or cm["price"]
        mvrv = p / rp
        return {"mvrv": mvrv, "nupl": 1 - 1 / mvrv, "realized_price": rp,
                "source": "coinmetrics"}
    rp = _bg_last("realized-price")
    if rp is not None and not (5000 < rp < 500000):   # garbage guard
        rp = None
    if rp is not None and price:
        mvrv = price / rp
        return {"mvrv": mvrv, "nupl": 1 - 1 / mvrv, "realized_price": rp,
                "source": "bitcoin-data.com (derived)"}
    # last resort: fetch the ratio series directly (vintages may differ)
    mvrv = _bg_last("mvrv")
    nupl = _bg_last("nupl")
    if nupl is not None and abs(nupl) > 1.5:   # served as % instead of fraction
        nupl /= 100.0
    if nupl is None and mvrv:
        nupl = 1 - 1 / mvrv
    if mvrv is None and nupl is not None and nupl < 1:
        mvrv = 1 / (1 - nupl)
    if mvrv is not None or nupl is not None or rp is not None:
        return {"mvrv": mvrv, "nupl": nupl, "realized_price": rp,
                "source": "bitcoin-data.com"}
    return None


def fetch_blockchain_chart(chart, timespan="2years"):
    data = _get_json(f"https://api.blockchain.info/charts/{chart}",
                     params={"timespan": timespan, "format": "json", "cors": "true"})
    vals = [(v.get("x"), v.get("y")) for v in (data or {}).get("values", [])
            if v.get("y") is not None]
    vals.sort(key=lambda x: x[0])
    return [v[1] for v in vals]


def fetch_fear_greed():
    data = _get_json("https://api.alternative.me/fng/", params={"limit": 120, "format": "json"})
    rows = (data or {}).get("data", [])
    if not rows:
        return None
    latest = int(rows[0]["value"])
    streak = 0
    for r in rows:
        if int(r["value"]) < 25:
            streak += 1
        else:
            break
    return {"value": latest, "label": rows[0].get("value_classification", ""),
            "sub25_streak_days": streak}


def fetch_funding_rates():
    """8h funding-rate history, oldest first. Binance first, OKX fallback."""
    data = _get_json("https://fapi.binance.com/fapi/v1/fundingRate",
                     params={"symbol": "BTCUSDT", "limit": 90})
    rates = []
    if isinstance(data, list):
        rates = [float(r["fundingRate"]) for r in data if r.get("fundingRate")]
    if not rates:
        data = _get_json("https://www.okx.com/api/v5/public/funding-rate-history",
                         params={"instId": "BTC-USD-SWAP", "limit": 100})
        rates = [float(r["fundingRate"]) for r in (data or {}).get("data", [])
                 if r.get("fundingRate")]
        rates.reverse()   # OKX serves newest first
    return rates


def _funding_ann(rates):
    """Average 8h funding as annualized %; None on empty."""
    if not rates:
        return None
    return round(sum(rates) / len(rates) * 3 * 365 * 100, 2)


# ── US market calendar ────────────────────────────────────────────────────
# ETF flows exist only for completed US trading sessions, so the five-session
# demand window must be validated against the exchange calendar, not against
# calendar days (five "distinct ordered dates" spanning Christmas and a
# weekend are not five sessions). NYSE full-day closures, 2024-2028; early
# closes (e.g. Christmas Eve) are still sessions. A matching table lives in
# web/eligibility.js and a test asserts the two stay identical. Dates outside
# CAL_MIN..CAL_MAX cannot be validated -> status "unknown" -> consumers
# freeze upgrades (fail closed) until the table is extended.
NYSE_HOLIDAYS = {
    "2024-01-01", "2024-01-15", "2024-02-19", "2024-03-29", "2024-05-27",
    "2024-06-19", "2024-07-04", "2024-09-02", "2024-11-28", "2024-12-25",
    "2025-01-01", "2025-01-09", "2025-01-20", "2025-02-17", "2025-04-18",
    "2025-05-26", "2025-06-19", "2025-07-04", "2025-09-01", "2025-11-27",
    "2025-12-25",
    "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
    "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
    "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
    "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
    "2028-01-17", "2028-02-21", "2028-04-14", "2028-05-29", "2028-06-19",
    "2028-07-04", "2028-09-04", "2028-11-23", "2028-12-25",
}
CAL_MIN, CAL_MAX = "2024-01-01", "2028-12-31"


def _is_session(d):
    """True/False for a date inside the calendar table; None (= unknowable,
    fail closed) outside it."""
    iso = d.isoformat()
    if iso < CAL_MIN or iso > CAL_MAX:
        return None
    return d.weekday() < 5 and iso not in NYSE_HOLIDAYS


def _next_session(d):
    for _ in range(10):
        d = d + dt.timedelta(days=1)
        s = _is_session(d)
        if s is None:
            return None
        if s:
            return d
    return None


def _parse_etf_date(s):
    """Farside's '22 Dec 2026' (or ISO) -> date, else None."""
    for fmt in ("%d %b %Y", "%Y-%m-%d"):
        try:
            return dt.datetime.strptime(s.strip(), fmt).date()
        except (ValueError, AttributeError):
            continue
    return None


def validate_etf_sessions(etf5, asof_date):
    """Are these five entries the five latest completed, PUBLISHED sessions?
    Publication cutoff: Farside's totals for session D finalize during the
    US evening of D, i.e. by the early hours of D+1 UTC — the nightly scan
    (06:20 UTC) therefore expects sessions strictly before its own UTC date,
    with one session of publication lag tolerated (a pending newest row is
    excluded by the parser, not zero-filled). Returns {"status": "ok" |
    "unknown", "reason": ..., "expected_latest": ISO} and never guesses:
    anything that cannot be established reads unknown, and consumers freeze."""
    out = {"status": "unknown", "reason": "", "expected_latest": None}
    # expected newest published session = last session before the scan's UTC date
    probe, expected = asof_date, None
    for _ in range(10):
        probe = probe - dt.timedelta(days=1)
        s = _is_session(probe)
        if s is None:
            out["reason"] = "scan date outside the market-calendar table"
            return out
        if s:
            expected = probe
            break
    if expected is None:
        out["reason"] = "could not establish the expected session window"
        return out
    out["expected_latest"] = expected.isoformat()
    if not etf5 or len(etf5) != 5:
        out["reason"] = f"need 5 published sessions, have {len(etf5 or [])}"
        return out
    ds = [_parse_etf_date(f.get("date", "")) for f in etf5]
    if any(d is None for d in ds):
        out["reason"] = "unparseable session date"
        return out
    for d in ds:
        s = _is_session(d)
        if s is None:
            out["reason"] = f"{d.isoformat()} outside the market-calendar table"
            return out
        if not s:
            out["reason"] = f"{d.isoformat()} is not a trading session"
            return out
    for a, b in zip(ds, ds[1:]):
        if _next_session(a) != b:
            out["reason"] = (f"sessions not consecutive: missing session(s) "
                             f"between {a.isoformat()} and {b.isoformat()}")
            return out
    if ds[-1] > expected:
        out["reason"] = f"newest session {ds[-1].isoformat()} is in the future"
        return out
    # one session of publication lag tolerated; older than that is stale
    if ds[-1] != expected and _next_session(ds[-1]) != expected:
        out["reason"] = (f"window stale: newest published session {ds[-1].isoformat()}, "
                         f"expected {expected.isoformat()}")
        return out
    out["status"] = "ok"
    out["reason"] = (f"5 consecutive sessions ending {ds[-1].isoformat()} "
                     f"(expected latest {expected.isoformat()})")
    return out


_NUM_RE = re.compile(r"^-?\(?\d[\d,]*\.?\d*\)?$")


def fetch_etf_flows(sessions=30):
    """Best-effort scrape of Farside's BTC ETF flow table -> last N daily totals
    (30 by default so the gates can aggregate weekly; the checklist uses 5).
    A row whose issuer cells are all dashes/blank is PENDING — the total column
    can display 0.0 before any issuer has reported, which must not parse as a
    genuine zero-flow session. A row where issuers reported and the net is
    0.0 is a valid zero."""
    r = _get("https://farside.co.uk/btc/")
    if r is None:
        return None
    try:
        rows = re.findall(r"<tr[^>]*>(.*?)</tr>", r.text, re.S)
        flows = []
        for row in rows:
            cells = [re.sub(r"<[^>]+>", "", c).replace("&nbsp;", " ").strip()
                     for c in re.findall(r"<t[dh][^>]*>(.*?)</t[dh]>", row, re.S)]
            if not cells or not re.match(r"\d{1,2} \w{3} \d{4}", cells[0]):
                continue
            issuers = cells[1:-1]
            reported = sum(1 for c in issuers if _NUM_RE.match(c.replace(" ", "")))
            if issuers and reported == 0:
                continue                      # pending publication, not a zero
            total = cells[-1].replace(",", "").replace("(", "-").replace(")", "")
            try:
                flows.append({"date": cells[0], "net_usd_m": float(total)})
            except ValueError:
                pass
        return flows[-sessions:] if flows else None
    except Exception:
        return None


def fetch_open_interest(daily):
    """7d and 30d % change in BTC-DENOMINATED futures open interest.
    USD open interest falls when price falls even if nobody closes a
    position, so only the BTC-terms series can say whether leverage
    actually left (2026-12: USD OI -16.2% over a -18.9% price month =
    BTC-terms +3.3% — the opposite of a washout).
    Binance OI history first (native BTC units; 451-blocked from some IPs,
    and its history window is ~30 days); OKX rubik fallback, whose
    USD-denominated OI is de-priced against the same-horizon price change.
    Returns {"chg_7d": pct|None, "chg_30d": pct|None, "source": str|None}."""
    out = {"chg_7d": None, "chg_30d": None, "source": None}
    data = _get_json("https://fapi.binance.com/futures/data/openInterestHist",
                     params={"symbol": "BTCUSDT", "period": "1d", "limit": 30})
    if isinstance(data, list) and len(data) >= 8:
        try:
            vals = [float(r["sumOpenInterest"]) for r in data]
            out["chg_7d"] = (vals[-1] / vals[-8] - 1) * 100
            if len(vals) >= 29 and vals[0]:
                out["chg_30d"] = (vals[-1] / vals[0] - 1) * 100
            out["source"] = "binance"
            if out["chg_30d"] is not None:
                return out
        except (KeyError, TypeError, ValueError, ZeroDivisionError):
            pass
    data = _get_json("https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-volume",
                     params={"ccy": "BTC", "period": "1D"})
    rows = (data or {}).get("data", [])
    try:
        rows = sorted(rows, key=lambda r: int(r[0]))          # oldest first
        oi_usd = [float(r[1]) for r in rows]

        def depriced(n):
            if len(oi_usd) > n and len(daily) > n and oi_usd[-n - 1] and daily[-n - 1]:
                usd_chg = oi_usd[-1] / oi_usd[-n - 1] - 1
                px_chg = daily[-1] / daily[-n - 1] - 1
                return ((1 + usd_chg) / (1 + px_chg) - 1) * 100
            return None

        d7, d30 = depriced(7), depriced(30)
        if d7 is not None or d30 is not None:
            if out["chg_7d"] is None:
                out["chg_7d"] = d7
            if out["chg_30d"] is None:
                out["chg_30d"] = d30
            out["source"] = out["source"] or "okx"
    except (TypeError, ValueError, IndexError, ZeroDivisionError):
        pass
    return out


def fetch_coinbase_premium():
    """Coinbase BTC-USD vs Binance BTC-USDT spot, in %. The classic detector
    of a US institutional/whale bid: big US buyers execute on Coinbase, and a
    persistent positive premium during a rally separates institutional spot
    accumulation from offshore perp-driven moves. Snapshot, so noisy — read
    the sign, not the second decimal. (USDT/USD drift adds ~±0.1% noise.)"""
    cb = _get_json("https://api.exchange.coinbase.com/products/BTC-USD/ticker")
    bn = _get_json("https://data-api.binance.vision/api/v3/ticker/price",
                   params={"symbol": "BTCUSDT"})
    try:
        return round((float(cb["price"]) / float(bn["price"]) - 1) * 100, 3)
    except (KeyError, TypeError, ValueError, ZeroDivisionError):
        return None


def _etf_weekly_sums(flows):
    """Completed calendar weeks only, oldest first: [(iso_week_label, sum_usd_m)]."""
    if not flows:
        return []
    by_week = {}
    this_week = datetime.now(timezone.utc).date().isocalendar()[:2]
    for f in flows:
        try:
            d = datetime.strptime(f["date"], "%d %b %Y").date()
        except ValueError:
            continue
        wk = d.isocalendar()[:2]
        if wk == this_week:
            continue                      # in-progress week: not a regime datapoint yet
        by_week.setdefault(wk, 0.0)
        by_week[wk] += f["net_usd_m"]
    return [(f"{y}-W{w:02d}", round(v, 0)) for (y, w), v in sorted(by_week.items())]


# ---------------------------------------------------------------------------
# Signal engine
# ---------------------------------------------------------------------------

def _sig(key, name, value, status, detail):
    return {"key": key, "name": name, "value": value, "status": status, "detail": detail}


# ---------------------------------------------------------------------------
# Upside gates — the "you'd better get in" half of the model
# ---------------------------------------------------------------------------

def evaluate_gates(daily, weekly, funding_rates, etf_flows,
                   oi=None, premium=None, sth=None, realized_price=None,
                   realized_price_live=True):
    """The four upside-confirmation gates, every level derived from the data
    each run (completed observations only — no calendar events, no frozen
    price levels). Statuses: CLOSED (condition met), OPEN (not yet), KILLED
    (regime kill tripped). all_closed=True is the flip: low declared in.
    Kill condition (rolling): the last COMPLETED weekly close below the live
    realized price = capitulation regime; lower tranche zones are the map."""
    price = daily[-1]
    closed_w = weekly[:-1]                    # drop the in-progress weekly candle
    # Binance's last daily kline is the in-progress day. Every gate condition
    # phrased as "daily closes" must use completed candles only, or a breakout
    # registers intraday and un-registers by the close (the 6-hourly refresh
    # makes that visible). Live price stays only in display context.
    closed_d = daily[:-1] if len(daily) > 1 else daily
    oi = oi or {}
    oi_7d, oi_30d, oi_src = oi.get("chg_7d"), oi.get("chg_30d"), oi.get("source")

    # The kill check is only MEANINGFUL when both observations are real: a
    # completed weekly close and a live realized price. Missing inputs or the
    # static fallback must read "not evaluated" (fail closed downstream),
    # never "not killed" — bool(None and ...) silently returning False was
    # exactly that fail-open.
    kill_evaluated = bool(closed_w) and realized_price is not None and bool(realized_price_live)
    killed = bool(kill_evaluated and closed_w[-1] < realized_price)

    # 50W-EMA progress: long-term trend context (used by G3 and the starter)
    emas = _ema_series(closed_w, G1_WEEKLY_EMA_LEN)
    ema50w = emas[-1] if emas else None
    consec = 0
    for c, e in zip(reversed(closed_w), reversed(emas)):
        if e is None or c <= e:
            break
        consec += 1

    # ── Gate 1: early recovery — range breakout ──
    # The range high is the max daily close of the last G1_BREAKOUT_LOOKBACK
    # COMPLETED days before the breakout candidates, so the level is fixed by
    # history, not by the move being judged. Deliberately has no 50W-EMA or
    # cost-basis requirement: early recovery can register with the long-term
    # trend still overhead (that confirmation is Gate 3's job).
    range_high = None
    brk = 0
    if len(closed_d) > G1_BREAKOUT_LOOKBACK + G1_BREAKOUT_CLOSES:
        lo = -(G1_BREAKOUT_LOOKBACK + G1_BREAKOUT_CLOSES)
        range_high = max(closed_d[lo:-G1_BREAKOUT_CLOSES])
        for c in closed_d[-G1_BREAKOUT_CLOSES:]:
            if c > range_high:
                brk += 1
    g1_ok = range_high is not None and brk >= G1_BREAKOUT_CLOSES
    if range_high:
        g1_detail = (f"Range high = highest daily close of the prior {G1_BREAKOUT_LOOKBACK} "
                     f"completed days, recomputed nightly — the level is set by history, not by "
                     f"the move being judged. Need {G1_BREAKOUT_CLOSES} consecutive daily closes "
                     "above it. Registers early recovery even with the 50W EMA still overhead.")
        if realized_price:
            g1_detail += (f" Rolling kill: a completed weekly close below realized price "
                          f"(${realized_price:,.0f}) = capitulation regime, all gates dead, "
                          "lower tranche zones live.")
    else:
        g1_detail = "Not enough daily history to define the range."
    g1 = _sig("g1", "Early recovery: range breakout",
              f"{brk}/{G1_BREAKOUT_CLOSES} daily closes > ${range_high:,.0f}"
              if range_high else "n/a",
              "KILLED" if killed else ("CLOSED" if g1_ok else "OPEN"),
              g1_detail)

    # ── Gate 2: demand replaces the squeeze ──
    funding_14d = _funding_ann(funding_rates[-42:]) if funding_rates else None
    px_14d = (closed_d[-1] / closed_d[-15] - 1) * 100 if len(closed_d) >= 15 else None
    spot_led = (funding_14d is not None and px_14d is not None
                and funding_14d < G2_FUNDING_FLAT_MAX and px_14d > -2)
    weeks = _etf_weekly_sums(etf_flows)
    etf_consec = 0
    for _, v in reversed(weeks):
        if v >= G2_ETF_WEEKLY_USD_M:
            etf_consec += 1
        else:
            break
    g2_killed = (funding_14d is not None and px_14d is not None
                 and funding_14d > KILL_FUNDING_ANN and px_14d < 2)
    g2_ok = etf_consec >= G2_ETF_WEEKS_NEEDED and spot_led
    wk_txt = ", ".join(f"{v:+,.0f}M" for _, v in weeks[-4:]) or "no flow data"
    g2 = _sig("g2", "Demand replaces the squeeze",
              f"ETF wks {wk_txt} · funding {funding_14d:+.1f}% ann"
              if funding_14d is not None else f"ETF wks {wk_txt} · funding n/a",
              "KILLED" if g2_killed else ("CLOSED" if g2_ok else "OPEN"),
              f"Need {G2_ETF_WEEKS_NEEDED} straight completed weeks >= ${G2_ETF_WEEKLY_USD_M:,.0f}M "
              f"(now {etf_consec}) AND 14d funding under {G2_FUNDING_FLAT_MAX:.0f}% ann. — i.e. at/below "
              f"the ~11% neutral baseline — while price holds (spot-led, not re-levered). "
              f"CryptoQuant spot+futures demand staying positive "
              f"through late Sep is the manual third check — no free feed. Funding spiking with "
              f"price flat kills it.")

    # ── Gate 3: trend confirmation — reclaim the STH cost basis ──
    # The live short-term-holder cost basis is where the average recent buyer
    # breaks even: the natural overhead-supply line, recomputed nightly as the
    # cohort moves (replaces the frozen $84.5k shelf and FOMC-event gate).
    reclaim = 0
    if sth:
        for c in closed_d[-G3_RECLAIM_CLOSES:]:
            if c > sth:
                reclaim += 1
    g3_ok = bool(sth) and reclaim >= G3_RECLAIM_CLOSES
    g3 = _sig("g3", "Trend confirmation: reclaim STH cost basis",
              (f"{reclaim}/{G3_RECLAIM_CLOSES} daily closes > ${sth:,.0f} · "
               f"{consec} wkly close{'s' if consec != 1 else ''} > 50W EMA"
               + (f" (${ema50w:,.0f})" if ema50w else "")) if sth else "n/a",
              "CLOSED" if g3_ok else "OPEN",
              f"Need {G3_RECLAIM_CLOSES} consecutive daily closes above the live short-term-holder "
              "cost basis — above it, the average recent buyer is whole and overhead supply thins. "
              "The 50W-EMA count is long-term context (2022's fakeout died at 2 weekly closes); "
              "it feeds the starter condition, not this gate.")

    # ── Gate 4: leverage resets ──
    # BTC-denominated OI only: USD OI falls with price even when no position
    # closes, so only BTC terms can say leverage actually left. Washout =
    # 30d BTC OI falling, or at worst flat while price rises (spot-led).
    px_30d = (closed_d[-1] / closed_d[-31] - 1) * 100 if len(closed_d) >= 31 else None
    if oi_30d is None:
        g4_status, g4_val = "OPEN", "BTC-denominated OI unavailable"
        g4_note = ("Both OI feeds down — the gate stays OPEN until data returns "
                   "(upgrades freeze when critical inputs are missing).")
    else:
        g4_ok = oi_30d <= 0 or (oi_30d < G4_OI_RISE_MAX and (px_30d or 0) > 0)
        g4_status = "CLOSED" if g4_ok else "OPEN"
        g4_val = (f"OI {oi_30d:+.1f}% /30d (BTC terms, {oi_src})"
                  + (f" · px {px_30d:+.1f}%" if px_30d is not None else ""))
        g4_note = (f"Closes when 30d BTC-denominated OI is falling, or flat (<{G4_OI_RISE_MAX:.0f}%) "
                   "while price rises — leverage not driving the move. OI rising into a falling "
                   "or flat tape = positioning building against the low, gate stays open.")
    g4 = _sig("g4", "Leverage resets", g4_val, g4_status, g4_note)

    gates = [g1, g2, g3, g4]
    n_closed = sum(1 for g in gates if g["status"] == "CLOSED")
    # Upgrades are permitted only when the risk check was evaluated AND clear:
    # four closed gates with the kill check unevaluated is not a flip.
    all_closed = n_closed == 4 and kill_evaluated and not killed
    early_warning = (spot_led and (px_14d or 0) > 0 and len(weeks) >= 2
                     and weeks[-1][1] > 0 and weeks[-1][1] >= weeks[-2][1])
    starter = consec >= 2 and kill_evaluated and not killed

    if killed:
        verdict = (f"GATES KILLED — the last completed weekly close (${closed_w[-1]:,.0f}) is "
                   f"below realized price (${realized_price:,.0f}): capitulation regime. Lower "
                   "tranche zones are live; the bottom checklist above is the map. Gates re-arm "
                   "automatically on the first weekly close back above realized price.")
    elif all_closed:
        verdict = ("ALL FOUR GATES CLOSED — flip: treat the low as in, deploy at market, "
                   "re-anchor the tranche ladder off the new range. The unfilled zones are sunk cost.")
    else:
        verdict = (f"{n_closed}/4 gates closed."
                   + ("" if kill_evaluated else
                      " RISK CHECK NOT EVALUATED — the weekly-close-vs-realized-price kill "
                      "condition could not be observed this run (feed down or fallback value "
                      "in use), so upgrade states are withheld until it can be.")
                   + (" EARLY WARNING live: funding flat while price grinds higher on rising ETF "
                      "inflows — squeezes exhaust, spot bids persist; gates are closing early."
                      if early_warning else "")
                   + (f" Starter condition met ({consec} weekly closes > 50W EMA): the 10-15% "
                      "pre-commitment tranche is armed." if starter else ""))

    # Supporting turn-signals: not scored, not gates — context that belongs on
    # the recovery side of the page rather than in the capitulation checklist.
    supporting = []
    last5 = (etf_flows or [])[-5:]
    if last5:
        net5 = sum(f["net_usd_m"] for f in last5)
        supporting.append(_sig("etf5", "Spot ETF flows (last 5 sessions)",
                               f"{net5:+,.0f}M USD",
                               "POSITIVE" if net5 > 0 else "NEGATIVE",
                               "Daily-resolution demand read — a turn signal, not a bottom "
                               "signal, which is why it lives on this side of the page. Inflow "
                               "resumption marked prior local lows; the scored weekly regime "
                               "version is Gate 2 above."))

    # Who's driving the move? OI-delta decomposition — the whale-vs-squeeze
    # read. Price up while futures positions CLOSE is short covering; price
    # up on NEW leverage is a chase; price up with positioning flat and
    # funding at baseline means the move is happening in SPOT — the whale
    # signature (with the caveat that OTC accumulation is invisible to all
    # exchange data). Heuristic thresholds: |3%| price and |4%| OI over 7d.
    px_7d = (daily[-1] / daily[-8] - 1) * 100 if len(daily) >= 8 else None
    drivers = None
    if px_7d is not None and oi_7d is not None and funding_14d is not None:
        if px_7d > 3:
            if oi_7d <= -4:
                label, expl = "SQUEEZE", ("price up while futures positions close — "
                                          "short covering, not proven new demand")
            elif oi_7d >= 4 and funding_14d > G2_FUNDING_FLAT_MAX:
                label, expl = "LEVERED CHASE", ("price up on new leverage with funding above "
                                                "baseline — fragile, liquidation-prone")
            elif funding_14d <= G2_FUNDING_FLAT_MAX:
                # Futures ruled out as the driver — but calling it SPOT-LED
                # needs positive spot evidence, not just a futures absence.
                # The Coinbase premium is the only spot read here; without it,
                # say so rather than infer.
                if premium is not None:
                    label, expl = "SPOT-LED", ("price up with futures positioning flat and "
                                               "funding at/below baseline — the move is "
                                               "happening in spot")
                else:
                    label, expl = "DRIVER UNKNOWN", ("price up with futures positioning flat, "
                                                     "but the spot feed is down — futures ruled "
                                                     "out, spot unconfirmed")
            else:
                label, expl = "MIXED", "price up but leverage and positioning give no clean read"
        elif px_7d < -3:
            if oi_7d <= -4:
                label, expl = "LONG FLUSH", "price down while positions close — longs liquidating"
            elif oi_7d >= 4:
                label, expl = "SHORTS PRESSING", ("price down on new positions — shorts opening "
                                                  "into weakness")
            else:
                label, expl = "SPOT SELLOFF", "price down with futures positioning flat — spot selling"
        else:
            label, expl = "QUIET", "no 7d impulse either way"
        if label == "SPOT-LED" and premium is not None:
            if premium >= 0.03:
                expl += ". Coinbase premium positive — US institutional bid confirms"
            elif premium <= -0.05:
                expl += ". Coinbase premium negative — offshore-led, weaker confirmation"
        drivers = {"label": label, "px_7d": round(px_7d, 1), "oi_7d": round(oi_7d, 1),
                   "funding_14d_ann_pct": funding_14d,
                   "coinbase_premium_pct": premium, "oi_source": oi_src, "detail": expl}

    return {
        "gates": gates, "closed": n_closed, "all_closed": all_closed,
        "supporting": supporting, "drivers": drivers,
        "killed": killed, "kill_evaluated": kill_evaluated,
        "early_warning": early_warning, "starter": starter,
        "ema50w": round(ema50w, 0) if ema50w else None,
        "weeks_above_50w": consec,
        "range_high": round(range_high, 0) if range_high else None,
        "etf_weekly": [{"week": w, "net_usd_m": v} for w, v in weeks[-6:]],
        "funding_14d_ann_pct": funding_14d,
        "verdict": verdict,
        "params": {"breakout_lookback_days": G1_BREAKOUT_LOOKBACK,
                   "breakout_closes": G1_BREAKOUT_CLOSES,
                   "etf_weekly_usd_m": G2_ETF_WEEKLY_USD_M, "etf_weeks": G2_ETF_WEEKS_NEEDED,
                   "reclaim_closes": G3_RECLAIM_CLOSES, "oi_rise_max_pct": G4_OI_RISE_MAX},
    }


REALIZED_PRICE_FALLBACK = 49500.0  # Dec-2026 value, used only if all feeds are down


def run_monitor():
    daily = fetch_binance_klines("1d", 1000)    # covers 200DMA, 471SMA, 150EMA
    weekly = fetch_binance_klines("1w", 300)    # covers 200-week MA
    if len(daily) < 500 or len(weekly) < 200:
        return {"error": "Binance price fetch failed — cannot compute signals"}
    price = daily[-1]

    # Cycle low = lowest daily close since the top, recomputed every run. A
    # stored low is invalidated the moment price trades below it, so the low
    # is never a constant (the old hardcoded $57,717 "Jul 1 low" kept being
    # cited as the bottom after BTC traded through it).
    days_since_top = (datetime.now(timezone.utc).date()
                      - datetime.strptime(CYCLE_TOP_DATE, "%Y-%m-%d").date()).days
    # Completed closes only (the last kline is the forming day); an intraday
    # trade below the stated low is flagged STALE by the frontend guard.
    closes_done = daily[:-1] if len(daily) > 1 else daily
    cycle_low = min(closes_done[-min(max(days_since_top, 1), len(closes_done)):])

    oc = fetch_onchain_metrics(price)
    if oc:
        mvrv, nupl = oc.get("mvrv"), oc.get("nupl")
        rp_live = oc.get("realized_price") is not None
        realized_price = oc["realized_price"] if rp_live else REALIZED_PRICE_FALLBACK
    else:
        mvrv = nupl = None
        realized_price = REALIZED_PRICE_FALLBACK
        rp_live = False

    # Short-term-holder cost basis (the reclaim line) fetched live so it
    # tracks the cohort as the rally ages; static constant as fallback.
    sth_live = _bg_last("sth-realized-price")
    if sth_live is not None and not (5000 < sth_live < 500000):
        sth_live = None
    sth = sth_live if sth_live is not None else STH_REALIZED_PRICE

    wma200 = _sma(weekly, 200)
    dma200 = _sma(daily, 200)
    mayer = price / dma200 if dma200 else None
    ema150 = _ema(daily[-800:], 150)
    sma471 = _sma(daily, 471)
    pi_bottom = (ema150 is not None and sma471 is not None
                 and ema150 < sma471 * 0.745)

    hashrate = fetch_blockchain_chart("hash-rate")
    ribbons = None
    if len(hashrate) >= 60:
        h30, h60 = _sma(hashrate, 30), _sma(hashrate, 60)
        capit_recent = any(_sma(hashrate[:i], 30) is not None
                           and _sma(hashrate[:i], 30) < _sma(hashrate[:i], 60)
                           for i in range(max(61, len(hashrate) - 120), len(hashrate)))
        ribbons = {"sma30": h30, "sma60": h60,
                   "state": "capitulation" if h30 < h60 else
                            ("recovery_buy" if capit_recent else "normal")}

    revenue = fetch_blockchain_chart("miners-revenue")
    puell = None
    if len(revenue) >= 365:
        puell = revenue[-1] / _sma(revenue, 365)

    fng = fetch_fear_greed()
    funding_rates = fetch_funding_rates()
    funding = _funding_ann(funding_rates)
    etf = fetch_etf_flows()            # ~30 sessions for the gates' weekly sums
    etf5 = etf[-5:] if etf else None   # the bottom checklist keeps its 5-day view

    # Notes are LIVE: current reading, the level where the signal fires, and
    # the distance from here — the history is the anchor, not the whole note.
    signals = []
    to_rp = (realized_price / price - 1) * 100
    # MVRV < 1 and NUPL < 0 are the SAME condition seen through two lenses:
    # NUPL = 1 - 1/MVRV, so both cross exactly when price crosses realized
    # price. Counting them separately (the pre-2026-12-30 behavior) gave the
    # cost-basis break two of the checklist's votes and once single-handedly
    # pushed the count over the watchlist's deployment threshold. One scored
    # signal, both values displayed.
    signals.append(_sig("mvrv", "Price < realized price (MVRV < 1 / NUPL < 0)",
                        f"MVRV {mvrv:.2f} · NUPL {nupl:.2f}"
                        if mvrv is not None and nupl is not None else "n/a (feed down)",
                        "NA" if mvrv is None else
                        ("FIRED" if mvrv < 1 else ("CLOSE" if mvrv < 1.1 else "NOT_FIRED")),
                        f"One condition, two lenses (NUPL = 1 − 1/MVRV): both cross when price "
                        f"tags realized ${realized_price:,.0f} ({to_rp:+.1f}% from here), so it is "
                        "scored once"
                        + ("" if rp_live else " (static fallback value)")
                        + ". Fired at every 2015/2018/2022 low; those lows printed "
                        "MVRV ~0.85 / NUPL −0.20 to −0.25, deeper than a bare cross"))
    wma_gap = (price / wma200 - 1) * 100 if wma200 else None
    signals.append(_sig("wma200", "200-week MA touch",
                        f"${wma200:,.0f}" if wma200 else "n/a",
                        "FIRED" if (wma200 and price < wma200 * 1.02) else
                        ("CLOSE" if (wma200 and price < wma200 * 1.08) else "NOT_FIRED"),
                        (f"Price {wma_gap:+.1f}% vs the line; fires within +2% of it. "
                         if wma_gap is not None else "")
                        + "Every prior bear bottomed at/below it (2022 pierced -25%)"))
    signals.append(_sig("puell", "Puell Multiple < 0.5",
                        f"{puell:.2f}" if puell else "n/a",
                        "NA" if puell is None else
                        ("FIRED" if puell < 0.5 else ("CLOSE" if puell < 0.8 else "NOT_FIRED")),
                        (f"Miner revenue must fall {(1 - 0.5 / puell) * 100:.0f}% from today's rate to "
                         "fire. " if puell and puell > 0.5 else "")
                        + "0.3-0.4 at prior lows; <1 = miner stress"))
    mayer_fire = 0.6 * dma200 if dma200 else None
    signals.append(_sig("mayer", "Mayer Multiple < 0.6",
                        f"{mayer:.2f}" if mayer else "n/a",
                        "NA" if mayer is None else
                        ("FIRED" if mayer < 0.6 else ("CLOSE" if mayer < 0.85 else "NOT_FIRED")),
                        (f"Fires at ${mayer_fire:,.0f} ({(mayer_fire / price - 1) * 100:+.1f}% from "
                         "here). " if mayer_fire else "")
                        + "Cycle bottoms printed ~0.5-0.6"))
    if ribbons:
        rib_gap = ((ribbons["sma30"] / ribbons["sma60"] - 1) * 100
                   if ribbons.get("sma60") else None)
        signals.append(_sig("ribbons", "Hash ribbons capitulation → recovery",
                            ribbons["state"].replace("_", " "),
                            "FIRED" if ribbons["state"] == "recovery_buy" else
                            ("CLOSE" if ribbons["state"] == "capitulation" else "NOT_FIRED"),
                            (f"30d hashrate {rib_gap:+.1f}% vs 60d. " if rib_gap is not None else "")
                            + "Fires on the capitulation→recovery cross; marked every bottom "
                            "since 2015 (can run early)"))
    pi_ratio = (ema150 / (0.745 * sma471)) if (ema150 and sma471) else None
    signals.append(_sig("pi", "Pi Cycle Bottom (150EMA < 0.745×471SMA)",
                        "in process" if pi_bottom else "no",
                        "FIRED" if pi_bottom else "NOT_FIRED",
                        (f"150EMA sits {pi_ratio:.2f}× the trigger line (fires under 1.00). "
                         if pi_ratio else "")
                        + "Lows form between the down-cross and the re-cross"))
    if fng:
        signals.append(_sig("fng", "Fear & Greed sustained < 25",
                            f"{fng['value']} ({fng['label']})",
                            "FIRED" if fng["sub25_streak_days"] >= 14 else
                            ("CLOSE" if fng["value"] < 30 else "NOT_FIRED"),
                            f"Needs 14 straight days under 25; now {fng['value']} with a "
                            f"{fng['sub25_streak_days']}d streak — regime gauge, not a timer"))
    if funding is not None:
        signals.append(_sig("funding", "Negative 30d avg funding",
                            f"{funding:+.1f}% ann.",
                            "FIRED" if funding < 0 else ("CLOSE" if funding < 3 else "NOT_FIRED"),
                            f"Longs paying {funding:+.1f}% ann. now; fires below zero. The 46-day "
                            "negative streak into Apr 2026 was the leverage washout"))
    # NOTE: spot ETF flows are deliberately NOT in this checklist. Inflow
    # resumption is a TURN signal, not a capitulation signal — it renders as
    # a supporting row in the Upside Gates card (and its scored weekly
    # version is Gate 2). Mixing it in here made the fired-count read like
    # bottom evidence when it was actually recovery evidence.

    scored = [s for s in signals if s["status"] != "NA"]
    fired = sum(1 for s in scored if s["status"] == "FIRED")

    today = datetime.now(timezone.utc).date()
    ws = datetime.strptime(WINDOW_START, "%Y-%m-%d").date()
    we = datetime.strptime(WINDOW_END, "%Y-%m-%d").date()
    in_window = ws <= today <= we

    behavioral = {"ribbons", "fng", "funding", "wma200"}
    beh_fired = sum(1 for s in scored if s["key"] in behavioral and s["status"] == "FIRED")
    val_fired = sum(1 for s in scored if s["key"] not in behavioral and s["status"] == "FIRED")
    verdict = (f"{fired}/{len(scored)} distinct signals fired — "
               f"behavioral {beh_fired} fired, valuation {val_fired} fired. "
               + ("INSIDE the Oct 4 - Nov 20 template window: valuation signals firing now = maximum-deployment zone."
                  if in_window else
                  f"Template window closed {WINDOW_END} ({(today - we).days} days ago) and is "
                  "archived — today's readings say nothing about what fired inside it; price is "
                  "the referee now. Reclaiming the live STH cost basis "
                  f"(${sth:,.0f}) confirms the trend (Gate 3); a weekly close below realized "
                  "price keeps the capitulation path live, and any prior low is invalidated the "
                  "moment price trades below it."
                  if today > we else
                  f"Template window opens {WINDOW_START} ({(ws - today).days} days). "
                  f"Reclaim of the ${sth:,.0f} STH cost-basis line before then favors "
                  "'bottom already in'; a close below realized price favors the capitulation path."))

    result = {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "rules_version": 2,
        "price": round(price, 0),
        "referee": {
            "reclaim_line": round(sth, 0),
            "reclaim_line_live": sth_live is not None,
            "reclaim_distance_pct": round(100 * (sth - price) / price, 1),
            "capitulation_line": round(realized_price, 0),
            "capitulation_distance_pct": round(100 * (price - realized_price) / price, 1),
            "lth_floor": LTH_REALIZED_PRICE,
            "cycle_low": round(cycle_low, 0),
            "cycle_top": CYCLE_TOP,
            "drawdown_pct": round(100 * (price - CYCLE_TOP) / CYCLE_TOP, 1),
        },
        "window": {
            "start": WINDOW_START, "end": WINDOW_END,
            "in_window": in_window,
            "days_to_start": max(0, (ws - today).days),
            "days_to_end": (we - today).days,
        },
        "metrics": {
            "mvrv": round(mvrv, 3) if mvrv is not None else None,
            "nupl": round(nupl, 3) if nupl is not None else None,
            "realized_price": round(realized_price, 0),
            "realized_price_live": rp_live,
            "onchain_source": (oc or {}).get("source"),
            "wma200": round(wma200, 0) if wma200 else None,
            "dma200": round(dma200, 0) if dma200 else None,
            "mayer": round(mayer, 3) if mayer else None,
            "puell": round(puell, 3) if puell else None,
            "funding_30d_ann_pct": funding,
            "fear_greed": fng,
            "etf_last5": etf5,
            # Is etf_last5 the five latest completed, PUBLISHED US sessions?
            # Consumers must freeze flow-based upgrades unless this is "ok"
            # (and re-validate the dates themselves — defense in depth).
            "etf_window": validate_etf_sessions(
                etf5, datetime.now(timezone.utc).date()),
        },
        "signals": signals,
        "fired": fired,
        "scored": len(scored),
        "verdict": verdict,
        "gates": evaluate_gates(daily, weekly, funding_rates, etf,
                                oi=fetch_open_interest(daily),
                                premium=fetch_coinbase_premium(),
                                sth=sth, realized_price=realized_price,
                                realized_price_live=rp_live),
    }

    try:
        with open(CACHE_PATH, "w") as f:
            json.dump(result, f)
    except OSError:
        pass
    return result


def load_cache():
    try:
        with open(CACHE_PATH) as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return None


if __name__ == "__main__":
    print("Fetching cycle data (20-40s)...")
    res = run_monitor()
    if res.get("error"):
        print("ERROR:", res["error"])
        sys.exit(1)
    ref = res["referee"]
    print(f"\nBTC ${res['price']:,.0f}  ({ref['drawdown_pct']}% from top; cycle low ${ref['cycle_low']:,.0f})")
    print(f"Referee lines: reclaim ${ref['reclaim_line']:,.0f} ({ref['reclaim_distance_pct']:+}%) | "
          f"capitulation ${ref['capitulation_line']:,.0f} ({ref['capitulation_distance_pct']:+}% cushion) | "
          f"LTH floor ${ref['lth_floor']:,.0f}")
    w = res["window"]
    print(f"Template window: {w['start']} → {w['end']}"
          + (" [IN WINDOW]" if w["in_window"]
             else f" (closed {-w['days_to_end']}d ago)" if w["days_to_end"] < 0
             else f" (opens in {w['days_to_start']}d)"))
    print(f"\n{'SIGNAL':<44} {'VALUE':>16}  STATUS")
    print("-" * 76)
    for s in res["signals"]:
        print(f"{s['name']:<44} {s['value']:>16}  {s['status']}")
    print(f"\n{res['verdict']}")
    g = res.get("gates")
    if g:
        print(f"\nUPSIDE GATES ({g['closed']}/4 closed)")
        print("-" * 76)
        for s in g["gates"]:
            print(f"{s['name']:<34} {s['status']:>8}  {s['value']}")
        for s in g.get("supporting", []):
            print(f"{s['name']:<34} {s['status']:>8}  {s['value']}  [supporting]")
        d = g.get("drivers")
        if d:
            print(f"\nWho's driving: {d['label']} — 7d px {d['px_7d']:+.1f}%, "
                  f"OI {d['oi_7d']:+.1f}% ({d['oi_source']}), funding "
                  f"{d['funding_14d_ann_pct']:+.1f}% ann, CB premium "
                  f"{d['coinbase_premium_pct'] if d['coinbase_premium_pct'] is not None else 'n/a'}%"
                  f"\n  {d['detail']}")
        print(f"\n{g['verdict']}")
    print(f"\nCache written to {CACHE_PATH}")
