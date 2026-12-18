/** Switcher between the two strategies, shared by both dashboards. Reads only. */
(()=>{
  const host=document.getElementById('strategies');if(!host)return;
  const rupees=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:0});
  const get=url=>fetch(url).then(r=>r.ok?r.json():Promise.reject(new Error(`HTTP ${r.status}`)));
  const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e};
  function card({href,name,on,pill,equity,start,detail}){
    const a=el('a','strategy-card');a.href=href;
    if(host.dataset.current===href)a.setAttribute('aria-current','page');
    const head=el('span','strategy-head');head.append(el('b','',name),el('span',`pill ${on?'on':''}`,pill));a.append(head);
    if(on){
      const value=el('span','strategy-value',rupees.format(equity)),change=equity/start-1,sign=Math.abs(change)<5e-5?0:Math.sign(change);
      value.append(el('small',sign>0?'positive':sign<0?'negative':'neutral',`${sign>0?'+':''}${(sign?change*100:0).toFixed(2)}%`));a.append(value);
    }
    a.append(el('span','strategy-detail',detail));return a;
  }
  function ma(d){
    const on=(d.strategies||['MA_TREND']).includes('MA_TREND'),p=d.position;
    return card({href:'/',name:'MA trend',on,pill:on?(d.mode==='LIVE'&&d.liveConfirmed?'LIVE':'PAPER'):'OFF',equity:d.equity,start:d.portfolio.configuredCapital,
      detail:p?`${on?'Holding':'Not monitored:'} ${p.quantity} ${p.symbol}${on&&!d.authenticated?' · stop not checked until you log in':''}`:on?`Watching ${d.config.symbol}, no position`:'Not in STRATEGY'});
  }
  function momentum(d){
    if(!d.active)return card({href:'/momentum.html',name:'Nifty 500 Momentum',on:false,pill:'OFF',detail:'Not in STRATEGY'});
    const n=d.holdings.length;
    return card({href:'/momentum.html',name:'Nifty 500 Momentum',on:true,pill:'PAPER',equity:d.money.equity,start:d.money.initialCapital,
      detail:d.plan?.status==='PENDING'?`${d.plan.kind==='INITIAL'?'First purchases':'Rebalance'} ready for the next open${d.connected?'':' · log in first'}`:n?`Holding ${n} stocks`:'Waiting for the first ranking'});
  }
  async function refresh(){
    try{const [a,b]=await Promise.all([get('/api/status'),get('/api/momentum/status')]);
      // With one strategy running there is nothing to switch to.
      host.hidden=(a.strategies||[]).length<2;host.replaceChildren(ma(a),momentum(b));host.classList.remove('stale')}
    catch{host.classList.add('stale')}
  }
  refresh();setInterval(()=>{if(!document.hidden)refresh()},15000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh()});
})();
