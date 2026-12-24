'use strict';
/* Self-contained read-only dashboard HTML (no external assets). */
const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SAM Signal Executor</title>
<style>
 body{font-family:system-ui,-apple-system,sans-serif;background:#0f1115;color:#e6e8ec;margin:0;padding:16px}
 h1{font-size:20px;margin:0 0 4px} h2{font-size:14px;text-transform:uppercase;letter-spacing:.06em;color:#9aa3b2;margin:22px 0 8px}
 .sub{color:#9aa3b2;font-size:13px}
 .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-top:14px}
 .card{background:#171b22;border:1px solid #262c38;border-radius:10px;padding:12px}
 .card .k{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:#9aa3b2}
 .card .v{font-size:18px;margin-top:4px;font-weight:600}
 .ok{color:#4ade80}.bad{color:#f87171}.warn{color:#fbbf24}
 table{width:100%;border-collapse:collapse;background:#171b22;border:1px solid #262c38;border-radius:10px;overflow:hidden;font-size:13px}
 th,td{padding:8px 10px;text-align:left;border-bottom:1px solid #222834;white-space:nowrap}
 th{color:#9aa3b2;font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.05em}
 .wrap{overflow-x:auto}
 #events{font-size:13px;background:#171b22;border:1px solid #262c38;border-radius:10px;padding:10px 14px}
 #events div{padding:4px 0;border-bottom:1px solid #1e242f}
 #events div:last-child{border-bottom:0}
 .t{color:#9aa3b2;font-variant-numeric:tabular-nums;margin-right:8px}
 .rules{font-size:13px;color:#c6ccd6;line-height:1.7}
</style></head><body>
<h1>SAM Signal Executor</h1>
<div class="sub" id="updated">loading…</div>
<div class="grid" id="cards"></div>
<h2>Open positions</h2>
<div class="wrap"><table id="positions"><thead><tr>
<th>Contract</th><th>Mode</th><th>Fill</th><th>Last bid</th><th>vs fill</th>
<th>Peak bid</th><th>Trail</th><th>Stop level</th><th>Trail exit level</th><th>Entry time</th>
</tr></thead><tbody></tbody></table></div>
<h2>Active rules</h2>
<div class="rules" id="rules"></div>
<h2>Recent events</h2>
<div id="events"></div>
<script>
const fmt$ = v => v==null ? '—' : '$'+Number(v).toFixed(2);
const fmtPct = v => v==null ? '—' : (v>=0?'+':'')+(v*100).toFixed(1)+'%';
const age = ms => ms==null ? '—' : ms<1000 ? 'now' : ms<60000 ? Math.round(ms/1000)+'s ago' : Math.round(ms/60000)+'m ago';
const esc = s => String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
function card(k,v,cls){return '<div class="card"><div class="k">'+k+'</div><div class="v '+(cls||'')+'">'+v+'</div></div>';}
async function refresh(){
 try{
  const r = await fetch('/api/status'); const s = await r.json();
  document.getElementById('updated').textContent = 'Updated '+new Date().toLocaleTimeString()+' · read-only monitor';
  const ibOk = s.ib && s.ib.ibConnected;
  const dt = s.ib && s.ib.subscriptions && s.ib.subscriptions.length ? s.ib.subscriptions.map(x=>x.dataType).join(',') : '—';
  document.getElementById('cards').innerHTML =
    card('Mode', esc(s.mode.toUpperCase())+(s.killSwitch?' (kill switch on)':'')+(s.entryOnly?' · entry-only':' · live exits'), s.mode==='live'?'warn':'ok') +
    card('Kill switch', s.killSwitch?'ON — trading halted':'off', s.killSwitch?'bad':'ok') +
    (s.authorAllowlistMissing ? card('Live entries', 'BLOCKED — no approved authors', 'bad') : '') +
    card('Uptime', Math.floor(s.uptimeSec/3600)+'h '+Math.floor(s.uptimeSec%3600/60)+'m') +
    card('IB Gateway', ibOk?'connected':'DISCONNECTED', ibOk?'ok':'bad') +
    card('Market data type', esc(dt)+(dt==='1'?' (live)':''), dt==='1'?'ok':(dt==='—'?'':'bad')) +
    card('Last IB tick', age(s.ibLastTickAgeMs), s.ibLastTickAgeMs!=null&&s.ibLastTickAgeMs>30000?'warn':'') +
    card('Last signal', s.lastSignalAt?age(Date.now()-new Date(s.lastSignalAt)):'none yet') +
    card('Open positions', s.open.length+' / '+s.rules.maxOpen) +
    card('Today taken / skipped', s.today.taken+' / '+s.today.skipped) +
    card('Today W / L', s.today.wins+' / '+s.today.losses) +
    card('Realized P&L today', fmt$(s.today.pnl), s.today.pnl>0?'ok':s.today.pnl<0?'bad':'') +
    card('Discord alerts', s.alertsEnabled?'on':'off', s.alertsEnabled?'ok':'warn') +
    card('Bid-path recorder', s.recorder ? s.recorder.activeContracts+' contracts · '+s.recorder.ticksToday+' ticks today' : 'off', s.recorder?'ok':'warn');
  const tb = document.querySelector('#positions tbody');
  tb.innerHTML = s.open.length ? s.open.map(p=>'<tr>'+
    '<td>'+esc(p.ticker)+' '+esc(p.strike)+' '+esc(p.cp)+'</td><td>'+esc(p.mode)+'</td>'+
    '<td>'+fmt$(p.fillPrice!=null?p.fillPrice:p.entry)+'</td><td>'+fmt$(p.lastBid)+'</td>'+
    '<td class="'+(p.pctVsFill>0?'ok':p.pctVsFill<0?'bad':'')+'">'+fmtPct(p.pctVsFill)+'</td>'+
    '<td>'+fmt$(p.peakBid)+'</td><td>'+(p.trailArmed?'<span class="ok">ARMED</span>':'not armed')+'</td>'+
    '<td>'+fmt$(p.stopLevel)+'</td><td>'+fmt$(p.trailExitLevel)+'</td>'+
    '<td>'+esc(new Date(p.entryTime).toLocaleTimeString())+'</td></tr>').join('')
    : '<tr><td colspan="10" style="color:#9aa3b2">No open positions</td></tr>';
  const ru = s.rules;
  document.getElementById('rules').innerHTML =
    'Tickers '+esc(ru.tickers.join(', '))+' · max '+ru.maxOpen+' open · 1 contract, no adds · '+(ru.maxPremiumUsd>0?'premium cap '+fmt$(ru.maxPremiumUsd):'no premium cap')+'<br>'+
    'Stop −'+(ru.stopPct*100)+'% of fill · trailing TP arms +'+(ru.trailArmPct*100)+'%, exits on '+(ru.trailGivebackPct*100)+'pp-of-fill giveback from peak bid'+(ru.trailGivebackGainPct>0?' (or '+(ru.trailGivebackGainPct*100)+'% of peak gain if larger)':'')+(ru.extraExits?' · or '+esc(ru.extraExits):'')+' · no hard TP · exits are MARKET sells<br>'+
    'Entries '+esc(ru.tradingWindow||'')+(ru.inWindow?' (in window now)':' (outside window now)')+' · Force-exit '+esc(ru.forceExitEt)+' ET · two losses ends the day · same direction failing twice closes it';
  document.getElementById('events').innerHTML = s.recentEvents.length
    ? s.recentEvents.map(e=>'<div><span class="t">'+esc(new Date(e.at).toLocaleTimeString())+'</span>'+esc(e.summary)+'</div>').join('')
    : '<div style="color:#9aa3b2">No events yet</div>';
 }catch(e){
  document.getElementById('updated').textContent = 'Status fetch failed: '+e.message;
 }
}
refresh(); setInterval(refresh, 2000);
</script></body></html>`;
module.exports = { HTML };
