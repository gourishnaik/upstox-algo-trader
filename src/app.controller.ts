import { BadRequestException, Body, Controller, Get, MessageEvent, Post, Query, Redirect, Sse } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { Observable, auditTime, catchError, from, interval, map, merge, of, share, startWith, switchMap, timer } from 'rxjs';
import { describeConfig, loadConfig } from './config';
import { istDate } from './core/calendar';
import { estimateCharges } from './core/charges';
import { LogLevel } from './domain';
import { MarketDataService } from './market-data.service';
import { activeStrategies } from './momentum/momentum.config';
import { RiskService } from './risk.service';
import { StoreService } from './store.service';
import { StrategyService } from './strategy.service';
import { UpstoxService } from './upstox.service';
import { BacktestService } from './backtest.service';

@Controller('api')
export class AppController {
  /** Broker portfolio polled every 30 s while any dashboard is open, shared across open tabs. */
  private readonly portfolio$: Observable<MessageEvent>;
  constructor(private store: StoreService, private upstox: UpstoxService, private marketData: MarketDataService, private risk: RiskService, private strategy: StrategyService, private backtests: BacktestService) {
    this.portfolio$ = timer(0, 30000).pipe(
      switchMap(() => from(this.portfolio()).pipe(catchError(error => of({ holdings: [], mutualFunds: [], errors: [(error as Error).message], updatedAt: new Date().toISOString() })))),
      map(data => ({ type: 'portfolio', data })), share());
  }

  /** Live dashboard stream: status on every engine change (max 2/s) and every 15 s; portfolio every 30 s. */
  @Sse('events') events(): Observable<MessageEvent> {
    const status$ = merge(this.store.changes.pipe(auditTime(500)), interval(15000)).pipe(startWith(undefined), map(() => ({ type: 'status', data: this.status() })));
    return merge(status$, this.portfolio$);
  }

  @Get('status') status() {
    const cfg = loadConfig(), s = this.store.get(), book = this.store.book(), key = this.marketData.etfKey();
    const position = this.risk.openPosition();
    const etfQuote = s.quotes?.[key], indexQuote = s.quotes?.[this.marketData.indexKey()];
    const gate = this.risk.gate();
    const blockers = etfQuote && indexQuote ? this.strategy.entryBlockers(new Date(), etfQuote.price, indexQuote.price, etfQuote) : ['No market quote yet'];
    // What selling the whole position at the last price would leave after slippage and all charges.
    let exitEstimate: { fill: number; slippage: number; sellCharges: number; netPnl: number } | undefined;
    if (position) {
      const last = position.lastPrice || position.entryPrice, q = position.quantity;
      const fill = last * (1 - cfg.slippagePct), sellCharges = estimateCharges('SELL', fill, q, cfg.charges).total;
      exitEstimate = { fill, slippage: (last - fill) * q, sellCharges, netPnl: (fill - position.entryPrice) * q - position.entryCharges - sellCharges };
    }
    return {
      strategies: activeStrategies(),
      mode: cfg.mode, liveConfirmed: cfg.liveConfirmed, authenticated: !!this.upstox.token(), autoStart: process.env.AUTO_START === 'true',
      config: {
        summary: describeConfig(cfg), symbol: cfg.symbol, instrumentKey: key, indexInstrumentKey: this.marketData.indexKey(), indexSelf: cfg.indexSelf, exchange: cfg.exchange, contract: s.contract,
        entryMode: cfg.entryMode, profitTargetEnabled: cfg.profitTargetEnabled, emaFast: cfg.emaFast, emaSlow: cfg.emaSlow, emaTrend: cfg.emaTrend,
        stopLossPct: cfg.stopLossPct * 100, profitTargetPct: cfg.profitTargetPct * 100, trailingEnabled: cfg.trailingEnabled,
        trailingActivationPct: cfg.trailingActivationPct * 100, trailingDistancePct: cfg.trailingDistancePct * 100,
        maxHoldingDays: cfg.maxHoldingDays, reentryCooldownDays: cfg.reentryCooldownDays, maxAllocationPct: cfg.maxAllocationPct * 100,
        maxRiskPerTradePct: cfg.maxRiskPerTradePct * 100, maxDailyLossPct: cfg.maxDailyLossPct * 100, maxMonthlyDrawdownPct: cfg.maxMonthlyDrawdownPct * 100,
        exitOnDailyLossLimit: cfg.exitOnDailyLossLimit, exitOnMonthlyDrawdownLimit: cfg.exitOnMonthlyDrawdownLimit,
        brokerStopEnabled: cfg.brokerStopEnabled, brokerStopBufferPct: cfg.brokerStopBufferPct * 100,
        adxMin: cfg.adxMin, adxPeriod: cfg.adxPeriod, atrPeriod: cfg.atrPeriod, atrStopMultiplier: cfg.atrStopMultiplier, atrTrailingMultiplier: cfg.atrTrailingMultiplier,
        buyWindow: `${cfg.buyWindowStart}–${cfg.buyWindowEnd} IST`, indicatorExitTime: cfg.indicatorExitTime,
      },
      market: { etf: etfQuote, index: indexQuote, today: istDate(), signalFresh: this.marketData.signalFresh() },
      monitoring: { ...this.strategy.health(), protection: position ? this.strategy.protectionText() : undefined },
      signal: s.signal, signalUpdatedAt: s.signalUpdatedAt,
      equity: this.risk.equity(), gate, entryBlockers: blockers,
      portfolio: book.portfolio, position, exitEstimate,
      closedPositions: book.positions.filter(p => p.status === 'CLOSED').slice(0, 50),
      orders: book.orders.slice(0, 100),
      logs: s.logs.slice(0, 200),
    };
  }

  @Get('logs') logs(@Query('level') level?: string, @Query('category') category?: string, @Query('date') date?: string, @Query('limit') limit = '500') {
    const max = Math.min(5000, Math.max(1, Number(limit) || 500));
    const day = date || new Date().toISOString().slice(0, 10);
    const file = join(this.store.dataDir, 'logs', `${day}.jsonl`);
    const rows = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    return rows.filter(r => (!level || r.level === (level.toUpperCase() as LogLevel)) && (!category || r.category === category)).slice(-max).reverse();
  }

  /** Backtest of the strategy as configured now (re-run by the engine when settings change). */
  @Get('backtest/latest') backtest() {
    const { current, running, error } = this.backtests.status();
    if (!current) return { available: false, running, error, symbol: loadConfig().symbol };
    const r = current.result;
    // The comparison report is written by `npm run backtest:compare`; only link it when it is for this symbol.
    const compareFile = join(this.store.dataDir, 'reports', 'compare.json');
    let compareAvailable = false;
    try { compareAvailable = existsSync(compareFile) && JSON.parse(readFileSync(compareFile, 'utf8')).symbol === current.symbol; } catch { /* no link */ }
    return {
      available: true, generatedAt: current.generatedAt, symbol: current.symbol, summary: current.summary, capital: current.capital, lotSize: current.lotSize, source: current.source,
      metrics: r.metrics, options: r.options, trades: r.trades, adjustedBars: r.adjustedBars, rolls: r.rolls, rollCosts: r.rollCosts, indexSelf: r.config.indexSelf, compareAvailable,
    };
  }

  /** Data for /report.html: run `npm run backtest:compare` to refresh it. */
  @Get('backtest/compare') compare() {
    const file = join(this.store.dataDir, 'reports', 'compare.json');
    if (!existsSync(file)) throw new BadRequestException('No comparison report yet. Run: npm run backtest:compare');
    return JSON.parse(readFileSync(file, 'utf8'));
  }

  @Get('auth/login') @Redirect() login() {
    const state = randomBytes(24).toString('hex');
    this.store.update(s => { s.oauthState = state; });
    return { url: this.upstox.authUrl(state) };
  }
  @Get('auth/callback') @Redirect('/') async callback(@Query('code') code: string, @Query('state') state: string) {
    if (!code || state !== this.store.get().oauthState) throw new BadRequestException('Invalid OAuth callback state');
    await this.upstox.exchangeCode(code);
    this.store.log('INFO', 'auth', 'Upstox authentication completed');
    return { url: '/' };
  }

  /**
   * Blocks new purchases until resumed; protective exits keep running. With `flatten` it is an
   * emergency exit: the open position is also sold at market now (broker stop cancelled first).
   */
  @Post('controls/emergency-stop') async emergencyStop(@Body() body: { reason?: string; flatten?: boolean }) {
    this.risk.setEmergencyStop(true, body?.reason || 'Stopped from dashboard');
    if (body?.flatten && this.risk.openPosition()) await this.strategy.manualExit('EMERGENCY_EXIT');
    return this.status();
  }
  @Post('controls/resume') resume() { this.risk.setEmergencyStop(false); return this.status(); }
  @Post('controls/exit-position') async exitPosition() { await this.strategy.manualExit(); return this.status(); }
  /** PAPER only: buy now without a signal, to test the order and position flow. */
  @Post('controls/paper-buy') async paperBuy() {
    try { await this.strategy.manualPaperEntry(); }
    catch (error) { throw new BadRequestException((error as Error).message); }
    return this.status();
  }

  @Get('broker/reconcile') async reconcile() {
    const [holdings, orders, funds] = await Promise.all([this.upstox.holdings(), this.upstox.orders(), this.upstox.funds()]);
    return { holdings, orders, funds };
  }
  @Get('broker/portfolio') async portfolio() {
    const [equityResult, mfResult] = await Promise.allSettled([this.upstox.holdings(), this.upstox.mutualFundHoldings()]);
    const errors: string[] = [];
    if (equityResult.status === 'rejected') errors.push(`Equity holdings: ${equityResult.reason?.message || 'unavailable'}`);
    if (mfResult.status === 'rejected') errors.push(`Mutual funds: ${mfResult.reason?.message || 'unavailable'}`);
    const equity = equityResult.status === 'fulfilled' && Array.isArray(equityResult.value) ? equityResult.value : [];
    const mutualFunds = mfResult.status === 'fulfilled' && Array.isArray(mfResult.value) ? mfResult.value : [];
    return {
      holdings: equity.map((x: any) => ({ symbol: x.trading_symbol || x.tradingsymbol, company: x.company_name, quantity: Number(x.quantity || 0), averagePrice: Number(x.average_price || 0), lastPrice: Number(x.last_price || 0), pnl: Number(x.pnl || 0), dayChangePercent: Number(x.day_change_percentage || 0), value: Number(x.quantity || 0) * Number(x.last_price || 0) })),
      mutualFunds: mutualFunds.map((x: any) => ({ fund: x.fund, quantity: Number(x.quantity || 0), averagePrice: Number(x.average_price || 0), lastPrice: Number(x.last_price || 0), lastPriceDate: x.last_price_date, pnl: Number(x.pnl || 0), value: Number(x.quantity || 0) * Number(x.last_price || 0) })),
      errors, updatedAt: new Date().toISOString(),
    };
  }
}
