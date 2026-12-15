const $=id=>document.getElementById(id);
const money=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:0});
const number=new Intl.NumberFormat('en-IN',{maximumFractionDigits:2});
const state={portfolio:{holdings:[],mutualFunds:[],errors:[]},search:'',lastErrors:{}};
let toastTimer;

// Live updates arrive continuously; only toast an error when it is new, so a persistent failure does not flash on every update.
function reportError(key,message){
  if(state.lastErrors[key]!==message)showToast(message,true);
  state.lastErrors[key]=message;
}
function clearError(key){delete state.lastErrors[key]}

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

const clock=()=>new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'});

function renderStatus(data){
  const connected=Boolean(data.authenticated),etf=data.strategy,stopped=Boolean(data.portfolio?.disabled);
  $('mode').textContent=`${data.mode} mode`;
  $('connectionBadge').classList.toggle('connected',connected);
  $('connectionBadge').innerHTML=`<i></i>${connected?'Upstox connected':'Broker disconnected'}`;
  $('gate').textContent=data.gate.allowed?`Accumulating ${etf.etfSymbol}`:'Buying paused';
  $('auth').textContent=connected?(data.gate.reasons.length?data.gate.reasons.join(' · '):`Idle strategy cash is invested in ${etf.etfSymbol} once a day, ${etf.buyWindow}.`):`Connect Upstox to trade and see your broker portfolio${data.gate.reasons.length?' · '+data.gate.reasons.join(' · '):''}`;
  $('connect').hidden=connected&&!stopped;
  $('connect').textContent=connected&&stopped?'Reconnect to resume':'Connect Upstox';
  $('stopButton').hidden=!connected||stopped;
  $('lastUpdated').textContent=`Live · engine updated ${clock()}`;

  const holding=data.positions.find(position=>position.status==='OPEN'&&position.instrumentKey===etf.instrumentKey);
  const price=etf.lastPrice||holding?.entryPrice||0;
  const value=holding?holding.quantity*price:0;
  const pnl=holding?value-holding.quantity*holding.entryPrice:0;
  $('metrics').innerHTML=[
    metric('Strategy value',formatMoney(data.gate.equity),'ETF holding plus idle cash'),
    metric('Idle cash',formatMoney(data.portfolio.cash),data.strategy.lastBuyDate?`Last buy attempt ${data.strategy.lastBuyDate}`:'Invested at the next buy window','var(--blue)'),
    metric('Drawdown from peak',(data.gate.drawdown*100).toFixed(2)+'%','Expected to reach 30% in bad years','var(--amber)'),
    metric(`${etf.etfSymbol} units`,formatNumber(holding?.quantity||0),etf.lastPrice?`Last price ${formatMoney(etf.lastPrice)}`:'Price updates during market hours','var(--mint-strong)')
  ].join('');

  $('holdingTitle').textContent=etf.etfSymbol;
  $('positionCount').textContent=holding?1:0;
  $('positions').innerHTML=renderTable(holding?[holding]:[],[
    {label:'ETF',render:x=>`<div class="instrument"><b>${escapeHtml(x.symbol)}</b><small>Since ${new Date(x.entryDate).toLocaleDateString()}</small></div>`},
    {label:'Units',numeric:true,render:x=>formatNumber(x.quantity)},
    {label:'Average',numeric:true,render:x=>formatMoney(x.entryPrice)},
    {label:'Last price',numeric:true,render:()=>formatMoney(price)},
    {label:'Value',numeric:true,render:()=>formatMoney(value)},
    {label:'P&L',numeric:true,render:()=>`<span class="${tone(pnl)}">${formatMoney(pnl)}</span>`}
  ],`No ${etf.etfSymbol} units bought yet.`);
  $('rules').innerHTML=`
    <p><b>What it holds.</b> ${escapeHtml(etf.etfSymbol)}, an ETF tracking the NSE Nifty200 Momentum 30 index: the 30 Nifty 200 stocks with the strongest volatility-adjusted 6- and 12-month returns. The index rebalances every June and December inside the ETF.</p>
    <p><b>When it buys.</b> Once per trading day, ${escapeHtml(etf.buyWindow)}, with all idle strategy cash, keeping ${formatNumber(etf.cashBufferPercent)}% back for charges. Raise the capital limit to add money.</p>
    <p><b>When it sells.</b> Never. There is no stop-loss or target, so a fall is held through. Use Stop to pause new buys.</p>`;

  $('orders').innerHTML=renderTable(data.orders.slice(0,30),[
    {label:'Instrument',render:x=>`<div class="instrument"><b>${escapeHtml(x.symbol)}</b><small>${escapeHtml(x.reason)}</small></div>`},
    {label:'Side',render:x=>`<span class="${x.side==='BUY'?'positive':'negative'}">${escapeHtml(x.side)}</span>`},
    {label:'Qty',numeric:true,value:x=>x.filledQuantity??x.quantity},
    {label:'Price',numeric:true,render:x=>formatMoney(x.executedPrice||x.price)},
    {label:'Status',value:x=>x.status},
    {label:'Mode',value:x=>x.mode},
    {label:'Time',render:x=>new Date(x.createdAt).toLocaleString()}
  ],'No strategy orders have been recorded.');
  $('logs').innerHTML=data.logs.length?data.logs.slice(0,30).map(log=>`<div class="log"><span class="log-level ${escapeHtml(log.level.toLowerCase())}">${escapeHtml(log.level)}</span><p>${escapeHtml(log.message)}<time>${new Date(log.time).toLocaleString()}</time></p></div>`).join(''):empty('No engine events have been recorded.');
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

function applyPortfolio(portfolio){
  state.portfolio=portfolio;
  renderPortfolio();
  if(portfolio.errors.length)reportError('portfolio',portfolio.errors.join(' · '));
  else clearError('portfolio');
}

async function control(action,button){
  button.disabled=true;
  try{
    await request(`/api/controls/${action}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reason:'Stopped by operator; reconnect Upstox to resume'})});
    showToast('New buys stopped');
  }catch(error){showToast(error.message,true)}finally{button.disabled=false}
}

// Live stream: the server pushes status whenever the engine changes and the broker portfolio every 30 s.
// EventSource reconnects by itself after a dropped connection.
function setLive(live){
  $('liveBadge').classList.toggle('live',live);
  $('liveBadge').innerHTML=`<i></i>${live?'Live':'Reconnecting'}`;
}
function connectLive(){
  const events=new EventSource('/api/events');
  events.addEventListener('open',()=>{setLive(true);clearError('stream')});
  events.addEventListener('status',event=>{setLive(true);clearError('stream');renderStatus(JSON.parse(event.data))});
  events.addEventListener('portfolio',event=>applyPortfolio(JSON.parse(event.data)));
  events.addEventListener('error',()=>{
    setLive(false);
    $('lastUpdated').textContent='Connection to the engine lost · reconnecting…';
    reportError('stream','Live connection lost; reconnecting');
  });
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

connectLive();
