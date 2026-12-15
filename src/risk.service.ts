import { Injectable } from '@nestjs/common';
import { loadConfig } from './config';
import { istDate, monthOf } from './core/calendar';
import { riskGate, RiskGate } from './core/strategy-core';
import { Position } from './domain';
import { StoreService } from './store.service';

export const isManaged = (p: Position) => p.status === 'OPEN' && p.strategy !== undefined;

/**
 * Strategy equity and risk limits. Equity = strategy cash + open position at the latest price.
 * Daily loss is measured from the equity at the start of the IST day; monthly drawdown from the
 * highest equity of the calendar month. Breaching either blocks new buys; exits always run.
 */
@Injectable()
export class RiskService {
  constructor(private store: StoreService) {}

  openPosition() { return this.store.book().positions.find(isManaged); }

  equity() {
    const book = this.store.book(), p = this.openPosition();
    return book.portfolio.cash + (p ? p.quantity * (p.lastPrice || p.entryPrice) : 0);
  }

  /** Rolls the daily and monthly references forward and records peak equity. */
  track(now = new Date()) {
    const date = istDate(now), month = monthOf(date), equity = this.equity();
    const book = this.store.book(), p = book.portfolio;
    const newDay = p.equityDate !== date, newMonth = p.equityMonth !== month;
    if (newDay || newMonth || p.lastEquity !== equity) {
      this.store.updateBook(b => {
        const q = b.portfolio;
        if (newDay) { q.dayStartEquity = q.lastEquity ?? equity; q.equityDate = date; }
        if (newMonth) { q.monthPeakEquity = q.lastEquity ?? equity; q.equityMonth = month; }
        q.lastEquity = equity;
        q.peakEquity = Math.max(q.peakEquity, equity);
        q.monthPeakEquity = Math.max(q.monthPeakEquity, equity);
      });
      if (newDay) this.store.log('INFO', 'risk', `New session ${date}: day-start equity ${book.portfolio.dayStartEquity.toFixed(2)}, month peak ${book.portfolio.monthPeakEquity.toFixed(2)}`);
    }
    return equity;
  }

  gate(): RiskGate {
    const p = this.store.book().portfolio, equity = this.equity();
    return riskGate({ equity, dayStartEquity: p.dayStartEquity, monthPeakEquity: p.monthPeakEquity, emergencyStop: p.emergencyStop, emergencyReason: p.emergencyReason, cfg: loadConfig() });
  }

  setEmergencyStop(on: boolean, reason?: string) {
    this.store.updateBook(b => {
      b.portfolio.emergencyStop = on;
      if (on) { b.portfolio.emergencyReason = reason || 'Emergency stop'; b.portfolio.emergencyAt = new Date().toISOString(); }
      else { delete b.portfolio.emergencyReason; delete b.portfolio.emergencyAt; }
    });
    this.store.log(on ? 'WARN' : 'INFO', 'risk', on ? `EMERGENCY STOP activated: ${reason || 'no reason given'}. New purchases are blocked; protective exits keep running.` : 'Emergency stop cleared; new purchases allowed again (subject to risk limits)');
  }
}
