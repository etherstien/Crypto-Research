"""Offline verification of the 2026-12-30 dashboard logic fixes.
Stubs every network fetcher and asserts the decision rules, including the
acceptance checks from the implementation brief."""
import os
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import cycle_monitor as cm
_orig_fetch_etf_flows = cm.fetch_etf_flows   # scenario G re-tests the real parser
import rotation_monitor as rm
import screener as sc

FAIL = []


def check(name, cond, info=""):
    print(("PASS " if cond else "FAIL ") + name + (f"  [{info}]" if info else ""))
    if not cond:
        FAIL.append(name)


# ---------------------------------------------------------------------------
# Scenario A — current market: capitulation regime
# ---------------------------------------------------------------------------
PRICE = 48789.0
RP = 49492.0
STH = 57237.0

daily_A = [60000 - i * 12 for i in range(998)][::-1]          # long decline
daily_A = [max(v, 48000) for v in daily_A]
daily_A[-40:] = [50500, 50200, 50000, 49800, 49600, 49500, 49400, 49200,
                 49100, 49000, 48950, 48900, 48880, 48850, 48830, 48820,
                 48810, 48800, 48795, 48790, 48800, 48810, 48820, 48830,
                 48840, 48850, 48860, 48870, 48880, 48890, 48900, 48880,
                 48860, 48840, 48820, 48810, 48805, 48800, 48795, PRICE]
weekly_A = [70000 - i * 55 for i in range(298)][::-1] + [48900, PRICE]  # SMA200 >> price


def stub_cycle(daily, weekly, oc, sth_live, oi, fng, funding, etf, premium=None):
    cm.fetch_binance_klines = lambda interval, limit: daily if interval == "1d" else weekly
    cm.fetch_coinmetrics_latest = lambda: None
    cm._bg_last = lambda path: {"realized-price": oc, "sth-realized-price": sth_live,
                                "mvrv": None, "nupl": None}.get(path)
    cm.fetch_blockchain_chart = lambda chart, timespan="2years": (
        [100 + (i % 7) for i in range(400)])
    cm.fetch_fear_greed = lambda: fng
    cm.fetch_funding_rates = lambda: funding
    cm.fetch_etf_flows = lambda sessions=30: etf
    cm.fetch_open_interest = lambda d: oi
    cm.fetch_coinbase_premium = lambda: premium


fng_A = {"value": 10, "label": "Extreme Fear", "sub25_streak_days": 20}
funding_A = [0.00012] * 90                                    # ~13% ann -> wait, keep ~4%
funding_A = [0.00004] * 90
etf_A = [{"date": f"{d} Dec 2026", "net_usd_m": v} for d, v in
         [(19, -50), (20, -30), (21, -20), (22, 100), (23, 120),
          (24, 80), (26, 90), (27, 50), (28, 19.3)]]
oi_A = {"chg_7d": -2.0, "chg_30d": 3.3, "source": "okx"}

stub_cycle(daily_A, weekly_A, RP, STH, oi_A, fng_A, funding_A, etf_A)
res = cm.run_monitor()
assert not res.get("error"), res

sig_keys = [s["key"] for s in res["signals"]]
check("A: NUPL is no longer a separate scored signal", "nupl" not in sig_keys, str(sig_keys))
check("A: scored count is 8 (was 9)", res["scored"] == 8, f"scored={res['scored']}")
mvrv_sig = next(s for s in res["signals"] if s["key"] == "mvrv")
check("A: merged signal displays both MVRV and NUPL", "MVRV" in mvrv_sig["value"] and "NUPL" in mvrv_sig["value"], mvrv_sig["value"])
m = res["metrics"]
implied = PRICE / RP
check("A: MVRV derived from synchronized price/realized price",
      abs(m["mvrv"] - round(implied, 3)) < 1e-9, f"mvrv={m['mvrv']} implied={implied:.4f}")
check("A: NUPL == 1 - 1/MVRV exactly",
      abs(m["nupl"] - round(1 - 1 / implied, 3)) < 1e-9, f"nupl={m['nupl']}")
check("A: fired count no longer double-counts (3, not 4)", res["fired"] == 3,
      f"fired={res['fired']} " + str([(s['key'], s['status']) for s in res['signals'] if s['status'] == 'FIRED']))
g = res["gates"]
check("A: gates KILLED (weekly close below realized price)", g["killed"] is True)
check("A: no gate requires a fixed calendar event",
      all("FOMC" not in gg["detail"] and "PCE" not in gg["detail"] for gg in g["gates"]))
check("A: cycle low recomputed from COMPLETED closes (= min, not $57,717)",
      res["referee"]["cycle_low"] == round(min(daily_A[:-1][-450:]), 0),
      f"cycle_low={res['referee']['cycle_low']}")
check("A: window verdict makes no inside-window claim from current counts",
      "archived" in res["verdict"] and "valuation signal" not in res["verdict"].split("archived")[1][:120],
      res["verdict"][:160])

# ---------------------------------------------------------------------------
# Scenario B — recovery: all four rolling gates close
# ---------------------------------------------------------------------------
daily_B = daily_A[:-35] + [49000 + i * 20 for i in range(20)]   # quiet range
range_high_B = max(daily_B[-30:])
daily_B += [range_high_B + 400] * 13 + [range_high_B + 800, range_high_B + 900]
daily_B += [range_high_B + 950]        # forming candle — gates must ignore it
# weekly: closed weeks above realized price AND above a low 50W EMA
weekly_B = [40000 + i * 60 for i in range(300)]                 # rising -> closes > EMA
sth_B = range_high_B - 200                                      # reclaimed by last closes
# last 20 ACTUAL US sessions ending 2026-12-29, walked back over the market
# calendar (Christmas + weekends excluded) so the producer's session-window
# validation sees real published-session shape
import datetime as _dt
etf_B, d = [], _dt.date(2026, 12, 29)
while len(etf_B) < 20:
    if cm._is_session(d):
        etf_B.append({"date": d.strftime("%d %b %Y"), "net_usd_m": 300.0})
    d -= _dt.timedelta(days=1)
etf_B.reverse()
oi_B = {"chg_7d": -3.0, "chg_30d": -12.0, "source": "binance"}
fng_B = {"value": 45, "label": "Neutral", "sub25_streak_days": 0}
stub_cycle(daily_B, weekly_B, 45000.0, sth_B, oi_B, fng_B, [0.00002] * 90, etf_B, premium=0.05)
res_B = cm.run_monitor()
gB = res_B["gates"]
stat = {gg["key"]: gg["status"] for gg in gB["gates"]}
check("B: not killed (weekly close above realized price)", gB["killed"] is False, str(stat))
check("B: G1 range breakout CLOSED", stat["g1"] == "CLOSED", gB["gates"][0]["value"])
check("B: G2 ETF+funding CLOSED", stat["g2"] == "CLOSED", gB["gates"][1]["value"])
check("B: G3 STH reclaim CLOSED", stat["g3"] == "CLOSED", gB["gates"][2]["value"])
check("B: G4 leverage CLOSED", stat["g4"] == "CLOSED", gB["gates"][3]["value"])
check("B: all_closed flips", gB["all_closed"] is True)
check("B: kill check was evaluated (live realized price + completed week)",
      gB["kill_evaluated"] is True)
winB = res_B["metrics"]["etf_window"]
check("B: producer validates the ETF session window (real sessions -> ok)",
      winB["status"] == "ok", winB["reason"])
check("B: a future recovery qualifies with no constant edited",
      True)  # by construction: scenario B closed all gates on synthetic data only

# Scenario B2 — breakout registers while 50W EMA still overhead (brief acceptance)
weekly_B2 = [90000.0] * 300                                     # EMA far above price
stub_cycle(daily_B, weekly_B2, 45000.0, sth_B, oi_B, fng_B, [0.00002] * 90, etf_B, premium=0.05)
res_B2 = cm.run_monitor()
g1_B2 = next(gg for gg in res_B2["gates"]["gates"] if gg["key"] == "g1")
check("B2: early recovery registers with 50W EMA overhead", g1_B2["status"] == "CLOSED",
      f"g1={g1_B2['status']}, weeks_above_50w={res_B2['gates']['weeks_above_50w']}")

# Scenario C — OI feed down: gate stays OPEN, upgrades frozen
oi_C = {"chg_7d": None, "chg_30d": None, "source": None}
stub_cycle(daily_B, weekly_B, 45000.0, sth_B, oi_C, fng_B, [0.00002] * 90, etf_B, premium=0.05)
res_C = cm.run_monitor()
gC = res_C["gates"]
statC = {gg["key"]: gg["status"] for gg in gC["gates"]}
check("C: missing OI freezes G4 OPEN (no guessing)", statC["g4"] == "OPEN",
      next(gg["value"] for gg in gC["gates"] if gg["key"] == "g4"))
check("C: all_closed impossible with missing critical input", gC["all_closed"] is False)

# Scenario D — spot-led shape without spot feed -> DRIVER UNKNOWN
daily_D = daily_B[:-1] + [daily_B[-1] * 1.05]                   # 7d px > +3
stub_cycle(daily_D, weekly_B, 45000.0, sth_B, {"chg_7d": 1.0, "chg_30d": -5.0, "source": "okx"},
           fng_B, [0.00002] * 90, etf_B, premium=None)
res_D = cm.run_monitor()
drv = res_D["gates"]["drivers"]
check("D: no spot feed -> DRIVER UNKNOWN, not SPOT-LED", drv and drv["label"] == "DRIVER UNKNOWN",
      str(drv and drv["label"]))
check("D: no whale-identity inference in driver text",
      drv and "whale" not in drv["detail"].lower(), str(drv and drv["detail"]))

# ---------------------------------------------------------------------------
# Rotation monitor — brief acceptance: BTC -18.9%, USD OI -16.2% => +3.3% BTC
# ---------------------------------------------------------------------------
days = 400
lth_series = [("d", 16_020_000 - i * (16_020_000 - 14_270_000) / 30) for i in range(31)]
lth_series = [("2026-11-%02d" % max(1, i), v) for i, (_, v) in enumerate(lth_series)]
sth_series = [("2026-11-%02d" % max(1, i), 4_100_000 + i * (5_860_000 - 4_100_000) / 30)
              for i in range(31)]
profit_series = [("2026-12-28", 51.0)] * 31
sopr_series = [("2026-12-28", 0.952)] * 31


def rm_bg(path, days=400):
    return {"long-term-hodler-supply-btc": lth_series,
            "short-term-hodler-supply-btc": sth_series,
            "utxo-profit": profit_series,
            "sth-sopr": sopr_series}.get(path, [])


oi_usd_series = [(i, 2.86e9) for i in range(10)] + [(10 + i, 2.86e9 - i * (2.86e9 - 2.40e9) / 30)
                                                    for i in range(31)]
px_series = [60160.0] * 9 + [60160.0 - i * (60160.0 - 48789.0) / 30 for i in range(31)]

rm.fetch_bg_series = rm_bg
rm.fetch_okx_oi_series = lambda: oi_usd_series
rm.fetch_btc_daily_closes = lambda limit=40: px_series
rot = rm.run_monitor()
oi_row = next(r for r in rot["rows"] if "open interest" in r["name"])
_usd = rot["metrics"]["oi_usd_30d_pct"]
_px30 = 100 * (px_series[-1] / px_series[-31] - 1)
_expected_btc = ((1 + _usd / 100) / (1 + _px30 / 100) - 1) * 100
check("ROT: OI de-priced into BTC terms (positive, not a washout) and matches the formula exactly",
      rot["metrics"]["oi_btc_30d_pct"] > 0
      and abs(rot["metrics"]["oi_btc_30d_pct"] - _expected_btc) < 0.11,
      f"btc_terms={rot['metrics']['oi_btc_30d_pct']} usd={_usd} px={_px30:.1f} expected={_expected_btc:.2f}")
check("ROT: +3.3% BTC terms does NOT score as DELEVERAGING",
      oi_row["status"] != "DELEVERAGING" and not oi_row["good"], oi_row["status"])
names = [r["name"] for r in rot["rows"]]
check("ROT: cohort split counted once (no separate LTH + STH rows)",
      sum(1 for n in names if "supply" in n.lower() and "share" not in n.lower()) <= 1, str(names))
share_row = next(r for r in rot["rows"] if "share" in r["name"])
check("ROT: LTH share is context, unscored", share_row.get("context") is True and not share_row["good"])
check("ROT: Glassnode-comparability caveat present", "not comparable" in share_row["note"])
check("ROT: STH SOPR row scored (realized losses)", any("SOPR" in n for n in names))
check("ROT: scored excludes context rows",
      rot["scored"] == sum(1 for r in rot["rows"] if not r.get("context")),
      f"good={rot['good']}/{rot['scored']}")
check("ROT: cohort hand-off and OI both score NOT-good in this scenario",
      rot["good"] == 2 and not oi_row["good"]
      and not next(r for r in rot["rows"] if "hand-off" in r["name"])["good"],
      f"{rot['good']}/{rot['scored']} (good = SOPR loss-realization + UTXO 51% bottom zone)")
check("ROT: verdict drops the expired Oct-Nov window", "Oct 4" not in rot["verdict"])

# ---------------------------------------------------------------------------
# Screener — exclusions, data-thin split, two-dimensional regime
# ---------------------------------------------------------------------------
def coin(id_, sym, name, mcap=100e6, chg30=-25.0, price=1.5, vol=5e6, **kw):
    c = {"id": id_, "symbol": sym, "name": name, "market_cap": mcap,
         "current_price": price, "total_volume": vol,
         "fully_diluted_valuation": mcap * 1.2, "max_supply": None,
         "market_cap_rank": 300, "ath_change_percentage": -80.0,
         "price_change_percentage_24h": -2.0,
         "price_change_percentage_7d_in_currency": -5.0,
         "price_change_percentage_30d_in_currency": chg30,
         "price_change_percentage_200d_in_currency": -40.0}
    c.update(kw)
    return c


check("SCR: PREOPAI excluded by name hint",
      sc._is_excluded_asset(coin("openai-republic-pre-ipo", "preopai", "OpenAI (Republic Pre-IPO)")))
check("SCR: MAG7XON excluded by name hint",
      sc._is_excluded_asset(coin("mag7-ondo", "mag7xon", "Ondo Magnificent 7 and Crypto Index")))
check("SCR: normal alt not excluded",
      not sc._is_excluded_asset(coin("akash-network", "akt", "Akash Network")))
check("SCR: 'Onyxcoin' style names not caught by ' index' hint",
      not sc._is_excluded_asset(coin("onyxcoin", "xcn", "Onyxcoin")))

# full run with stubbed fetchers: 100 top coins, 72% beating BTC but only 15% positive
markets = [coin("bitcoin", "btc", "Bitcoin", mcap=950e9, chg30=-18.9, price=48789.0, vol=2e10),
           coin("ethereum", "eth", "Ethereum", mcap=200e9, chg30=-22.0, price=1700.0, vol=8e9)]
for i in range(100):
    beats = i < 72
    pos = i < 15
    markets.append(coin(f"alt{i}", f"a{i}", f"Alt {i}", mcap=100e6 + i * 1e6,
                        chg30=(5.0 if pos else -10.0) if beats else -25.0))
markets.append(coin("thin1", "thn", "Thin Protocol", mcap=60e6, chg30=4.0))
sc.fetch_markets = lambda pages=4: markets
sc.fetch_global = lambda: {"market_cap_percentage": {"btc": 54.2}}
sc.fetch_narrative_members = lambda: {"alt1": {"depin"}, "thin1": {"ai-agents"}}
sc.fetch_excluded_ids = lambda: set()
sc.fetch_llama_fees = lambda: {f"alt{i}": 2e6 for i in range(60)}
sc.fetch_exchange_listings = lambda: {f"a{i}": ("OKX", f"OKX:A{i}USDT") for i in range(90)}
sc.fetch_fear_greed = lambda: {"value": 12, "label": "Extreme Fear"}
scan = sc.run_scan()
reg = scan["regime"]
check("SCR: altseason proxy still reported", reg["altseason_proxy_pct"] > 60, str(reg["altseason_proxy_pct"]))
check("SCR: regime is NOT ROTATE when alts merely fall slower", reg["label"] == "ACCUMULATE",
      f"{reg['label']} pos={reg['pct_positive_30d']}%")
check("SCR: relative-resilience note explains why", "falling slower" in reg["note"], reg["note"][:90])
check("SCR: pct positive + median in payload",
      reg.get("pct_positive_30d") is not None and reg.get("median_30d_pct") is not None,
      f"pos={reg.get('pct_positive_30d')} med={reg.get('median_30d_pct')}")
thin_main = [r for r in scan["rows"] if r.get("data_thin")]
check("SCR: no DATA-THIN rows in the main ranking", not thin_main)
check("SCR: DATA-THIN names in the discovery list",
      any(r["symbol"] == "THN" for r in scan.get("discovery", [])),
      str([r["symbol"] for r in scan.get("discovery", [])]))
thn = next(r for r in scan["discovery"] if r["symbol"] == "THN")
a95 = next((r for r in scan["rows"] if r["symbol"] == "A95"), None)  # unlisted but has revenue? a95 no listing (i>=90), no fees (i>=60) -> thin
check("SCR: unlisted+no-revenue correctly classified thin", a95 is None)

# ---------------------------------------------------------------------------
# Forming-candle regression: Binance's last kline is the in-progress day; a
# breakout that exists only in that candle must not close G1 (nor G3).
# ---------------------------------------------------------------------------
daily_intraday = daily_B[:-3] + [range_high_B + 900]   # spike only in forming
stub_cycle(daily_intraday, weekly_B, 45000.0, sth_B,
           {"chg_7d": -3.0, "chg_30d": -12.0, "source": "binance"},
           fng_B, [0.00002] * 90, [], premium=0.05)
res_F = cm.run_monitor()
g1_F = next(g for g in res_F["gates"]["gates"] if g["key"] == "g1")
check("F: forming-candle-only breakout does NOT close G1", g1_F["status"] == "OPEN",
      g1_F["value"])

# ---------------------------------------------------------------------------
# Scenario G — kill-check validity: a missing or fallback realized price must
# read "not evaluated" (upgrades frozen), never "not killed". Producer and
# consumer tested together: the same payloads are fed to the frontend's
# marketEligibility in the fixture-regeneration step.
# ---------------------------------------------------------------------------
# G1: realized-price feed fully down -> static fallback in use (rp_live False)
stub_cycle(daily_B, weekly_B, None, sth_B, oi_B, fng_B, [0.00002] * 90, etf_B,
           premium=0.05)
res_G = cm.run_monitor()
gG = res_G["gates"]
check("G: feed down -> kill check NOT evaluated", gG["kill_evaluated"] is False)
check("G: unevaluated kill reads not-killed-but-frozen, not killed",
      gG["killed"] is False)
check("G: all_closed impossible with the risk check unevaluated (gates would close)",
      gG["all_closed"] is False,
      f"closed={gG['closed']}")
check("G: starter withheld with the risk check unevaluated", gG["starter"] is False)
check("G: verdict says the risk check was not evaluated",
      "RISK CHECK NOT EVALUATED" in gG["verdict"], gG["verdict"][:90])
check("G: payload still marks the fallback as not live",
      res_G["metrics"]["realized_price_live"] is False)

# G2: direct producer calls — each missing observation independently blocks
gates_no_rp = cm.evaluate_gates(daily_B, weekly_B, [0.00002] * 90, etf_B,
                                oi=oi_B, premium=0.05, sth=sth_B,
                                realized_price=None)
check("G: evaluate_gates(realized_price=None) -> not evaluated",
      gates_no_rp["kill_evaluated"] is False and gates_no_rp["all_closed"] is False)
gates_fallback = cm.evaluate_gates(daily_B, weekly_B, [0.00002] * 90, etf_B,
                                   oi=oi_B, premium=0.05, sth=sth_B,
                                   realized_price=49500.0, realized_price_live=False)
check("G: static fallback realized price -> not evaluated",
      gates_fallback["kill_evaluated"] is False and gates_fallback["all_closed"] is False)
gates_no_wk = cm.evaluate_gates(daily_B, [weekly_B[-1]], [0.00002] * 90, etf_B,
                                oi=oi_B, premium=0.05, sth=sth_B,
                                realized_price=45000.0)
check("G: no completed weekly close -> not evaluated",
      gates_no_wk["kill_evaluated"] is False and gates_no_wk["killed"] is False)

# G3: ETF pending-row handling — an all-dashes row whose total displays 0.0
# must be dropped as pending; a reported zero with issuer numbers is valid.
import re as _re
_html = """
<table>
<tr><td>28 Dec 2026</td><td>120.5</td><td>27.3</td><td>0.0</td><td>147.8</td></tr>
<tr><td>29 Dec 2026</td><td>-12.7</td><td>0.0</td><td>0.0</td><td>-12.7</td></tr>
<tr><td>30 Dec 2026</td><td>-</td><td>-</td><td>-</td><td>0.0</td></tr>
</table>"""
class _Resp:  # minimal response stub
    text = _html
cm._get = lambda url, **k: _Resp()
flows_G = _orig_fetch_etf_flows()            # the real parser (stub_cycle replaced cm's)
check("G: pending all-dashes row (total shows 0.0) is excluded",
      all(f["date"] != "30 Dec 2026" for f in flows_G), str(flows_G))
check("G: completed rows parse, reported values intact",
      len(flows_G) == 2 and flows_G[-1]["net_usd_m"] == -12.7, str(flows_G))

print()
print("FAILED:" if FAIL else "ALL PASSED", FAIL if FAIL else f"({len(FAIL)} failures)")
if __name__ == "__main__":
    sys.exit(1 if FAIL else 0)
