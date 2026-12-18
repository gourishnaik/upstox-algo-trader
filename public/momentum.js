const $=id=>document.getElementById(id);
const inr=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:2}),inr0=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:0}),num=new Intl.NumberFormat('en-IN',{maximumFractionDigits:2});
const esc=value=>String(value??'').replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
const real=x=>x!==null&&x!==undefined&&Number.isFinite(Number(x));
const fm=x=>real(x)?inr.format(x):'–',fm0=x=>real(x)?inr0.format(x):'–',fn=x=>real(x)?num.format(x):'–',pct=(x,d=2)=>real(x)?`${Number(x).toFixed(d)}%`:'–';
const tone=x=>x>0?'positive':x<0?'negative':'neutral',toned=(x,text)=>`<span class="${tone(x)}">${text}</span>`;
const day=d=>d?new Date(`${d}T12:00:00Z`).toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'}):'–';
const empty=text=>`<div class="empty-state">${esc(text)}</div>`;
const state={view:'portfolio',data:null,report:null,horizon:2,drawn:''};

function table(rows,columns,none,rowClass=()=>''){
  if(!rows.length)return empty(none);
  return `<table><thead><tr>${columns.map(c=>`<th class="${c.n?'numeric':''}">${esc(c.label)}</th>`).join('')}</tr></thead><tbody>${rows.map((r,i)=>`<tr class="${rowClass(r,i)}">${columns.map(c=>`<td class="${c.n?'numeric':''} ${c.cls||''}">${c.html?c.html(r):esc(c.text(r))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}
const metric=(label,value,context,color='var(--mint)')=>`<article class="metric" style="--metric-color:${color}"><div class="metric-label"><span>${esc(label)}</span></div><strong class="metric-value">${value}</strong><p class="metric-context">${esc(context)}</p></article>`;
const instrument=(symbol,name)=>`<div class="instrument"><b>${esc(symbol)}</b><small>${esc(name||'')}</small></div>`;

// ------------------------------------------------------------------ charts

function niceTicks(lo,hi,count=6){
  const raw=(hi-lo)/count||1,mag=10**Math.floor(Math.log10(raw)),step=[1,2,2.5,5,10].map(x=>x*mag).find(x=>x>=raw),out=[];
  for(let x=Math.ceil(lo/step-1e-9)*step;x<=hi+step*1e-6;x+=step)out.push(Math.abs(x)<step*1e-6?0:x);
  return out;
}
/** Line chart with one axis, a crosshair and one tooltip for all series. `series`: {name,color,values}. */
function lineChart(host,dates,series,{height=250,format=fm0,area=false,top}={}){
  host.className='chart';host.replaceChildren();
  if(series.length>1){const legend=document.createElement('div');legend.className='legend';for(const s of series){const item=document.createElement('span');item.style.setProperty('--key',s.color);item.textContent=s.name;legend.append(item)}host.append(legend)}
  const width=Math.max(300,host.clientWidth),pad={l:70,r:16,t:10,b:24},all=series.flatMap(s=>s.values),lowest=Math.min(...all),highest=top??Math.max(...all),slack=(highest-lowest)*.05||Math.abs(highest)*.01||1;
  const lo=lowest-slack,hi=top??highest+slack,x=i=>pad.l+(dates.length>1?i/(dates.length-1):.5)*(width-pad.l-pad.r),y=v=>pad.t+(hi-v)/(hi-lo)*(height-pad.t-pad.b);
  const step=Math.max(1,Math.ceil((dates.length-1)/Math.max(2,Math.floor((width-pad.l)/140)))),marks=dates.map((_,i)=>i).filter(i=>i%step===0&&(dates.length<3||i<=dates.length-1-step/2||i===0));
  const label=d=>new Date(`${d}T12:00:00Z`).toLocaleDateString('en-IN',dates.length>1&&Date.parse(dates.at(-1))-Date.parse(dates[0])>4e10?{month:'short',year:'numeric',timeZone:'UTC'}:{day:'numeric',month:'short',timeZone:'UTC'});
  const path=s=>s.values.map((v,i)=>`${i?'L':'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const box=document.createElement('div');box.style.position='relative';
  box.innerHTML=`<svg viewBox="0 0 ${width} ${height}" height="${height}" role="img" aria-label="${esc(series.map(s=>`${s.name}: ${format(s.values[0])} to ${format(s.values.at(-1))}`).join('; '))}, ${esc(dates[0])} to ${esc(dates.at(-1))}">
    ${niceTicks(lo,hi).map(t=>`<line class="grid" x1="${pad.l}" x2="${width-pad.r}" y1="${y(t)}" y2="${y(t)}"/><text x="${pad.l-8}" y="${y(t)+4}" text-anchor="end">${esc(format(t))}</text>`).join('')}
    ${marks.map(i=>`<text x="${x(i)}" y="${height-6}" text-anchor="${i===0?'start':'middle'}">${esc(label(dates[i]))}</text>`).join('')}
    ${area?series.map(s=>`<path d="${path(s)}L${x(dates.length-1)},${y(Math.min(hi,0))}L${x(0)},${y(Math.min(hi,0))}Z" fill="${s.color}" opacity=".1"/>`).join(''):''}
    ${series.map(s=>`<path d="${path(s)}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${x(dates.length-1)}" cy="${y(s.values.at(-1))}" r="4" fill="${s.color}" stroke="#fff" stroke-width="2"/>`).join('')}
    <line class="cross" y1="${pad.t}" y2="${height-pad.b}" visibility="hidden"/></svg>`;
  const tip=document.createElement('div');tip.className='tip';tip.hidden=true;box.append(tip);host.append(box);
  const svg=box.querySelector('svg'),cross=box.querySelector('.cross');let at=dates.length-1;
  const show=i=>{
    at=Math.max(0,Math.min(dates.length-1,i));const px=x(at);cross.setAttribute('x1',px);cross.setAttribute('x2',px);cross.setAttribute('visibility','visible');
    tip.replaceChildren();const head=document.createElement('em');head.textContent=day(dates[at]);tip.append(head);
    for(const s of series){const row=document.createElement('div'),key=document.createElement('i'),value=document.createElement('b'),name=document.createElement('span');key.style.setProperty('--key',s.color);value.textContent=format(s.values[at]);name.textContent=s.name;row.append(key,value,name);tip.append(row)}
    tip.hidden=false;const scale=svg.clientWidth/width,left=px*scale;tip.style.left=left>svg.clientWidth/2?`${left-tip.offsetWidth-12}px`:`${left+12}px`;
  },hide=()=>{tip.hidden=true;cross.setAttribute('visibility','hidden')};
  svg.tabIndex=0;svg.addEventListener('pointermove',e=>{const r=svg.getBoundingClientRect();show(Math.round(((e.clientX-r.left)/r.width*width-pad.l)/(width-pad.l-pad.r)*(dates.length-1)))});
  svg.addEventListener('pointerleave',hide);svg.addEventListener('blur',hide);svg.addEventListener('focus',()=>show(at));svg.addEventListener('keydown',e=>{const move={ArrowLeft:-1,ArrowRight:1}[e.key];if(move){e.preventDefault();show(at+move)}});
}
function chartBlock(host,title){const h=document.createElement('p');h.className='chart-title';h.textContent=title;const c=document.createElement('div');host.append(h,c);return c}

// ------------------------------------------------------------------ live portfolio

/** One line on what the engine is doing; the notices below carry the details. */
function headline(d){
  if(d.problems.some(x=>x.fault))return d.holdings.length?'Holding, with a data problem':'Waiting for market data';
  if(d.activity!=='Starting')return d.activity;
  return d.holdings.length?'Holding':d.problems.length?'Waiting for the latest candles to rank the Nifty 500':'Preparing the first ranking';
}
function renderStatus(d){
  state.data=d;const view=state.view!=='backtest';
  $('content').hidden=!d.active||!view;$('connection').hidden=!d.active;
  if(!d.active){$('activity').textContent='This strategy is switched off';$('next').textContent=d.message||'';$('notices').innerHTML='';return}
  $('connection').classList.toggle('connected',d.connected);$('connection').innerHTML=`<i></i>${d.connected?'Upstox connected':'Upstox login needed'}`;$('connect').hidden=d.connected;
  $('activity').textContent=!d.autoStart?'The engine is off: AUTO_START is not true':headline(d);
  const p=d.plan?.status==='PENDING'?d.plan:null;
  $('next').textContent=p?`Ready to trade on the ranking of ${day(p.signalDate)}: ${p.selected.map(s=>s.symbol).join(', ')}`:d.next?`${d.lastSignal?'':'The first virtual purchases follow at the open after this ranking. '}Next rebalance: ranking after the close of ${day(d.next.signalDate)}, virtual orders at the open of ${day(d.next.executionDate)}${d.next.provisional?' (holidays for that year not published yet)':''}`:'';
  $('updated').textContent=`Updated ${new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'})}`;
  $('logout').hidden=!d.login;const halt=$('halt');halt.hidden=!!d.halt?.byConfig;halt.textContent=d.halt?'Resume execution':'Halt execution';
  const banners=[d.halt&&`Execution is halted: ${d.halt.reason}. No virtual order is executed.`,d.alerts?.configured&&d.alerts.lastError&&`Phone alerts are failing: ${d.alerts.lastError}.`,d.backup?.error&&`Backups are failing: ${d.backup.error}.`].filter(Boolean).map(x=>`<p class="notice">${esc(x)}</p>`).join('');
  $('notices').innerHTML=banners+d.problems.map(x=>`<p class="notice ${x.fault?'':'info'}">${esc(x.fault?`Problem (${x.step}): ${x.message}. The engine keeps trying.`:`${x.message[0].toUpperCase()}${x.message.slice(1).replace(/\d{4}-\d\d-\d\d/g,day)}${/candle/.test(x.message)?". Upstox usually publishes them overnight.":"."}`)}</p>`).join('');

  const m=d.money,t=d.trades;
  $('metrics').innerHTML=[
    metric('Portfolio value',fm0(m.equity),`Started with ${fm0(m.initialCapital)} · ${pct(m.netProfitPct)}`),
    metric('Available cash',fm0(m.cash),'Uninvested, earns nothing','var(--blue)'),
    metric('Total invested',fm0(m.invested),`Cost of the holdings · now worth ${fm0(m.holdingsValue)}`,'var(--blue)'),
    metric('Net profit',toned(m.netProfit,fm0(m.netProfit)),`Gross ${fm0(m.grossProfit)} − ${fm0(m.charges)} charges · slippage ${fm0(m.slippage)} and dividends ${fm0(m.dividends)} are in both`),
    metric('Realised P&L',toned(m.realizedNet,fm0(m.realizedNet)),'Shares already sold, after charges','var(--mint-strong)'),
    metric('Unrealised P&L',toned(m.unrealized,fm0(m.unrealized)),'Shares still held, before charges','var(--mint-strong)'),
    metric('Maximum drawdown',pct(m.maxDrawdownPct),`Now ${pct(m.drawdownPct)} below the peak`,'var(--amber)'),
    metric('Win rate',t.completed?pct(t.winRatePct,0):'–',t.completed?`${t.wins} of ${t.completed} completed trades`:'No completed trades yet','var(--amber)'),
  ].join('');

  const key=JSON.stringify([d.equity.length,d.equity.at(-1)?.date,$('equity').clientWidth]);
  if(view&&state.view==='portfolio'&&state.drawn!==key){
    state.drawn=key;const host=$('equity');host.replaceChildren();
    if(d.equity.length<2)host.innerHTML=empty('The curve starts after the first completed session.');
    else{const dates=d.equity.map(p=>p.date);lineChart(chartBlock(host,'Portfolio value'),dates,[{name:'Portfolio',color:'var(--series-strategy)',values:d.equity.map(p=>p.equity)}]);lineChart(chartBlock(host,'Distance below the previous peak'),dates,[{name:'Drawdown',color:'var(--red)',values:d.equity.map(p=>-p.drawdownPct)}],{height:140,format:x=>pct(x,1),area:true,top:0})}
  }
  $('holdingsTitle').textContent=d.holdings.length?`${d.holdings.length} stocks`:'No holdings yet';
  $('holdings').innerHTML=table(d.holdings,[
    {label:'Stock',html:h=>instrument(h.symbol,h.name)},{label:'Shares',n:1,text:h=>fn(h.quantity)},{label:'Average price',n:1,text:h=>fm(h.averagePrice)},
    {label:'Price',n:1,html:h=>`${fm(h.price)}<small>${h.live?'live':`close ${esc(day(h.priceAt))}`}</small>`},{label:'Value',n:1,html:h=>`${fm0(h.value)}<small>${pct(h.value/m.equity*100,1)} of portfolio</small>`},
    {label:'Unrealised P&L',n:1,html:h=>toned(h.unrealized,`${fm0(h.unrealized)} (${pct(h.unrealizedPct,1)})`)},{label:'Rank now',n:1,text:h=>h.rank??'–'},{label:'Bought',text:h=>day(h.entryDate)},
    {label:'Note',html:h=>h.exitPending?`<span class="pill warn">SELL PENDING</span><small>${esc(h.exitPending.reason)}</small>`:h.warning?`<span class="pill warn">CHECK</span><small>${esc(h.warning)}</small>`:''},
  ],'Nothing is held. The first purchases follow the initial ranking.');
  $('rules').innerHTML=`<p>${d.summary.split(' | ').map(esc).join(' · ')}</p><p><b>Optional protections:</b> ${d.protections.map(x=>`${esc(x.name)} ${x.enabled?`<span class="pill on">ON ${fn(x.valuePct)}%</span>`:'<span class="pill">OFF</span>'}`).join(' ')}</p>`;

  $('rules').insertAdjacentHTML('beforeend',`<p><b>Phone alerts:</b> ${d.alerts?.configured?'on':'off, set ALERT_TELEGRAM_TOKEN and ALERT_TELEGRAM_CHAT_ID in .env'} · <b>Last backup:</b> ${d.backup?.last?esc(new Date(d.backup.last).toLocaleString()):'none yet'}</p>`);

  const r=d.ranking;
  $('rankingDate').textContent=r?`Close of ${day(r.signalDate)}`:'Not ranked yet';
  $('rankingNote').textContent=r?`${r.eligible} of ${r.universe} Nifty 500 stocks passed the history and liquidity filters. The green line marks the top ${r.maxStocks}. Rankings are refreshed after every session but only traded on rebalance dates.`:'';
  const held=new Set(d.holdings.map(h=>h.symbol));
  $('ranking').innerHTML=table(r?.ranked||[],[
    {label:'Rank',n:1,text:x=>x.rank},{label:'Stock',html:x=>instrument(x.symbol,x.name)},{label:'Score',n:1,html:x=>`<b>${x.score.toFixed(3)}</b>`},{label:'6-month return',n:1,text:x=>pct(x.returnShort*100,1)},{label:'12-month return',n:1,text:x=>pct(x.returnLong*100,1)},
    {label:'Volatility',n:1,text:x=>pct(x.volatility*100,1)},{label:'6-month Z',n:1,text:x=>x.zShort.toFixed(2)},{label:'12-month Z',n:1,text:x=>x.zLong.toFixed(2)},{label:'Close',n:1,text:x=>fm(x.close)},{label:'',html:x=>`${held.has(x.symbol)?'<span class="pill on">HELD</span>':''}${x.warning?`<small>${esc(x.warning)}</small>`:''}`},
  ],'The first ranking has not finished yet.',x=>x.rank===r.maxStocks?'cut':'');

  const f=$('decisionFilter').value,rows=d.decisions.filter(x=>!f||(f==='BUY'||f==='SELL'?x.side===f&&x.status==='FILLED':x.status===f));
  $('decisions').innerHTML=table(rows,[
    {label:'Date',text:x=>day(x.date)},{label:'Order',html:x=>`<span class="pill ${x.status==='SKIPPED'?'warn':x.side==='BUY'?'on':x.side==='SELL'?'bad':''}">${x.status==='FILLED'?x.side:x.status}</span>`},{label:'Stock',text:x=>x.symbol},{label:'Shares',n:1,text:x=>x.quantity||'–'},
    {label:'Price',n:1,html:x=>x.price?`${fm(x.price)}<small>market ${fm(x.referencePrice)}</small>`:x.referencePrice?fm(x.referencePrice):'–'},{label:'Amount',n:1,text:x=>x.value?fm0(x.value):'–'},{label:'Charges',n:1,text:x=>x.charges?fm(x.charges):'–'},{label:'Reason',cls:'reason',html:x=>`${esc(x.reason)}${x.priceSource?`<small>${esc(x.priceSource)}</small>`:''}`},
  ],'No virtual orders yet.');
  $('trades').innerHTML=table(t.list,[
    {label:'Stock',text:x=>x.symbol},{label:'Held',text:x=>`${day(x.entryDate)} – ${day(x.exitDate)}`},{label:'Shares',n:1,text:x=>fn(x.bought)},{label:'Average buy',n:1,text:x=>fm(x.averageBuy)},{label:'Average sell',n:1,text:x=>fm(x.averageSell)},
    {label:'Gross P&L',n:1,html:x=>toned(x.grossPnl,fm0(x.grossPnl))},{label:'Charges',n:1,text:x=>fm0(x.charges)},{label:'Net P&L',n:1,html:x=>toned(x.netPnl,`${fm0(x.netPnl)} (${pct(x.returnPct,1)})`)},{label:'Reason',cls:'reason',text:x=>x.reason},
  ],'No position has been closed yet.');
  $('actionsPanel').hidden=!d.corporateActions.length;
  $('actions').innerHTML=table(d.corporateActions,[{label:'Date',text:x=>day(x.date)},{label:'Event',cls:'reason',text:x=>x.text}],'');
}

// ------------------------------------------------------------------ backtest

function renderBacktest(){
  const r=state.report,host=$('backtest');
  if(!r)return;
  if(!r.available){host.innerHTML=empty('No backtest report yet. Run npm run momentum:download, momentum:membership, momentum:dataset and momentum:backtest.');return}
  const b=r.baseline[state.horizon],panel=(eyebrow,title,body,extra='')=>`<article class="panel"><div class="panel-heading"><div><span class="eyebrow">${esc(eyebrow)}</span><h2>${esc(title)}</h2></div>${extra}</div>${body}</article>`;
  const compared=r.baseline.flatMap(x=>[{period:x.label,from:x.from,name:'Strategy',returnPct:x.returnPct,cagrPct:x.cagrPct,maxDrawdownPct:x.maxDrawdownPct,x},{name:'Nifty 500 TRI',...x.benchmark},{name:'Nifty500 Momentum 50 TRI',...x.momentum50}]);
  const spans=rows=>table(rows,[{label:'',text:x=>x.label},...[0,1,2].flatMap(i=>[{label:`${rows[0].periods[i].years}y CAGR`,n:1,text:x=>pct(x.periods[i].cagrPct,1)},{label:`${rows[0].periods[i].years}y drawdown`,n:1,text:x=>pct(x.periods[i].maxDrawdownPct,1)}])],'');
  const cagrs=r.starts.map(s=>s.cagrPct).sort((x,y)=>x-y),ahead=r.starts.filter(s=>s.cagrPct>s.benchmarkCagrPct).length,behind=r.calendar.filter(c=>c.strategyPct<c.nifty500Pct).map(c=>c.year);
  host.innerHTML=[
    panel(`${day(b.from)} to ${day(b.to)}`,`${fm0(r.capital)} became ${fm0(b.finalEquity)}`,'<div id="curve"></div>',`<div class="segments" role="group" aria-label="Period">${r.baseline.map((x,i)=>`<button type="button" data-horizon="${i}" aria-pressed="${i===state.horizon}">${esc(x.label)}</button>`).join('')}</div>`),
    panel('After all charges and slippage','Strategy against the total-return indices',`<div class="table-wrap">${table(compared,[{label:'Period',html:x=>x.period?`<b>${esc(x.period)}</b>`:''},{label:'',text:x=>x.name},{label:'Return',n:1,text:x=>pct(x.returnPct,1)},{label:'CAGR',n:1,text:x=>pct(x.cagrPct,1)},{label:'Max drawdown',n:1,text:x=>pct(x.maxDrawdownPct,1)},{label:'Sharpe',n:1,text:x=>x.x?x.x.sharpe.toFixed(2):''},{label:'Completed trades',n:1,text:x=>x.x?x.x.completedTrades:''},{label:'Win rate',n:1,text:x=>x.x?pct(x.x.winRatePct,0):''},{label:'Charges',n:1,text:x=>x.x?fm0(x.x.charges):''}],'')}</div>`),
    panel('Same rules, year by year',behind.length?`Behind the Nifty 500 in ${behind.join(', ')}`:'Calendar years',`<div class="table-wrap">${table(r.calendar,[{label:'Year',text:x=>x.year},{label:'Strategy',n:1,html:x=>toned(x.strategyPct,pct(x.strategyPct,1))},{label:'Nifty 500 TRI',n:1,html:x=>toned(x.nifty500Pct,pct(x.nifty500Pct,1))},{label:'Momentum 50 TRI',n:1,html:x=>toned(x.momentum50Pct,pct(x.momentum50Pct,1))}],'')}</div>`),
    panel('Tested on their own; all are off in the strategy','Optional protections',`<div class="table-wrap">${spans(r.protections)}</div>`),
    panel('How much depends on the assumptions','Robustness',`<div class="table-wrap">${spans(r.robustness)}</div><p class="rules" style="margin-top:12px">Moving the first purchase by up to 23 months gives a CAGR between ${pct(cagrs[0],1)} and ${pct(cagrs.at(-1),1)}, ahead of the Nifty 500 TRI in ${ahead} of ${r.starts.length} cases.</p>`),
    panel('What the test is based on','Data and limits',`<div class="rules"><p>Constituents on each date: ${esc(r.membership)}. Up to 35 names are uncertain before 2019, at most 8 from December 2020. Prices: NSE bhavcopies including companies delisted since, adjusted for splits, bonuses, rights and demergers; dividends are credited. Every purchase is assumed to fill at the official opening price.</p><p>Past results do not predict future ones. Data up to ${day(r.dataTo)}.</p></div>`),
  ].join('');
  for(const button of host.querySelectorAll('[data-horizon]'))button.onclick=()=>{state.horizon=Number(button.dataset.horizon);renderBacktest()};
  lineChart($('curve'),b.curve.map(p=>p.date),[{name:'Strategy',color:'var(--series-strategy)',values:b.curve.map(p=>p.strategy)},{name:'Nifty 500 TRI',color:'var(--series-nifty)',values:b.curve.map(p=>p.nifty500)},{name:'Nifty500 Momentum 50 TRI',color:'var(--series-momentum50)',values:b.curve.map(p=>p.momentum50)}],{height:300});
}

async function request(url,options){const r=await fetch(url,options);if(r.status===401){location.href='/login.html';throw new Error('login needed')}if(!r.ok)throw new Error(`HTTP ${r.status}`);return r.json()}
async function refresh(){
  try{renderStatus(await request('/api/momentum/status'))}catch(error){$('notices').innerHTML=`<p class="notice">No answer from the trading app (${esc(error.message)}). Figures may be out of date.</p>`}
}
function show(view){
  state.view=view;history.replaceState(null,'',`#tab=${view}`);
  for(const b of document.querySelectorAll('[data-view]'))b.classList.toggle('active',b.dataset.view===view);
  for(const v of ['portfolio','ranking','history','backtest'])$(`${v}View`).hidden=v!==view;
  $('content').hidden=view==='backtest'||!state.data?.active;state.drawn='';
  if(state.data)renderStatus(state.data);
  if(view==='backtest'){if(state.report)renderBacktest();else request('/api/momentum/backtest').then(r=>{state.report=r;renderBacktest()}).catch(e=>{$('backtest').innerHTML=empty(`The report could not be loaded (${e.message}).`)})}
}
for(const b of document.querySelectorAll('[data-view]'))b.onclick=()=>show(b.dataset.view);
$('halt').onclick=async()=>{$('halt').disabled=true;try{renderStatus(await request(`/api/momentum/controls/${state.data?.halt?'resume':'halt'}`,{method:'POST'}))}catch(e){$('notices').innerHTML=`<p class="notice">That did not work (${esc(e.message)}).</p>`}finally{$('halt').disabled=false}};
$('decisionFilter').onchange=()=>state.data&&renderStatus(state.data);
let resize;addEventListener('resize',()=>{clearTimeout(resize);resize=setTimeout(()=>{state.drawn='';if(state.view==='backtest')renderBacktest();else if(state.data)renderStatus(state.data)},200)});
const wanted=location.hash.replace('#tab=','');show(['portfolio','ranking','history','backtest'].includes(wanted)?wanted:'portfolio');
refresh();setInterval(()=>{if(!document.hidden)refresh()},5000);
