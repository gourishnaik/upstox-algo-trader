import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Subscription } from 'rxjs';
import { LogEntry } from './domain';
import { StoreService } from './store.service';

const REPEAT_MS = 3600000, HOURLY_LIMIT = 30;

/**
 * Sends warnings, errors, trades and the daily summary to a Telegram chat. Off until both
 * ALERT_TELEGRAM_TOKEN and ALERT_TELEGRAM_CHAT_ID are set. A failed alert never disturbs trading.
 */
@Injectable()
export class AlertService implements OnModuleInit, OnModuleDestroy {
  private subscription?: Subscription;
  private readonly sent = new Map<string, number>();
  private recent: number[] = [];
  private queue: Promise<void> = Promise.resolve();
  private lastError?: string;
  constructor(private readonly store: StoreService) {}

  private get target() { const token = process.env.ALERT_TELEGRAM_TOKEN?.trim(), chat = process.env.ALERT_TELEGRAM_CHAT_ID?.trim(); return token && chat ? { token, chat } : undefined; }
  status() { return { configured: !!this.target, lastError: this.lastError }; }

  onModuleInit() {
    if (!this.target) { this.store.log('INFO', 'alerts', 'Phone alerts are off: set ALERT_TELEGRAM_TOKEN and ALERT_TELEGRAM_CHAT_ID to receive them'); return; }
    this.subscription = this.store.entries.subscribe(e => this.take(e));
    this.store.log('INFO', 'summary', 'Trading app started; alerts are on');
  }
  onModuleDestroy() { this.subscription?.unsubscribe(); }

  private take(e: LogEntry) {
    if (!['WARN', 'ERROR', 'TRADE'].includes(e.level) && e.category !== 'summary') return;
    const now = Date.now();
    if (now - (this.sent.get(e.message) ?? 0) < REPEAT_MS) return;
    this.recent = this.recent.filter(at => at > now - 3600000);
    if (this.recent.length > HOURLY_LIMIT) return;
    for (const [message, at] of this.sent) if (now - at >= REPEAT_MS) this.sent.delete(message);
    this.sent.set(e.message, now); this.recent.push(now);
    const text = this.recent.length > HOURLY_LIMIT ? 'Too many alerts in an hour; see the dashboard for the rest' : `${e.level} [${e.mode} ${e.category}] ${e.message}`;
    this.queue = this.queue.then(() => this.send(text));
  }
  private async send(text: string) {
    const target = this.target; if (!target) return;
    for (let i = 0; i < 4; i++) {
      try {
        const r = await fetch(`https://api.telegram.org/bot${target.token}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: target.chat, text: text.slice(0, 3500) }), signal: AbortSignal.timeout(10000) });
        if (r.ok) { this.lastError = undefined; return; }
        this.lastError = `Telegram HTTP ${r.status}`;
        if (r.status < 500 && r.status !== 429) break;
      } catch { this.lastError = 'Telegram cannot be reached'; }
      if (i < 3) await new Promise(resolve => setTimeout(resolve, 2000 * 4 ** i));
    }
    // Not through the store: that would raise the next alert. The URL holds the token and is not printed.
    console.error(`Alert not delivered: ${this.lastError}`);
  }
}
