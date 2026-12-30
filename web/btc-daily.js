/*
  BTC daily entry research | v1.2 | 2026-12-30 | No orders or network calls.
  CommonJS: const {btcSignal} = require('./btc-daily.js')
  Browser: load as a classic script and call btcSignal(bars, expectedDate, options).
  Input: complete daily BTC/USD candles sorted oldest first, one venue set, one
  day boundary. Use {date:"YYYY-MM-DD",open,high,low,close} with numeric prices.
  expectedDate MUST be the last fully completed provider date from your clock,
  not the last row's date. Drop any live bar before calling. Check status first.
  Optional {quote:48709, discount:0.05, waitDays:7, extraCostBps:0}.
  quote is a display-only reference. Lock it once a plan begins. Do not
  reprice the target or restart the deadline on tomorrow's signal.
  extraCostBps is an incremental haircut on BTC received under the delay plan.
  Optional context object aligned to expectedDate. Use only information available
  as of decision time. Omit unknown or stale inputs, never fill with zero.
  context = {asOf:expectedDate, floor, ceiling, rangeSetOn:"YYYY-MM-DD",
    spotCvd5d, etfNet5Sessions, oiBtc7dChange, fundingHot, realizedCap30dChange}
  Set range before the first of the two confirmation closes. Retire it after
  at most 30 days. The other numeric context fields use their signs only.
  fundingHot is boolean, e.g. above its trailing 90th percentile.
  No intraday data or real fills. Treat performance as exploratory.
*/
'use strict';
function btcSignal(bars, expectedDate, options = {}) {
  const {quote,discount=.05,waitDays=7,extraCostBps=0} = options;
  const invalid = reason => ({status:'DATA HOLD',reason});
  if(!Array.isArray(bars)||bars.length<231) return invalid('Need 231+ daily candles');
  if(!(discount>0&&discount<1&&Number.isFinite(discount)) ||
     !Number.isInteger(waitDays)||waitDays<1||waitDays>90 ||
     !(Number.isFinite(extraCostBps)&&extraCostBps>=0&&extraCostBps<10000) ||
     (quote!==undefined && !(Number.isFinite(quote)&&quote>0))) return invalid('Bad options');
  const n=bars.length, end=n-1, current=bars[end];
  if(!expectedDate||current?.date!==expectedDate) return invalid('Stale or unfinished candle');
  let prev;
  for(const b of bars) {
    const stamp=Date.parse(b?.date+'T00:00:00Z');
    if(!b||!Number.isFinite(stamp)||new Date(stamp).toISOString().slice(0,10)!==b.date||
       (prev!==undefined&&stamp-prev!==86400000)) return invalid('Missing, duplicate or unordered dates');
    if(![b.open,b.high,b.low,b.close].every(x=>Number.isFinite(x)&&x>0)||
       b.high<Math.max(b.open,b.close)||b.low>Math.min(b.open,b.close)) return invalid('Invalid prices on '+b.date);
    prev=stamp;
  }
  const avg=a=>a.length?a.reduce((s,x)=>s+x,0)/a.length:null;
  const median=a=>{
    const v=[...a].sort((a,b)=>a-b), k=Math.floor(v.length/2);
    return !v.length?null:v.length%2?v[k]:(v[k-1]+v[k])/2;
  };
  const c=bars.map(b=>b.close);
  const ma=(i,h)=>avg(c.slice(i-h+1,i+1));
  const ma200=c.map((_,i)=>i<199?null:ma(i,200));
  // Exact match on three binary features, all observable at signal close.
  const state=i=>[c[i]>ma(i,20),c[i]>=ma200[i],ma200[i]>ma200[i-30]].map(Number).join('');
  const regime=state(end), candidates=[];
  for(let i=229;i<end;i++)
    if(bars[i].date>='2018-01-01'&&state(i)===regime) candidates.push(i);
  function observations(h,delay=false,deepOnly=false) {
    const all=[],spaced=[];
    let last=-Infinity;
    for(const i of candidates) {
      if(deepOnly && c[i]>=.8*ma200[i]) continue;
      if(i+h>end) break; // Outcomes must have matured by the signal date.
      const entry=bars[i+1].open, final=c[i+h];
      let low=Infinity;
      for(let j=i+1;j<=i+h;j++) low=Math.min(low,bars[j].low);
      const row={date:bars[i].date,ret:final/entry-1,adverse:low/entry-1};
      if(delay) {
        row.filled=low<=entry*(1-discount);
        row.waitPrice=row.filled?entry*(1-discount):final;
        row.edge=(entry/row.waitPrice)*(1-extraCostBps/10000)-1;
      }
      all.push(row);
      // Separate each signal day and its h subsequent days from the next set.
      if(i>last+h) {spaced.push(row);last=i;}
    }
    return {all,spaced};
  }
  function summary(a) {
    const positive=a.filter(r=>r.ret>0).length;
    return {n:a.length,positive,upFraction:a.length?positive/a.length:null,
      medianReturn:median(a.map(r=>r.ret)),medianWorstMove:median(a.map(r=>r.adverse))};
  }
  const outlook={}, weekBands={};
  for(const h of [7,14,30,90,180,365]) {
    const {all,spaced}=observations(h);
    if(h===7) {weekBands.spaced=btcBuckets(spaced);weekBands.overlapping=btcBuckets(all);}
    const s=summary(spaced), a=summary(all);
    // Display a lean only on sufficient, directionally consistent evidence.
    const lean=s.n<30?'TOO FEW CASES':
      s.upFraction>=.60&&a.upFraction>=.60?'UPWARD':
      s.upFraction<=.40&&a.upFraction<=.40?'DOWNWARD':'MIXED';
    outlook[h]={lean,spaced:s,overlapping:a};
  }
  const {all,spaced}=observations(waitDays,true);
  function timingSummary(a) {
    const hits=a.filter(r=>r.filled).length;
    return {n:a.length,discountTouched:hits,touchFraction:a.length?hits/a.length:null,
      waitWins:a.filter(r=>r.edge>0).length,meanExtraBTC:avg(a.map(r=>r.edge)),
      medianMissReturn:median(a.filter(r=>!r.filled).map(r=>r.ret))};
  }
  const base=timingSummary(spaced), check=timingSummary(all);
  const years=[...new Set(spaced.map(r=>r.date.slice(0,4)))];
  const omitYear=years.map(y=>({excluded:y,edge:avg(spaced.filter(r=>!r.date.startsWith(y)).map(r=>r.edge))}));
  // Research guardrails, not learned or optimized thresholds. Leave-one-year
  // sensitivity removes signal years, not necessarily all outcome days in them.
  const strong=sign=>base.n>=30&&years.length>=4&&
    sign*base.meanExtraBTC>.005&&sign*check.meanExtraBTC>.005&&
    omitYear.every(r=>r.edge!==null&&sign*r.edge>0);
  const timing=base.n<30||years.length<4?'TOO FEW CASES':
    strong(1)?'WAIT FAVORED':strong(-1)?'EARLIER ENTRY FAVORED':'NO CLEAR TIMING EDGE';
  const ref=quote??current.close;
  const deep=c[end]<.8*ma200[end];
  const sample=deep?observations(waitDays,true,true):null;
  const deepCheck=sample?{spaced:timingSummary(sample.spaced),overlapping:timingSummary(sample.all)}:null;
  const depthConflict=deep&&timing!=='NO CLEAR TIMING EDGE'&&timing!=='TOO FEW CASES'&&
    (deepCheck.spaced.n<15||[deepCheck.spaced,deepCheck.overlapping].some(a=>a.meanExtraBTC*base.meanExtraBTC<=0));
  const ctx=options.context?.asOf===expectedDate?options.context:{};
  const {floor,ceiling,rangeSetOn,spotCvd5d,etfNet5Sessions,oiBtc7dChange,fundingHot,realizedCap30dChange}=ctx;
  const hasRange=[floor,ceiling].every(Number.isFinite)&&floor>0&&floor<ceiling&&
    bars.slice(end-30,end-1).some(b=>b.date===rangeSetOn);
  const flowKnown=[spotCvd5d,etfNet5Sessions].every(Number.isFinite);
  const demand=!flowKnown?'UNKNOWN':spotCvd5d>0&&etfNet5Sessions>0?'POSITIVE':
    spotCvd5d<0&&etfNet5Sessions<0?'NEGATIVE':'MIXED';
  const leverage=(!Number.isFinite(oiBtc7dChange)||typeof fundingHot!=='boolean')?'UNKNOWN':
    oiBtc7dChange>0&&fundingHot?'ELEVATED':'NO FLAG';
  const priceState=!hasRange?'RANGE UNKNOWN':c[end]<floor?'BREAKDOWN':
    Math.min(c[end],c[end-1])>ceiling?'TWO CLOSES ABOVE':c[end]>ceiling?'FIRST CLOSE ABOVE':'INSIDE RANGE';
  const shortTerm=priceState==='BREAKDOWN'?'DOWNSIDE RISK':
    priceState==='TWO CLOSES ABOVE'&&demand==='POSITIVE'&&leverage==='NO FLAG'?'BREAKOUT SUPPORTED':
    priceState==='INSIDE RANGE'?'RANGE BOUND':'UNCONFIRMED';
  const above=c[end]>ma200[end], rising=ma200[end]>ma200[end-30];
  const longTerm=above&&rising&&Number.isFinite(realizedCap30dChange)&&realizedCap30dChange>0?'UPTREND WITH CAPITAL GROWTH':
    !above&&!rising?'FALLING TREND':'TRANSITION';
  const decision=priceState==='BREAKDOWN'?'REASSESS AFTER SUPPORT BREAK':
    leverage==='ELEVATED'?'REVIEW LEVERAGE RISK':depthConflict?'NO CLEAR TIMING EDGE':timing;
  const missing=[];
  if(!hasRange) missing.push('dated price range');
  if(!Number.isFinite(spotCvd5d)) missing.push('spot flow');
  if(!Number.isFinite(etfNet5Sessions)) missing.push('ETF flow');
  if(!Number.isFinite(oiBtc7dChange)) missing.push('BTC open interest');
  if(typeof fundingHot!=='boolean') missing.push('funding');
  if(!Number.isFinite(realizedCap30dChange)) missing.push('realized cap');
  const context={missing,range:hasRange?{floor,ceiling,rangeSetOn}:null,
    spotCvd5d,etfNet5Sessions,priceState,demand,leverage,shortTerm,longTerm,deepDiscount:deep,
    coverage:[hasRange,flowKnown,leverage!=='UNKNOWN',Number.isFinite(realizedCap30dChange)].every(Boolean)?'FULL':'PARTIAL'};

  return {status:'RESEARCH',version:'1.2',asOf:expectedDate,regime,
    features:{close:current.close,ma20:ma(end,20),ma200:ma200[end],
      ma200Change30:ma200[end]/ma200[end-30]-1,return30:c[end]/c[end-30]-1},
    weekBands,context,decision,entry:{timing,deepCheck,ref,target:ref*(1-discount),discount,waitDays,extraCostBps,
      spaced:base,overlapping:check,omitYear},outlook};
}
if(typeof module!=='undefined'&&module.exports) module.exports={btcSignal};

// Seven-day outcomes. +5% and -5% exactly both belong to Hold.
function btcBuckets(rows) {
  const counts=[0,0,0];
  for(const {ret} of rows) {
    if(!Number.isFinite(ret)) throw new Error("Invalid weekly return");
    counts[ret>.05+1e-12?0:ret<-.05-1e-12?2:1]++;
  }
  const n=rows.length;
  if(!n) return {n,counts,pct:null};
  const pct=counts.map(x=>Math.floor(100*x/n));
  const order=[1,0,2].sort((a,b)=>(100*counts[b]%n)-(100*counts[a]%n));
  const left=100-pct[0]-pct[1]-pct[2];
  for(let k=0;k<left;k++) pct[order[k]]++;
  return {n,counts,pct};
}
// v1.2 — Historical bands describe outcomes independently of the action.
function btcBrief(r,expectedDate) {
  const blank=reason=>({signal:'UNAVAILABLE',reason,pct:null});
  if(!expectedDate||r?.status!=='RESEARCH'||r.asOf!==expectedDate||
     r.version!=='1.2'||!r.context||!Array.isArray(r.context.missing))
    return blank('Waiting for a current, verified daily snapshot.');
  const ctx=r.context, hist=r.weekBands?.spaced;
  const pct=hist?.n>=30&&Array.isArray(hist.pct)?hist.pct:null;
  const flow=[ctx.spotCvd5d,ctx.etfNet5Sessions];
  const missing=ctx.missing;
  let signal='HOLD',reason='Price closed inside the established range.';
  if(!ctx.range||ctx.priceState==='RANGE UNKNOWN'){
    signal='INCOMPLETE';reason='Support and resistance need a valid date and range.';
  } else if(ctx.priceState==='BREAKDOWN'){
    if(flow.some(x=>Number.isFinite(x)&&x>=0)) reason='Support broke, but selling lacks confirmation.';
    else if(ctx.demand==='NEGATIVE'){
      signal='SELL';reason='Support broke and both flows are negative. Review exposure.';
    } else {signal='INCOMPLETE';reason='Support broke. Flow confirmation is missing.';}
  } else if(ctx.priceState==='TWO CLOSES ABOVE'){
    if(ctx.leverage==='ELEVATED') reason='Price broke out with elevated leverage.';
    else if(flow.some(x=>Number.isFinite(x)&&x<=0)) reason='The breakout lacks flow confirmation.';
    else if(ctx.demand==='POSITIVE'&&ctx.leverage==='NO FLAG'){
      signal='BUY';reason='Two closes above resistance, positive flows and no leverage warning.';
    } else {signal='INCOMPLETE';reason='The breakout needs verified flow and leverage data.';}
  } else if(ctx.priceState==='FIRST CLOSE ABOVE') reason='One close above resistance. A second is needed.';
  else if(ctx.priceState!=='INSIDE RANGE') return blank('Invalid range state.');
  if(signal==='INCOMPLETE'&&missing.length) reason+=' Missing '+missing.join(', ')+'.';
  const timingLabels={'WAIT FAVORED':'Waiting favored','EARLIER ENTRY FAVORED':'Earlier entry favored',
    'TOO FEW CASES':'Limited history','NO CLEAR TIMING EDGE':'No clear timing edge',
    'REASSESS AFTER SUPPORT BREAK':'Review support','REVIEW LEVERAGE RISK':'Review leverage'};
  const entry=signal==='SELL'?'Review exposure':signal==='INCOMPLETE'?'Check inputs':
    timingLabels[r.decision]||'Timing unavailable';
  const trend=({'FALLING TREND':'Falling','UPTREND WITH CAPITAL GROWTH':'Rising',
    'TRANSITION':'In transition'})[ctx.longTerm]||'Unknown';
  const next=ctx.range?'Support $'+ctx.range.floor.toLocaleString('en-US')+
    ' · Resistance $'+ctx.range.ceiling.toLocaleString('en-US'):'Range unavailable';
  return {signal,reason,entry,trend,next,missing,partial:missing.length>0,
    asOf:r.asOf,n:hist?.n||0,pct,counts:pct?hist.counts:null};
}
if(typeof module!=='undefined'&&module.exports) Object.assign(module.exports,{btcBrief,btcBuckets});
