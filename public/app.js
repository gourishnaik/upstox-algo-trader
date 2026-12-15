const $=id=>document.getElementById(id);
const money=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:2});
const money0=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:0});
const number=new Intl.NumberFormat('en-IN',{maximumFractionDigits:2});
const state={portfolio:{holdings:[],mutualFunds:[],errors:[]},search:'',lastErrors:{},status:null,logFilter:''};
let toastTimer;

function reportError(key,message){if(state.lastErrors[key]!==message)showToast(message,true);state.lastErrors[key]=message}
function clearError(key){delete state.lastErrors[key]}
const escapeHtml=value=>String(value??'').replace(/[&<>'"]/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[char]));
const fm=value=>Number.isFinite(Number(value))&&value!==null&&value!==undefined?money.format(Number(value)):'–';
const fm0=value=>money0.format(Number(value)||0);
const fn=value=>number.format(Number(value)||0);
const pct=(value,digits=2)=>Number.isFinite(Number(value))?`${Number(value).toFixed(digits)}%`:'–';
const tone=value=>Number(value)>0?'positive':Number(value)<0?'negative':'neutral';
const empty=message=>`<div class="empty-state">${escapeHtml(message)}</div>`;
const kv=items=>`<div class="kv">${items.map(([label,value,note,cls])=>`<div><span>${escapeHtml(label)}</span><strong class="${cls||''}">${value}</strong>${note?`<small>${escapeHtml(note)}</small>`:''}</div>`).join('')}</div>`;
const clock=()=>new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'});

function renderTable(rows,columns,emptyMessage='Nothing here yet.'){
  if(!rows.length)return empty(emptyMessage);
  return `<table><thead><tr>${columns.map(c=>`<th class="${c.numeric?'numeric':''}">${escapeHtml(c.label)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${columns.map(c=>`<td class="${c.numeric?'numeric':''}">${c.render?c.render(row):escapeHtml(c.value(row))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}
function showToast(message,isError=false){const t=$('toast');t.textContent=message;t.className=`toast show${isError?' error':''}`;clearTimeout(toastTimer);toastTimer=setTimeout(()=>t.className='toast',3600)}
function metric(label,value,context,color='var(--mint)'){return `<article class="metric" style="--metric-color:${color}"><div class="metric-label"><span>${escapeHtml(label)}</span></div><strong class="metric-value">${value}</strong><p class="metric-context">${escapeHtml(context)}</p></article>`}
async function request(url,options){const r=await fetch(url,options);const body=await r.json();if(!r.ok)throw new Error(Array.isArray(body.message)?body.message.join(', '):body.message||'Request failed');return body}

/** Horizontal scale from stop to target with price and high markers. */
function levelBar(p,price){
  const lo=Math.min(p.initialStop,p.effectiveStop,price)*0.998,hi=Math.max(p.target??p.highestPrice,p.highestPrice,price)*1.002,at=x=>`${((x-lo)/(hi-lo)*100).toFixed(2)}%`;
  const marks=[['stop',p.effectiveStop,`Stop ${fn(p.effectiveStop)}`],...(p.target!=null?[['target',p.target,`Target ${fn(p.target)}`]]:[]),['',p.entryPrice,`Entry ${fn(p.entryPrice)}`],['high',p.highestPrice,`High ${fn(p.highestPrice)}`],['price',price,`Now ${fn(price)}`]];
  if(p.effectiveStop>p.initialStop)marks.push(['',p.initialStop,`Initial ${fn(p.initialStop)}`]);
  return `<div class="level-bar">${marks.map(([cls,x,label])=>`<i class="${cls}" style="left:${at(x)}"><b>${escapeHtml(label)}</b></i>`).join('')}</div>`;
}

/** Live mode: the GTT stop resting at Upstox as a backstop for outages. */
function brokerStopRow(p,d){
  const b=p.brokerStop,c=d.config;
  if(d.mode!=='LIVE')return['Broker stop','Paper mode','engine stop only'];
  if(!c.brokerStopEnabled)return['Broker stop','Off','BROKER_STOP_ENABLED=false','negative'];
  if(!b)return['Broker stop','Pending','placed after the fill','negative'];
  if(b.status==='ACTIVE')return['Broker stop',fm(b.triggerPrice),`GTT ${b.gttId} · ${fn(c.brokerStopBufferPct)}% below the engine stop${b.lastError?` · last error: ${b.lastError}`:''}`];
  return['Broker stop',b.status,b.lastError||'',b.status==='FAILED'?'negative':''];
}

function renderStatus(d){
  state.status=d;
  const c=d.config,connected=d.authenticated,p=d.position,stopped=d.portfolio.emergencyStop||!d.gate.allowed&&d.gate.reasons.some(r=>r.startsWith('Emergency'));
  $('mode').textContent=d.mode==='LIVE'?(d.liveConfirmed?'LIVE · real orders':'LIVE · locked'):'PAPER mode';
  $('mode').style.color=d.mode==='LIVE'&&d.liveConfirmed?'var(--red)':'';
  $('connectionBadge').classList.toggle('connected',connected);
  $('connectionBadge').innerHTML=`<i></i>${connected?'Upstox connected':'Broker disconnected'}`;
  const price=d.market.etf?.price;
  $('gate').textContent=p?`Holding ${fn(p.quantity)} ${p.symbol}`:stopped?'Emergency stop: entries blocked':!d.gate.allowed?'Entries blocked by risk limits':`Watching ${c.symbol} for a buy signal`;
  $('auth').textContent=!connected?'Connect Upstox: market data, monitoring and orders need a live session.':!d.autoStart?'AUTO_START is off: nothing is monitored or traded.':p?`Stop ${fn(p.effectiveStop)}${p.trailingActive?' (trailing)':''}${p.target!=null?` · target ${fn(p.target)}`:''} · monitored every few seconds during market hours`:d.entryBlockers.length?d.entryBlockers[0]:`A buy is allowed in the ${c.buyWindow} window.`;
  $('connect').hidden=connected;
  $('stopButton').hidden=d.portfolio.emergencyStop;
  $('resumeButton').hidden=!d.portfolio.emergencyStop;
  $('exitButton').hidden=!p||!connected;
  $('lastUpdated').textContent=`Live · engine updated ${clock()}${d.market.etf?` · ${c.symbol} ${fn(price)} · Nifty ${fn(d.market.index?.price)}`:''}`;
  const m=d.monitoring||{},blind=p&&m.alert;
  $('outage').hidden=!blind;
  if(blind)$('outage').innerHTML=`<strong>No usable price for ${fn(Math.round(m.blindSeconds))} s.</strong> The engine cannot check its stop at ${fn(p.effectiveStop)}. ${escapeHtml(m.protection||'')}`;

  const unreal=p?((p.lastPrice||p.entryPrice)-p.entryPrice)*p.quantity:0;
  $('metrics').innerHTML=[
    metric('Strategy equity',fm0(d.equity),`Capital ${fm0(d.portfolio.configuredCapital)} · peak ${fm0(d.portfolio.peakEquity)}`),
    metric('Cash',fm0(d.portfolio.cash),p?`Unrealised ${fm(unreal)}`:'Fully in cash','var(--blue)'),
    metric('Realised P&L',`<span class="${tone(d.portfolio.realizedPnl)}">${fm(d.portfolio.realizedPnl)}</span>`,`Net of ${fm(d.portfolio.totalCharges)} charges · ${d.portfolio.consecutiveLosses} losses in a row`,'var(--mint-strong)'),
    metric('Day loss / month DD',`${pct(d.gate.dailyLossPct*100)} / ${pct(d.gate.monthlyDrawdownPct*100)}`,`Limits ${pct(c.maxDailyLossPct)} / ${pct(c.maxMonthlyDrawdownPct)}`,d.gate.allowed?'var(--amber)':'var(--red)')
  ].join('');

  // Position
  $('positionTitle').textContent=p?`${p.symbol} × ${fn(p.quantity)}`:'No open position';
  $('trailingPill').className=`pill ${p?.trailingActive?'on':''}`;
  $('trailingPill').textContent=p?.trailingActive?'TRAILING ACTIVE':c.trailingEnabled?`TRAILS AT +${fn(c.trailingActivationPct)}%`:'TRAILING OFF';
  if(p){
    const last=p.lastPrice||price||p.entryPrice;
    $('position').innerHTML=levelBar(p,last)+kv([
      ['Entry (avg fill)',fm(p.entryPrice),`${p.entryDate} · signal ${p.signalDate}`],
      ['Last price',fm(last),p.lastPriceAt?new Date(p.lastPriceAt).toLocaleTimeString():''],
      ['Effective stop',fm(p.effectiveStop),p.trailingActive?`${fn(c.trailingDistancePct)}% below high`:`initial −${fn(c.stopLossPct)}%`,'negative'],
      ['Profit target',p.target!=null?fm(p.target):'None',p.target!=null?`+${fn(c.profitTargetPct)}%`:'exit on trend end or stop','positive'],
      ['Highest since entry',fm(p.highestPrice),pct((p.highestPrice/p.entryPrice-1)*100)],
      ['Unrealised P&L',`<span class="${tone(unreal)}">${fm(unreal)}</span>`,pct((last/p.entryPrice-1)*100)],
      ['Planned risk',fm(p.plannedRisk),`entry charges ${fm(p.entryCharges)}`],
      brokerStopRow(p,d),
    ]);
  }else $('position').innerHTML=empty(d.portfolio.lastExitDate?`Flat since ${d.portfolio.lastExitDate}.`:'No position yet.');

  // Entry check
  $('entryTitle').textContent=p?'One position at a time':d.entryBlockers.length?'Not buying':'Ready to buy in the window';
  $('entry').innerHTML=d.entryBlockers.length?`<ul class="blockers">${d.entryBlockers.map(r=>`<li>${escapeHtml(r)}</li>`).join('')}</ul>`:`<p class="supporting">All entry conditions hold. The engine buys during ${escapeHtml(c.buyWindow)}.</p>`;

  // Signal
  const s=d.signal;
  $('signalTitle').textContent=s?`Signal · ${s.date}`:'Signal';
  $('signalPill').className=`pill ${s?.entrySignal?'on':s?.crossDown?'bad':s?.trendValid?'':'warn'}`;
  $('signalPill').textContent=!s?'–':s.entrySignal?'BUY SIGNAL':s.crossDown?'CROSS DOWN':s.trendValid?'UPTREND':'NO TREND';
  $('signal').innerHTML=s?kv([
    [`EMA ${c.emaFast}`,fn(s.emaFast),s.emaFast>s.emaSlow?`above EMA ${c.emaSlow}`:`below EMA ${c.emaSlow}`,s.emaFast>s.emaSlow?'positive':'negative'],
    [`EMA ${c.emaSlow}`,fn(s.emaSlow),''],
    [`${c.symbol} close`,fn(s.close),`EMA ${c.emaTrend} ${fn(s.emaTrend)}`,s.close>s.emaTrend?'positive':'negative'],
    ['Nifty 50 close',fn(s.indexClose),`EMA ${c.emaTrend} ${fn(s.indexEmaTrend)}`,s.indexClose>s.indexEmaTrend?'positive':'negative'],
    ['Data',d.market.signalFresh?'Fresh':'Stale',d.signalUpdatedAt?`updated ${new Date(d.signalUpdatedAt).toLocaleString()}`:'',d.market.signalFresh?'positive':'negative'],
  ]):empty('No signal yet: it is computed from completed daily candles once Upstox is connected.');

  $('rules').innerHTML=`
    <p><b>Buy</b> the session after ${c.entryMode==='TREND'?`a day with EMA ${c.emaFast} above EMA ${c.emaSlow}`:`EMA ${c.emaFast} crosses above EMA ${c.emaSlow}`}, with ${escapeHtml(c.symbol)} and Nifty 50 above their EMA ${c.emaTrend}, inside ${escapeHtml(c.buyWindow)}, if the trend still holds.</p>
    <p><b>Size</b> ≤ ${fn(c.maxAllocationPct)}% of equity and ≤ ${fn(c.maxRiskPerTradePct)}% of equity at risk; cash only, no leverage; one position at a time.</p>
    <p><b>Protect</b> stop ${fn(c.stopLossPct)}% below the fill, ${c.profitTargetEnabled?`target ${fn(c.profitTargetPct)}% above`:'no fixed target'}; ${c.trailingEnabled?`trailing from +${fn(c.trailingActivationPct)}%, ${fn(c.trailingDistancePct)}% below the high, only ever moving up`:'trailing off'}.</p>
    <p><b>Exit</b> on stop, trailing stop, target, EMA ${c.emaFast}/${c.emaSlow} cross down (checked from ${escapeHtml(c.indicatorExitTime)}), or after ${c.maxHoldingDays} sessions.</p>
    <p><b>Re-enter</b> only on a fresh signal after ${c.reentryCooldownDays} trading days. <b>Halt</b> new buys at ${fn(c.maxDailyLossPct)}% daily loss${c.exitOnDailyLossLimit?' (and sell)':''} or ${fn(c.maxMonthlyDrawdownPct)}% monthly drawdown${c.exitOnMonthlyDrawdownLimit?' (and sell)':''}.</p>
    <p><b>Backstop</b> ${d.mode==='LIVE'?(c.brokerStopEnabled?`a GTT stop at Upstox ${fn(c.brokerStopBufferPct)}% below the engine stop, raised as the stop trails`:'broker-side stop OFF'):'paper mode: engine stop only'}.</p>`;

  $('trades').innerHTML=renderTable(d.closedPositions,[
    {label:'Trade',render:x=>`<div class="instrument"><b>${escapeHtml(x.symbol)} × ${fn(x.entryQuantity)}</b><small>${escapeHtml(x.entryDate)} → ${escapeHtml(x.exitDate)}</small></div>`},
    {label:'Entry',numeric:true,render:x=>fm(x.entryPrice)},
    {label:'Exit',numeric:true,render:x=>fm(x.exitPrice)},
    {label:'High',numeric:true,render:x=>fm(x.highestPrice)},
    {label:'Reason',render:x=>`<span class="pill ${x.realizedPnl>0?'on':'bad'}">${escapeHtml(x.exitReason)}</span>`},
    {label:'Charges',numeric:true,render:x=>fm((x.entryCharges||0)+(x.exitCharges||0))},
    {label:'Net P&L',numeric:true,render:x=>`<span class="${tone(x.realizedPnl)}">${fm(x.realizedPnl)}</span>`},
  ],'No closed trades yet.');
  $('orders').innerHTML=renderTable(d.orders.slice(0,40),[
    {label:'Order',render:x=>`<div class="instrument"><b>${escapeHtml(x.side)} ${escapeHtml(x.symbol)}</b><small>${escapeHtml(x.reason)} · ${escapeHtml(x.tag)}</small></div>`},
    {label:'Qty',numeric:true,render:x=>`${fn(x.filledQuantity??0)}/${fn(x.quantity)}`},
    {label:'Price',numeric:true,render:x=>fm(x.executedPrice||x.price)},
    {label:'Charges',numeric:true,render:x=>fm(x.charges)},
    {label:'Status',render:x=>`<span class="pill ${x.status==='COMPLETE'?'on':['REJECTED','FAILED'].includes(x.status)?'bad':'warn'}" title="${escapeHtml(x.statusMessage||'')}">${escapeHtml(x.status)}</span>`},
    {label:'Time',render:x=>new Date(x.createdAt).toLocaleString()},
  ],'No strategy orders have been recorded.');
  renderLogs();
}

function renderLogs(){
  const logs=(state.status?.logs||[]).filter(l=>!state.logFilter||l.level===state.logFilter);
  $('logs').innerHTML=logs.length?logs.slice(0,120).map(l=>`<div class="log"><span class="log-level ${escapeHtml(l.level.toLowerCase())}">${escapeHtml(l.level)}</span><p><small class="cat">${escapeHtml(l.category||'')}</small>${escapeHtml(l.message)}<time>${new Date(l.time).toLocaleString()}</time></p></div>`).join(''):empty('No engine events for this filter.');
}

async function loadBacktest(){
  try{
    const r=await request('/api/backtest/latest');
    if(!r.available){
      $('backtest').innerHTML=empty(r.running||!r.error?`Backtesting the current ${escapeHtml(r.symbol||'')} strategy… this takes a few seconds.`:`Backtest of the current strategy failed: ${escapeHtml(r.error)}`);
      if(r.running||!r.error)setTimeout(()=>{if(!$('backtestView').hidden)loadBacktest()},4000);
      return}
    const m=r.metrics,f=x=>Number.isFinite(x)?x.toFixed(2):'∞';
    $('backtest').innerHTML=`<p class="supporting" style="margin-bottom:14px">Current strategy: ${escapeHtml(r.summary)}<br><small>Data: ${escapeHtml(r.source)} · capital ${fm0(r.capital)}${r.lotSize>1?` · lot ${r.lotSize} units`:''} · run ${escapeHtml(new Date(r.generatedAt).toLocaleString('en-IN'))}</small></p>`
      +(r.compareAvailable?`<p class="supporting" style="margin-bottom:14px"><a class="button" href="/report.html" target="_blank" rel="noopener">Open the full comparison report</a></p>`:'')+kv([
      ['Period',`${m.startDate} → ${m.endDate}`,`${m.years.toFixed(1)} years`],
      ['Net profit',`<span class="${tone(m.netProfit)}">${fm0(m.netProfit)}</span>`,`${f(m.netProfitPct)}% on ${fm0(m.initialCapital)}`],
      ['CAGR',`${f(m.cagrPct)}%`,`buy & hold ${f(m.benchmark.buyAndHoldCagrPct)}%`],
      ['Max drawdown',`${f(m.maxDrawdownPct)}%`,`buy & hold ${f(m.benchmark.buyAndHoldMaxDrawdownPct)}%`],
      ['Sharpe',f(m.sharpe),`risk-free ${m.riskFreeRatePct}%`],
      ['Win rate',`${f(m.winRatePct)}%`,`${m.wins}W / ${m.losses}L of ${m.trades}`],
      ['Profit factor',f(m.profitFactor),`expectancy ${fm(m.expectancy)}`],
      ['Max consecutive losses',String(m.maxConsecutiveLosses),`wins ${m.maxConsecutiveWins}`],
      ['Time in market',`${f(m.exposurePct)}%`,`avg hold ${f(m.averageSessionsHeld)} sessions`],
      ['Charges',fm0(m.totalCharges),r.rolls?`incl. ${r.rolls} contract rolls (${fm0(r.rollCosts)})`:r.indexSelf?'':`${r.adjustedBars} bad bars cleaned`],
    ])+`<div class="table-wrap" style="margin-top:16px">${renderTable(r.trades.slice().reverse(),[
      {label:'Trade',render:x=>`<div class="instrument"><b>${escapeHtml(x.entryDate)} → ${escapeHtml(x.exitDate)}</b><small>signal ${escapeHtml(x.signalDate)} · ${x.sessionsHeld} sessions</small></div>`},
      {label:'Qty',numeric:true,render:x=>fn(x.quantity)},
      {label:'Entry',numeric:true,render:x=>fm(x.entryPrice)},
      {label:'Exit',numeric:true,render:x=>fm(x.exitPrice)},
      {label:'Reason',render:x=>`<span class="pill ${x.netPnl>0?'on':'bad'}">${escapeHtml(x.exitReason)}${x.gapExit?' · gap':''}</span>`},
      {label:'Net P&L',numeric:true,render:x=>`<span class="${tone(x.netPnl)}">${fm(x.netPnl)}</span>`},
    ])}</div>`;
  }catch(error){$('backtest').innerHTML=empty(error.message)}
}

function portfolioRows(){const q=state.search.toLowerCase();return{holdings:state.portfolio.holdings.filter(i=>`${i.symbol} ${i.company}`.toLowerCase().includes(q)),funds:state.portfolio.mutualFunds.filter(i=>i.fund.toLowerCase().includes(q))}}
function renderPortfolio(){
  const all=state.portfolio.holdings,funds=state.portfolio.mutualFunds;
  const hv=all.reduce((s,i)=>s+i.value,0),fv=funds.reduce((s,i)=>s+i.value,0),pnl=[...all,...funds].reduce((s,i)=>s+i.pnl,0);
  $('portfolioSummary').innerHTML=`<article class="summary-item"><span>Total investment value</span><strong>${fm0(hv+fv)}</strong></article><article class="summary-item"><span>Equity / mutual funds</span><strong>${fm0(hv)} <small class="neutral">/ ${fm0(fv)}</small></strong></article><article class="summary-item"><span>Unrealized P&amp;L</span><strong class="${tone(pnl)}">${fm0(pnl)}</strong></article>`;
  $('holdingCount').textContent=all.length;$('fundCount').textContent=funds.length;
  const r=portfolioRows();
  $('holdingsPanel').innerHTML=renderTable(r.holdings,[
    {label:'Instrument',render:x=>`<div class="instrument"><b>${escapeHtml(x.symbol||x.company)}</b><small>${escapeHtml(x.company||'Equity holding')}</small></div>`},
    {label:'Qty',numeric:true,render:x=>fn(x.quantity)},{label:'Average',numeric:true,render:x=>fm(x.averagePrice)},{label:'Last price',numeric:true,render:x=>fm(x.lastPrice)},
    {label:'Value',numeric:true,render:x=>fm0(x.value)},{label:'P&L',numeric:true,render:x=>`<span class="${tone(x.pnl)}">${fm0(x.pnl)}</span>`},
    {label:'Today',numeric:true,render:x=>`<span class="${tone(x.dayChangePercent)}">${Number(x.dayChangePercent).toFixed(2)}%</span>`}
  ],state.search?'No equity holdings match your search.':'No equity holdings found.');
  $('fundsPanel').innerHTML=renderTable(r.funds,[
    {label:'Fund',render:x=>`<div class="instrument"><b>${escapeHtml(x.fund)}</b><small>NAV date ${escapeHtml(x.lastPriceDate||'unavailable')}</small></div>`},
    {label:'Units',numeric:true,render:x=>fn(x.quantity)},{label:'Average',numeric:true,render:x=>fm(x.averagePrice)},{label:'NAV',numeric:true,render:x=>fm(x.lastPrice)},
    {label:'Value',numeric:true,render:x=>fm0(x.value)},{label:'P&L',numeric:true,render:x=>`<span class="${tone(x.pnl)}">${fm0(x.pnl)}</span>`}
  ],state.search?'No mutual funds match your search.':'No mutual-fund holdings found.');
}
function applyPortfolio(p){state.portfolio=p;renderPortfolio();if(p.errors.length)reportError('portfolio',p.errors.join(' · '));else clearError('portfolio')}

async function post(url,body,button,done){
  button.disabled=true;
  try{renderStatus(await request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})}));showToast(done)}
  catch(error){showToast(error.message,true)}finally{button.disabled=false}
}
$('stopButton').addEventListener('click',e=>{
  const reason=prompt('Emergency stop: new purchases will be blocked until you resume. Protective exits keep running.\n\nReason:','Stopped from dashboard');
  if(reason===null)return;
  const p=state.status?.position;
  const flatten=!!p&&confirm(`Also SELL the open position (${p.quantity} ${p.symbol}) at market now?\n\nOK = emergency exit: stop and sell everything\nCancel = only block new purchases`);
  post('/api/controls/emergency-stop',{reason,flatten},e.currentTarget,flatten?'Emergency exit: buys blocked, sell order sent':'Emergency stop active: no new purchases');
});
$('resumeButton').addEventListener('click',e=>post('/api/controls/resume',{},e.currentTarget,'Entries resumed'));
$('exitButton').addEventListener('click',e=>{if(confirm('Sell the whole position at market now?'))post('/api/controls/exit-position',{},e.currentTarget,'Exit order sent')});
$('logFilter').addEventListener('change',e=>{state.logFilter=e.target.value;renderLogs()});

function setLive(live){$('liveBadge').classList.toggle('live',live);$('liveBadge').innerHTML=`<i></i>${live?'Live':'Reconnecting'}`}
function connectLive(){
  const events=new EventSource('/api/events');
  events.addEventListener('open',()=>{setLive(true);clearError('stream')});
  events.addEventListener('status',event=>{setLive(true);clearError('stream');renderStatus(JSON.parse(event.data))});
  events.addEventListener('portfolio',event=>applyPortfolio(JSON.parse(event.data)));
  events.addEventListener('error',()=>{setLive(false);$('lastUpdated').textContent='Connection to the engine lost · reconnecting…';reportError('stream','Live connection lost; reconnecting')});
}
document.querySelectorAll('.view-tab').forEach(button=>button.addEventListener('click',()=>{
  document.querySelectorAll('.view-tab').forEach(tab=>{const a=tab===button;tab.classList.toggle('active',a);tab.setAttribute('aria-selected',String(a))});
  document.querySelectorAll('.view-panel').forEach(panel=>{const a=panel.id===`${button.dataset.view}View`;panel.hidden=!a;panel.classList.toggle('active',a)});
  if(button.dataset.view==='backtest')loadBacktest();
}));
document.querySelectorAll('.subtab').forEach(button=>button.addEventListener('click',()=>{
  document.querySelectorAll('.subtab').forEach(tab=>{const a=tab===button;tab.classList.toggle('active',a);tab.setAttribute('aria-selected',String(a))});
  $('holdingsPanel').hidden=button.dataset.portfolioTab!=='holdings';$('fundsPanel').hidden=button.dataset.portfolioTab!=='mutual-funds';
}));
$('portfolioSearch').addEventListener('input',e=>{state.search=e.target.value.trim();renderPortfolio()});
connectLive();
