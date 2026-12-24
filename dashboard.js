'use strict';
/* Self-contained read-only dashboard HTML (no external assets).
 * String.raw: backslashes below reach the browser as written. */
const HTML = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>SAM Signal Executor</title>
<style>
 :root{--bg:#0f1115;--card:#171b22;--line:#262c38;--ink:#e6e8ec;--mute:#9aa3b2;--ok:#4ade80;--bad:#f87171;--warn:#fbbf24}
 *{box-sizing:border-box}
 body{font-family:system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--ink);margin:0 auto;padding:16px;max-width:1120px;font-size:14px;line-height:1.45}
 h1{font-size:18px;margin:0} h2{font-size:15px;margin:24px 0 8px}
 .ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}.mute{color:var(--mute)}
 .num{font-variant-numeric:tabular-nums}
 header{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px}
 .pill{font-size:13px;font-weight:600;border:1px solid currentColor;border-radius:99px;padding:2px 10px}
 #updated{color:var(--mute);font-size:13px;margin-left:auto}
 #entries{margin-top:6px;color:var(--mute)}
 .note{border:1px solid var(--line);border-left:4px solid var(--warn);background:var(--card);border-radius:8px;padding:10px 12px;margin-top:10px}
 .note.crit{border-left-color:var(--bad)} .note b{display:block}
 .card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
 .stats{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:14px}
 .k{font-size:13px;color:var(--mute)} .v{font-size:22px;font-weight:600}
 .pos{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:10px}
 .row{display:flex;justify-content:space-between;align-items:baseline;gap:12px}
 .name{font-size:16px;font-weight:600} .gain{font-size:20px;font-weight:600}
 .track{position:relative;height:6px;border-radius:3px;background:#303848;margin:14px 6px 8px}
 .track i{position:absolute;top:-4px;width:14px;height:14px;margin-left:-7px;border-radius:50%;background:var(--ink);border:2px solid var(--card)}
 .state{margin-top:8px;padding-top:8px;border-top:1px solid var(--line);font-size:13px}
 .cols{display:grid;grid-template-columns:3fr 2fr;gap:0 24px;align-items:start}
 .list{padding:4px 14px} .list>div{padding:7px 0;border-bottom:1px solid var(--line)} .list>div:last-child{border-bottom:0}
 .ev{display:grid;grid-template-columns:auto 1fr;gap:10px;overflow-wrap:anywhere} .ev time{min-width:62px;color:var(--mute);white-space:nowrap}
 .list .row span:last-child{text-align:right}
 .stale #live{opacity:.45}
 @media(max-width:760px){.stats{grid-template-columns:1fr 1fr}.cols{grid-template-columns:1fr}.pos{grid-template-columns:1fr}}
</style></head><body>
<header><h1>SAM Signal Executor</h1><span id="mode"></span><span id="updated">Loading…</span></header>
<div id="conn" role="alert"></div>
<div id="live">
 <div id="entries"></div>
 <div id="problems" role="status"></div>
 <div class="stats" id="stats"></div>
 <h2>Open positions</h2><div class="pos" id="positions"></div>
 <div class="cols">
  <div><h2>Recent activity</h2><div class="card list" id="events"></div></div>
  <div>
   <h2>Exit plan</h2><div class="card list" id="exits"></div>
   <h2>Entry rules</h2><div class="card list" id="rules"></div>
   <h2>Past days</h2><div class="card list" id="days"></div>
   <h2>System</h2><div class="card list" id="system"></div>
  </div>
 </div>
</div>
<script>
const $ = id => document.getElementById(id);
const esc = s => String(s==null?'':s).replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const usd = v => v==null ? '—' : (v<0?'−':'')+'$'+Math.abs(Number(v)).toFixed(2);
const gain = v => v==null ? '—' : (v>0?'+':'')+usd(v);
const pct = v => v==null ? '—' : (v>0?'+':v<0?'−':'')+Math.abs(v*100).toFixed(1)+'%';
const p100 = v => +(v*100).toFixed(2);
const tone = v => v>0?'ok':v<0?'bad':'';
const age = ms => ms==null ? 'never' : ms<2000 ? 'now' : ms<60000 ? Math.round(ms/1000)+'s ago' : ms<3600000 ? Math.round(ms/60000)+'m ago' : ms<172800000 ? Math.round(ms/3600000)+'h ago' : Math.round(ms/86400000)+'d ago';
// Always New York time: every rule and cutoff is in ET, wherever the reader is.
const ET = 'America/New_York';
const etDay = d => new Date(d).toLocaleDateString('en-CA',{timeZone:ET});
const etTime = (d,sec) => new Date(d).toLocaleTimeString('en-US',{timeZone:ET,hour:'numeric',minute:'2-digit',...(sec?{second:'2-digit'}:{})});
const when = d => (etDay(d)===etDay(Date.now())?'':new Date(d).toLocaleDateString('en-US',{timeZone:ET,month:'short',day:'numeric'})+' ')+etTime(d);
const right = cp => /^p/i.test(cp)?'Put':'Call';
const row = (k,v,cls) => '<div class="row"><span class="mute">'+k+'</span><span class="num '+(cls||'')+'">'+v+'</span></div>';
const readable = t => esc(String(t)
  .replace(/\b([A-Z]{1,6})\s*\d{6}([CP])(\d{8})\b/g,(_,s,cp,k)=>s+' '+Number(k)/1000+' '+right(cp))
  .replace(/ peak \$(null|undefined)/g,'')
  .replace(/\$(-?)(\d+(?:\.\d+)?)/g,(_,m,n)=>(m?'−':'')+'$'+Number(n).toFixed(2)));

// Why the price-based exits can't fire on this position right now, or null.
function blind(p,s,now){
 if(p.mode!=='live'||s.entryOnly||!p.entryConfirmed||p.exitInFlight) return null;
 if(!s.ib.ibConnected) return 'IB Gateway is disconnected';
 if(p.dataType!=null&&p.dataType!==1) return 'IB is sending delayed or frozen prices';
 const since = p.lastBidAt || new Date(p.fillConfirmedAt||p.entryTime).getTime();
 if(now-since>60000) return p.lastBidAt ? 'the last price was '+age(now-p.lastBidAt) : 'no price has arrived';
 return p.dataType==null ? 'live prices are not confirmed yet' : null;
}
const label = p => esc(p.ticker)+' '+esc(p.strike)+' '+right(p.cp);
const basis = p => p.fillPrice!=null ? p.fillPrice : p.entry;

function problems(s,now){
 const out=[], add=(crit,t,d)=>out.push('<div class="note'+(crit?' crit':'')+'"><b>'+(crit?'Problem: ':'Note: ')+t+'</b>'+d+'</div>');
 const real = s.open.filter(p=>p.mode==='live');
 if(s.killSwitch) add(true,'kill switch is on','No new real trades.'+(real.length?(s.entryOnly?' Real positions are still open.':' Real positions stay open and their exits still run.'):''));
 if(s.authorAllowlistMissing) add(true,'live entries are blocked','SIGNAL_AUTHOR_ALLOWLIST is empty, so no alert can place a real order.');
 const b = real.map(p=>[p,blind(p,s,now)]).filter(x=>x[1]);
 if(b.length) add(true,'stop and trail can’t trigger',b.map(([p,why])=>label(p)+': '+why+'.').join(' ')+' The timed sale at '+esc(s.rules.forceExitEt)+' ET is still on.');
 else if(!s.ib.ibConnected&&!s.ib.note) add(false,'IB Gateway is disconnected','No live prices until it reconnects.');
 if(s.today.losses>=2) add(false,'two losing trades today','No more entries until the next trading day.');
 if(!s.alertsEnabled) add(false,'Discord alerts are off','Problems will only show on this page.');
 return out.join('');
}
function entries(s){
 const r=s.rules;
 if(s.killSwitch||s.authorAllowlistMissing) return 'New real entries: <span class="bad">blocked</span>';
 if(s.today.losses>=2) return 'New entries: <span class="warn">done for today</span>';
 if(!r.inWindow) return 'New entries: closed. Window is '+esc(r.tradingWindow);
 if(s.open.length>=r.maxOpen) return 'New entries: <span class="warn">paused</span>, all '+r.maxOpen+' slots are in use';
 return 'New entries: <span class="ok">open</span>, '+esc(r.tradingWindow);
}
function mode(s){
 const real = s.open.some(p=>p.mode==='live');
 if(s.killSwitch) return '<span class="pill bad">HALTED'+(real?' · real positions open':'')+'</span>';
 if(s.mode==='live') return '<span class="pill warn">LIVE · real money'+(s.entryOnly?' · you exit manually':'')+'</span>';
 return '<span class="pill '+(real?'warn':'mute')+'">SHADOW · '+(real?'real positions open':'no real orders')+'</span>';
}
function stats(s){
 const card=(k,v,cls,sub)=>'<div class="card"><div class="k">'+k+'</div><div class="v num '+(cls||'')+'">'+v+'</div><div class="k num">'+sub+'</div></div>';
 const real = s.open.filter(p=>p.mode==='live'&&p.entryConfirmed);
 const priced = real.filter(p=>p.lastBid!=null&&basis(p));
 const open = priced.reduce((t,p)=>t+(p.lastBid-basis(p))*100*(p.qty||1),0);
 return card('Realized today',gain(s.today.pnl),tone(s.today.pnl),s.today.wins+' won, '+s.today.losses+' lost')
  +card('Open, at last bid',priced.length?gain(open):'—',priced.length?tone(open):'',priced.length<real.length?(real.length-priced.length)+' without a price':'real positions only')
  +card('Positions',s.open.length+' of '+s.rules.maxOpen,'','slots in use')
  +card('Alerts today',s.today.taken+' taken','',s.today.skipped+' skipped');
}
function position(p,s,now){
 const b=basis(p), live=p.mode==='live', auto=live&&!s.entryOnly, filled=live&&p.entryConfirmed;
 const why=blind(p,s,now);
 let h='<div class="card"><div class="row"><span class="name">'+label(p)+'</span>'
  +(live?'<span class="gain num '+tone(p.pctVsFill)+'">'+(filled?pct(p.pctVsFill):'—')+'</span>':'<span class="mute">simulated</span>')+'</div>';
 h+='<div class="row num mute"><span>'+(filled?'Bought ':live?'Ordered near ':'Alert price ')+usd(b)+', '+when(filled&&p.fillConfirmedAt||p.entryTime)+' ET</span>'
  +(filled?'<span>Bid '+usd(p.lastBid)+(p.lastBidAt?', '+age(now-p.lastBidAt):'')+'</span>':'')+'</div>';
 if(auto&&filled&&!p.exitInFlight){
  const trail=p.trailArmed&&p.trailExitLevel!=null;
  const lo=trail?Math.max(p.trailExitLevel,p.stopLevel):p.stopLevel, hi=trail?p.peakBid:b*(1+s.rules.trailArmPct);
  if(p.lastBid!=null&&hi>lo) h+='<div class="track"><i style="left:'+(Math.max(0,Math.min(1,(p.lastBid-lo)/(hi-lo)))*100).toFixed(1)+'%"></i></div>';
  h+='<div class="row num"><span>Sells at '+usd(lo)+(trail?'':' (stop)')+'</span><span>'+(trail?'Peak ':'Trail starts ')+usd(hi)+'</span></div>';
 }
 const st = !live ? 'No real order was placed.'
  : p.exitInFlight ? '<span class="warn">Selling now'+(p.exitReason?' ('+esc(p.exitReason)+')':'')+', waiting for the fill</span>'
  : !p.entryConfirmed ? '<span class="warn">Waiting for the buy order to fill</span>'
  : s.entryOnly ? 'You exit this one manually.'
  : why ? '<span class="bad">Stop and trail can’t trigger: '+why+'</span>'
  : p.trailArmed ? '<span class="ok">Trail is on, locking in gains</span>'
  : 'Stop is active';
 return h+'<div class="state">'+st+'</div></div>';
}
function exits(s){
 const r=s.rules;
 if(s.entryOnly) return '<div>Manual. The executor buys, and you sell.</div>';
 return row('Stop loss','−'+p100(r.stopPct)+'% from fill')
  +row('Trail starts','+'+p100(r.trailArmPct)+'%')
  +row('Trail sells after a drop of',p100(r.trailGivebackPct)+'% of fill price'+(r.trailGivebackGainPct>0?', or '+p100(r.trailGivebackGainPct)+'% of the peak gain if larger':''))
  +(r.extraExits?row('Also sells if',esc(r.extraExits)):'')
  +row('Sells everything at',esc(r.forceExitEt)+' ET');
}
function rules(s){
 const r=s.rules;
 return row('Tickers',esc(r.tickers.join(', ')))+row('Window',esc(r.tradingWindow))
  +row('Size','1 contract, up to '+r.maxOpen+' open')
  +row('Most per contract',r.maxPremiumUsd>0?usd(r.maxPremiumUsd):'no cap')
  +row('Stops for the day','after 2 losses')+row('Stops one direction','after it loses twice');
}
function days(s){
 const today=etDay(Date.now());
 const d=Object.entries(s.days||{}).filter(([k,v])=>k<today&&(v.taken||v.pnl)).sort((a,b)=>a[0]<b[0]?1:-1).slice(0,5);
 return d.length ? d.map(([k,v])=>row(new Date(k+'T12:00:00Z').toLocaleDateString('en-US',{timeZone:'UTC',weekday:'short',month:'short',day:'numeric'})+' · '+(v.wins||0)+' won, '+(v.losses||0)+' lost',gain(v.pnl||0),tone(v.pnl))).join('') : '<div class="mute">No earlier trades</div>';
}
function system(s,now){
 const subs=s.ib.subscriptions||[], off=subs.filter(x=>x.dataType!=null&&x.dataType!==1).length, wait=subs.filter(x=>x.dataType==null).length;
 const feed = !subs.length ? 'none needed now' : !s.ib.ibConnected ? 'no live prices' : off ? off+' of '+subs.length+' not live' : wait ? wait+' of '+subs.length+' starting' : subs.length+' live';
 return row('IB Gateway',s.ib.ibConnected?'connected':s.ib.note?'not started':'disconnected',s.ib.ibConnected?'ok':s.ib.note?'':'bad')
  +row('Option price feeds',feed,off||(subs.length&&!s.ib.ibConnected)?'bad':wait?'warn':subs.length?'ok':'')
  +row('Last price',age(s.ibLastTickAgeMs))
  +row('Last alert',s.lastSignalAt?age(now-new Date(s.lastSignalAt)):'none yet')
  +row('Discord alerts',s.alertsEnabled?'on':'off',s.alertsEnabled?'ok':'warn')
  +row('Price recorder',s.recorder?s.recorder.activeContracts+' contracts, '+Number(s.recorder.ticksToday).toLocaleString('en-US')+' prices today':'off')
  +row('Running for',Math.floor(s.uptimeSec/3600)+'h '+Math.floor(s.uptimeSec%3600/60)+'m');
}
const evTone = e => /P&L \$-/.test(e.summary)||/fail|unhealthy|error|dead|blocked|kill|blind|unknown|resting/.test(e.event)?'bad':/P&L \$0*[1-9.]/.test(e.summary)?'ok':e.event==='skip'?'mute':'';

// Unchanged HTML is left alone, so text stays selectable and screen
// readers only announce a problem when it changes.
const shown={};
const put=(id,html)=>{ if(shown[id]!==html){ shown[id]=html; $(id).innerHTML=html; } };
function render(s,now){
 put('mode',mode(s)); put('entries',entries(s)); put('problems',problems(s,now)); put('stats',stats(s));
 put('positions',s.open.length?s.open.map(p=>position(p,s,now)).join(''):'<div class="card mute">No open positions</div>');
 put('exits',exits(s)); put('rules',rules(s)); put('days',days(s)); put('system',system(s,now));
 put('events',s.recentEvents.length?s.recentEvents.map(e=>'<div class="ev"><time class="num">'+when(e.at)+'</time><span class="'+evTone(e)+'">'+readable(e.summary)+'</span></div>').join(''):'<div class="mute">Nothing yet</div>');
}
let lastOk=null;
async function refresh(){
 try{
  const r = await fetch('/api/status',{signal:AbortSignal.timeout(8000)});
  if(!r.ok) throw new Error('HTTP '+r.status);
  const s = await r.json();
  render(s,Date.now()); lastOk=Date.now();
  $('updated').textContent='Updated '+etTime(lastOk,true)+' ET';
  put('conn',''); document.body.className='';
 }catch(e){
  put('conn','<div class="note crit"><b>Problem: can’t load the executor’s status</b>'+(lastOk?'Everything below is from '+etTime(lastOk,true)+' ET and may be out of date.':'Nothing has loaded yet.')+' Check that the executor is running, or reload to sign in again.</div>');
  document.body.className='stale';
 }
 setTimeout(refresh,2000);
}
refresh();
</script></body></html>`;
module.exports = { HTML };
