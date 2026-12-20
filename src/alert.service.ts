import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createTransport, Transporter } from 'nodemailer';
import { Subscription } from 'rxjs';
import { LogEntry } from './domain';
import { StoreService } from './store.service';

const REPEAT_MS = 3600000, HOURLY_LIMIT = 30;

/**
 * Sends warnings, errors, trades and the daily summary to Telegram, and actual filled buy/sell
 * executions by email. Every channel is optional and a failed alert never disturbs trading.
 */
@Injectable()
export class AlertService implements OnModuleInit, OnModuleDestroy {
  private subscription?: Subscription;
  private readonly sent = new Map<string, number>();
  private recent: number[] = [];
  private queue: Promise<void> = Promise.resolve();
  private lastError?: string;
  private lastEmailError?: string;
  private mailer?: Transporter;
  constructor(private readonly store: StoreService) {}

  private get telegram() { const token = process.env.ALERT_TELEGRAM_TOKEN?.trim(), chat = process.env.ALERT_TELEGRAM_CHAT_ID?.trim(); return token && chat ? { token, chat } : undefined; }
  private get email() {
    const to = process.env.ALERT_EMAIL_TO?.trim(), user = process.env.ALERT_EMAIL_USER?.trim(), password = process.env.ALERT_EMAIL_APP_PASSWORD?.replace(/\s/g, '');
    return to && user && password ? { to, user, password } : undefined;
  }
  status() { return { configured: !!this.telegram || !!this.email, telegram: !!this.telegram, email: !!this.email, lastError: this.lastError, lastEmailError: this.lastEmailError }; }

  onModuleInit() {
    if (!this.telegram && !this.email) { this.store.log('INFO', 'alerts', 'Alerts are off: configure Telegram and/or email credentials to receive them'); return; }
    this.subscription = this.store.entries.subscribe(e => this.take(e));
    this.store.log('INFO', 'summary', `Trading app started; alerts are on (${[this.telegram && 'Telegram', this.email && 'email'].filter(Boolean).join(', ')})`);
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
    const emailTrade = isExecutedTrade(e);
    this.queue = this.queue.then(async () => {
      await Promise.all([this.telegram ? this.sendTelegram(text) : Promise.resolve(), this.email && emailTrade ? this.sendEmail(e) : Promise.resolve()]);
    });
  }
  private async sendTelegram(text: string) {
    const target = this.telegram; if (!target) return;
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

  private async sendEmail(entry: LogEntry) {
    const target = this.email; if (!target) return;
    this.mailer ??= createTransport({
      host: process.env.ALERT_EMAIL_SMTP_HOST?.trim() || 'smtp.gmail.com',
      port: Number(process.env.ALERT_EMAIL_SMTP_PORT || 465),
      secure: (process.env.ALERT_EMAIL_SMTP_PORT || '465') === '465',
      auth: { user: target.user, pass: target.password },
    });
    for (let i = 0; i < 3; i++) {
      try {
        await this.mailer.sendMail({
          from: process.env.ALERT_EMAIL_FROM?.trim() || target.user,
          to: target.to,
          subject: emailSubject(entry),
          text: [`Time: ${entry.time}`, `Mode: ${entry.mode}`, `Strategy: ${entry.category === 'momentum' ? 'NIFTY500_MOMENTUM' : 'MA_TREND'}`, '', entry.message].join('\n'),
        });
        this.lastEmailError = undefined; return;
      } catch { this.lastEmailError = 'Email cannot be delivered'; }
      if (i < 2) await new Promise(resolve => setTimeout(resolve, 2000 * 4 ** i));
    }
    // Never print credentials or the transport error, which can contain SMTP authentication data.
    console.error(`Email alert not delivered: ${this.lastEmailError}`);
  }
}

export function isExecutedTrade(e: Pick<LogEntry, 'level' | 'category' | 'message'>) {
  if (e.level !== 'TRADE') return false;
  return /^PAPER (BUY|SELL) \S+ FILLED\b/.test(e.message)
    || /^(BOUGHT|SOLD|Sold)\b/.test(e.message)
    || (e.category === 'roll' && /^ROLLED\b/.test(e.message));
}

function emailSubject(e: LogEntry) {
  const match = e.message.match(/^PAPER (BUY|SELL) (\S+)/) || e.message.match(/^(BOUGHT|SOLD|Sold)\s+(?:\d+(?:\.\d+)?\s+)?(\S+)/);
  const action = match?.[1]?.toUpperCase().replace('BOUGHT', 'BUY').replace('SOLD', 'SELL') || (e.category === 'roll' ? 'ROLL' : 'TRADE');
  return `[Upstox ${e.mode}] ${action}${match?.[2] ? ` ${match[2]}` : ''}`;
}
