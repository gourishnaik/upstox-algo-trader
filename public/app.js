const $=id=>document.getElementById(id);
const money=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:0});
const number=new Intl.NumberFormat('en-IN',{maximumFractionDigits:2});
const state={portfolio:{holdings:[],mutualFunds:[],errors:[]},search:''};
let toastTimer;

const escapeHtml=value=>String(value??'').replace(/[&<>'"]/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[char]));
const formatMoney=value=>money.format(Number(value)||0);
const formatNumber=value=>number.format(Number(value)||0);
const tone=value=>Number(value)>0?'positive':Number(value)<0?'negative':'neutral';
const empty=message=>`<div class="empty-state">${escapeHtml(message)}</div>`;

function renderTable(rows,columns,emptyMessage='Nothing here yet.'){
  if(!rows.length)return empty(emptyMessage);
  return `<table><thead><tr>${columns.map(column=>`<th class="${column.numeric?'numeric':''}">${escapeHtml(column.label)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${columns.map(column=>`<td class="${column.numeric?'numeric':''} ${column.className||''}">${column.render?column.render(row):escapeHtml(column.value(row))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

function showToast(message,isError=false){
  const toast=$('toast');
  toast.textContent=message;
  toast.className=`toast show${isError?' error':''}`;
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>toast.className='toast',3200);
}

function metric(label,value,context,color='var(--mint)'){
  return `<article class="metric" style="--metric-color:${color}"><div class="metric-label"><span>${escapeHtml(label)}</span></div><strong class="metric-value">${escapeHtml(value)}</strong><p class="metric-context">${escapeHtml(context)}</p></article>`;
}

async function request(url,options){
  const response=await fetch(url,options);
  const body=await response.json();
  if(!response.ok)throw new Error(Array.isArray(body.message)?body.message.join(', '):body.message||'Request failed');
  return body;
}

async function loadStatus(showFeedback=false){
  try{
    const data=await request('/api/status');
    const connected=Boolean(data.authenticated);
    $('mode').textContent=`${data.mode} mode`;
    $('connectionBadge').classList.toggle('connected',connected);
    $('connectionBadge').innerHTML=`<i></i>${connected?'Upstox connected':'Broker disconnected'}`;
    $('gate').textContent=data.gate.allowed?'Ready for entries':'Entries blocked';
    $('auth').textContent=connected?(data.gate.reasons.length?data.gate.reasons.join(' · '):'Broker authentication is active and the strategy gate is clear.'):`Connect Upstox to use broker portfolio and trading APIs${data.gate.reasons.length?' · '+data.gate.reasons.join(' · '):''}`;
    const stopped=Boolean(data.portfolio?.disabled);
    $('connect').hidden=connected&&!stopped;
    $('connect').textContent=connected&&stopped?'Reconnect to resume':'Connect Upstox';
    $('stopButton').hidden=!connected||stopped;
    $('lastUpdated').textContent=`Engine refreshed ${new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'})}`;
    $('metrics').innerHTML=[
      metric('Strategy equity',formatMoney(data.gate.equity),'Local strategy ledger'),
      metric('Available cash',formatMoney(data.portfolio.cash),'Configured strategy cash','var(--blue)'),
      metric('Drawdown',(data.gate.drawdown*100).toFixed(2)+'%','Maximum configured: 5%','var(--amber)'),
      metric('Trades today',`${data.portfolio.newTradesToday} / ${data.limits.maxNewTradesPerDay}`,`${data.limits.maxOpenPositions} maximum open positions`,'var(--mint-strong)')
    ].join('');

    const openPositions=data.positions.filter(position=>position.status==='OPEN');
    const pendingSignals=data.signals.filter(signal=>signal.status==='PENDING');
    $('positionCount').textContent=openPositions.length;
    $('signalCount').textContent=pendingSignals.length;
    $('positions').innerHTML=renderTable(openPositions,[
      {label:'Instrument',render:x=>`<div class="instrument"><b>${escapeHtml(x.symbol)}</b><small>${escapeHtml(x.sector||'Unclassified')}</small></div>`},
      {label:'Qty',numeric:true,value:x=>x.quantity},
      {label:'Entry',numeric:true,render:x=>formatMoney(x.entryPrice)},
      {label:'Stop',numeric:true,render:x=>`<span class="negative">${formatMoney(x.stopLoss)}</span>`},
      {label:'Target',numeric:true,render:x=>`<span class="positive">${formatMoney(x.target)}</span>`}
    ],'No strategy positions are open.');
    $('signals').innerHTML=renderTable(pendingSignals,[
      {label:'Rank',numeric:true,value:x=>x.rank},
      {label:'Instrument',render:x=>`<div class="instrument"><b>${escapeHtml(x.symbol)}</b><small>${escapeHtml(x.signalDate)}</small></div>`},
      {label:'Close',numeric:true,render:x=>formatMoney(x.signalClose)},
      {label:'RSI',numeric:true,render:x=>Number(x.indicators.rsi14).toFixed(1)},
      {label:'Status',value:x=>x.status}
    ],'No signals are waiting for execution.');
    $('orders').innerHTML=renderTable(data.orders.slice(0,30),[
      {label:'Instrument',render:x=>`<div class="instrument"><b>${escapeHtml(x.symbol)}</b><small>${escapeHtml(x.reason)}</small></div>`},
      {label:'Side',render:x=>`<span class="${x.side==='BUY'?'positive':'negative'}">${escapeHtml(x.side)}</span>`},
      {label:'Qty',numeric:true,value:x=>x.quantity},
      {label:'Price',numeric:true,render:x=>formatMoney(x.price)},
      {label:'Mode',value:x=>x.mode},
      {label:'Time',render:x=>new Date(x.createdAt).toLocaleString()}
    ],'No strategy orders have been recorded.');
    $('logs').innerHTML=data.logs.length?data.logs.slice(0,30).map(log=>`<div class="log"><span class="log-level ${escapeHtml(log.level.toLowerCase())}">${escapeHtml(log.level)}</span><p>${escapeHtml(log.message)}<time>${new Date(log.time).toLocaleString()}</time></p></div>`).join(''):empty('No engine events have been recorded.');
    if(showFeedback)showToast('Dashboard refreshed');
  }catch(error){
    $('gate').textContent='Dashboard unavailable';
    $('auth').textContent=error.message;
    showToast(error.message,true);
  }
}

function portfolioRows(){
  const query=state.search.toLowerCase();
  const holdings=state.portfolio.holdings.filter(item=>`${item.symbol} ${item.company}`.toLowerCase().includes(query));
  const funds=state.portfolio.mutualFunds.filter(item=>item.fund.toLowerCase().includes(query));
  return {holdings,funds};
}

function renderPortfolio(){
  const allHoldings=state.portfolio.holdings;
  const allFunds=state.portfolio.mutualFunds;
  const holdingsValue=allHoldings.reduce((sum,item)=>sum+item.value,0);
  const fundsValue=allFunds.reduce((sum,item)=>sum+item.value,0);
  const totalPnl=[...allHoldings,...allFunds].reduce((sum,item)=>sum+item.pnl,0);
  $('portfolioSummary').innerHTML=`<article class="summary-item"><span>Total investment value</span><strong>${formatMoney(holdingsValue+fundsValue)}</strong></article><article class="summary-item"><span>Equity / mutual funds</span><strong>${formatMoney(holdingsValue)} <small class="neutral">/ ${formatMoney(fundsValue)}</small></strong></article><article class="summary-item"><span>Unrealized P&amp;L</span><strong class="${tone(totalPnl)}">${formatMoney(totalPnl)}</strong></article>`;
  $('holdingCount').textContent=allHoldings.length;
  $('fundCount').textContent=allFunds.length;
  const {holdings,funds}=portfolioRows();
  $('holdingsPanel').innerHTML=renderTable(holdings,[
    {label:'Instrument',render:x=>`<div class="instrument"><b>${escapeHtml(x.symbol||x.company)}</b><small>${escapeHtml(x.company||'Equity holding')}</small></div>`},
    {label:'Qty',numeric:true,render:x=>formatNumber(x.quantity)},
    {label:'Average',numeric:true,render:x=>formatMoney(x.averagePrice)},
    {label:'Last price',numeric:true,render:x=>formatMoney(x.lastPrice)},
    {label:'Value',numeric:true,render:x=>formatMoney(x.value)},
    {label:'P&L',numeric:true,render:x=>`<span class="${tone(x.pnl)}">${formatMoney(x.pnl)}</span>`},
    {label:'Today',numeric:true,render:x=>`<span class="${tone(x.dayChangePercent)}">${Number(x.dayChangePercent).toFixed(2)}%</span>`}
  ],state.search?'No equity holdings match your search.':'No equity holdings found.');
  $('fundsPanel').innerHTML=renderTable(funds,[
    {label:'Fund',render:x=>`<div class="instrument"><b>${escapeHtml(x.fund)}</b><small>NAV date ${escapeHtml(x.lastPriceDate||'unavailable')}</small></div>`},
    {label:'Units',numeric:true,render:x=>formatNumber(x.quantity)},
    {label:'Average',numeric:true,render:x=>formatMoney(x.averagePrice)},
    {label:'NAV',numeric:true,render:x=>formatMoney(x.lastPrice)},
    {label:'Value',numeric:true,render:x=>formatMoney(x.value)},
    {label:'P&L',numeric:true,render:x=>`<span class="${tone(x.pnl)}">${formatMoney(x.pnl)}</span>`}
  ],state.search?'No mutual funds match your search.':'No mutual-fund holdings found.');
}

async function loadPortfolio(showFeedback=false){
  try{
    state.portfolio=await request('/api/broker/portfolio');
    renderPortfolio();
    if(state.portfolio.errors.length)showToast(state.portfolio.errors.join(' · '),true);
    else if(showFeedback)showToast('Broker portfolio refreshed');
  }catch(error){
    $('portfolioSummary').innerHTML='';
    $('holdingsPanel').innerHTML=empty(error.message);
    $('fundsPanel').innerHTML=empty(error.message);
    if(showFeedback)showToast(error.message,true);
  }
}

async function control(action,button){
  button.disabled=true;
  try{
    await request(`/api/controls/${action}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reason:'Stopped by operator; reconnect Upstox to resume'})});
    showToast('New entries stopped');
    await loadStatus();
  }catch(error){showToast(error.message,true)}finally{button.disabled=false}
}

document.querySelectorAll('.view-tab').forEach(button=>button.addEventListener('click',()=>{
  document.querySelectorAll('.view-tab').forEach(tab=>{const active=tab===button;tab.classList.toggle('active',active);tab.setAttribute('aria-selected',String(active))});
  document.querySelectorAll('.view-panel').forEach(panel=>{const active=panel.id===`${button.dataset.view}View`;panel.hidden=!active;panel.classList.toggle('active',active)});
}));

document.querySelectorAll('.subtab').forEach(button=>button.addEventListener('click',()=>{
  document.querySelectorAll('.subtab').forEach(tab=>{const active=tab===button;tab.classList.toggle('active',active);tab.setAttribute('aria-selected',String(active))});
  $('holdingsPanel').hidden=button.dataset.portfolioTab!=='holdings';
  $('fundsPanel').hidden=button.dataset.portfolioTab!=='mutual-funds';
}));

document.querySelectorAll('[data-control]').forEach(button=>button.addEventListener('click',()=>control(button.dataset.control,button)));
$('portfolioSearch').addEventListener('input',event=>{state.search=event.target.value.trim();renderPortfolio()});
$('refreshButton').addEventListener('click',async event=>{event.currentTarget.disabled=true;await Promise.all([loadStatus(true),loadPortfolio()]);event.currentTarget.disabled=false});

loadStatus();
loadPortfolio();
setInterval(loadStatus,15000);
setInterval(loadPortfolio,60000);
