// Synthetic tests for the BTC daily signal engine (web/btc-daily.js).
// Run: node check-btc.cjs  (Node 18+, no network). Optional dated replay:
// add btc.csv here (date,open,high,low,close; 2016-01-01..2026-12-29).
const {btcSignal,btcBrief,btcBuckets}=require('../../web/btc-daily.js');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
// The dated reference history (Scrypt BTC/USD pages, 2016-01-01..2026-12-29,
// sha256 80b2fdbb...). Resolved relative to this file, or pass an explicit
// path as argv[2]. REQUIRE_REPLAY=1 makes a missing file a test failure.
const CSV=process.argv[2]||path.join(__dirname,'btc.csv');
const day=i=>new Date(Date.UTC(2025,0,1+i)).toISOString().slice(0,10);
const quotes=Array.from({length:240},(_,i)=>({date:day(i),open:100,high:102,low:98,close:100}));
const D=day(239);
const context={asOf:D,rangeSetOn:day(230),floor:95,ceiling:105,spotCvd5d:1,
  etfNet5Sessions:1,oiBtc7dChange:0,fundingHot:false,realizedCap30dChange:0.01};
function replay(patch={},bars=quotes) {
  return btcSignal(bars,D,{context:{...context,...patch}});
}
const check=patch=>btcBrief(replay(patch),D);
const up={floor:90,ceiling:99}, down={floor:101,ceiling:105,spotCvd5d:-1,etfNet5Sessions:-1};
assert.equal(check({}).signal,'HOLD');
assert.equal(check({}).pct,null);
assert.equal(check(up).signal,'BUY');
assert.equal(check(down).signal,'SELL');
assert.equal(check({...up,fundingHot:true,oiBtc7dChange:.1}).signal,'HOLD');
assert.equal(check({...up,spotCvd5d:0}).signal,'HOLD');
for(const k of ['spotCvd5d','etfNet5Sessions','fundingHot','oiBtc7dChange'])
  assert.equal(check({...up,[k]:undefined}).signal,'INCOMPLETE');
assert.equal(check({...down,spotCvd5d:undefined}).signal,'INCOMPLETE');
assert.equal(check({...down,fundingHot:undefined}).signal,'SELL');
assert.equal(check({floor:100}).signal,'HOLD');
assert.equal(check({ceiling:100}).signal,'HOLD');
assert.equal(check({rangeSetOn:day(208)}).signal,'INCOMPLETE');
assert.equal(check({rangeSetOn:day(238)}).signal,'INCOMPLETE');
assert.equal(check({asOf:day(238)}).signal,'INCOMPLETE');
assert.equal(btcBrief(replay(),day(240)).signal,'UNAVAILABLE');
assert.equal(btcBrief(null,D).signal,'UNAVAILABLE');
assert.equal(btcBrief(replay({},quotes.filter((_,i)=>i!==29)),D).signal,'UNAVAILABLE');
const first=quotes.map((q,i)=>i===238?{...q,close:98}:q);
assert.equal(btcBrief(replay(up,first),D).signal,'HOLD');
assert.deepEqual(btcBuckets([.05,-.05,0,.06,-.06].map(ret=>({ret}))).counts,[1,3,1]);
for(let i=0;i<=35;i++) for(let j=0;j<=35-i;j++) {
 const v=btcBuckets(Array.from({length:35},(_,k)=>({ret:k<i ? .08:k<i+j ? 0:-.08})));
 assert.equal(v.pct.reduce((a,b)=>a+b),100);
}
console.log('Passed synthetic action, coverage, boundary and rounding tests');
if(fs.existsSync(CSV)){
const bars=fs.readFileSync(CSV,'utf8').trim().split('\n').slice(1).map(s=>{const [date,o,h,l,c]=s.split(',');return {date,open:+o,high:+h,low:+l,close:+c}});
const date='2026-12-29';
let r=btcSignal(bars,date,{quote:48709});

assert.equal(r.regime,'100');assert.equal(r.entry.spaced.n,77);assert.equal(r.entry.spaced.discountTouched,29);assert.equal(r.entry.timing,'NO CLEAR TIMING EDGE');
assert.equal(btcSignal(bars,'2026-12-30').status,'DATA HOLD');
for(const alt of [bars.slice(-220),bars.slice(0,-1).concat(bars.slice(-2)),bars.slice(0,400).concat(bars.slice(401)),[...bars.slice(0,-1),{...bars.at(-1),low:99999}]]){
 assert.equal(btcSignal(alt,date).status,'DATA HOLD')
}
assert.equal(btcSignal(bars,date,{discount:0}).status,'DATA HOLD')
assert.equal(btcSignal(bars,date,{extraCostBps:10}).entry.spaced.meanExtraBTC<r.entry.spaced.meanExtraBTC,true)
for(const discount of [.03,.05,.08,.1]){
 const v=btcSignal(bars,date,{discount,quote:48709}).entry;
 console.log(discount,v.target,v.spaced,v.overlapping.meanExtraBTC)
}
console.log('Assertions passed')
assert.equal(r.context.coverage,'PARTIAL')
assert.equal(r.context.longTerm,'FALLING TREND')
assert.equal(r.entry.deepCheck.spaced.n,32)
assert.equal(r.entry.deepCheck.spaced.discountTouched,11)
const context={asOf:date,rangeSetOn:'2026-12-22',floor:41000,ceiling:51000,etfNet5Sessions:359300000};
const calc=patch=>btcSignal(bars,date,{context:{...context,...patch}});
assert.equal(calc({}).context.shortTerm,'RANGE BOUND');
assert.equal(calc({asOf:'2026-12-25'}).context.priceState,'RANGE UNKNOWN');
assert.equal(calc({rangeSetOn:'2026-12-28'}).context.priceState,'RANGE UNKNOWN');
assert.equal(calc({floor:48100}).decision,'REASSESS AFTER SUPPORT BREAK');
assert.equal(calc({ceiling:47900,spotCvd5d:1,oiBtc7dChange:-1,fundingHot:false}).context.shortTerm,'BREAKOUT SUPPORTED');
assert.equal(calc({ceiling:47900,spotCvd5d:1,oiBtc7dChange:1,fundingHot:true}).decision,'REVIEW LEVERAGE RISK');
assert.equal(calc({ceiling:47900,spotCvd5d:1}).context.shortTerm,'UNCONFIRMED');


const snapshot=calc({});
const top=btcBrief(snapshot,date);
assert.deepEqual(top.pct,[26,58,16]);
assert.deepEqual(top.counts,[20,45,12]);
assert.deepEqual(snapshot.weekBands.overlapping.counts,[106,258,89]);
assert.equal(top.signal,'HOLD');
assert.equal(btcBrief(snapshot,'2026-12-30').pct,null);
assert.equal(btcBrief({status:'DATA HOLD'},date).pct,null);
assert.deepEqual(btcBuckets([.05,-.05,0].map(ret=>({ret}))).pct,[0,100,0]);

assert.equal(btcBrief(calc({ceiling:47900,spotCvd5d:1,oiBtc7dChange:-1,fundingHot:false}),date).signal,'BUY');
assert.equal(btcBrief(calc({floor:48100,spotCvd5d:-1,etfNet5Sessions:-1}),date).signal,'SELL');
console.log('Reference price replay passed',top.pct);
} else if(process.env.REQUIRE_REPLAY==='1'){
console.error('FAIL: dated replay required but '+CSV+' is missing');process.exit(1);
} else console.log('Reference history skipped. Supply the dated btc.csv to reproduce it.');
