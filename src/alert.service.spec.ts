import * as nodemailer from 'nodemailer';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AlertService, isExecutedTrade } from './alert.service';
import { StoreService } from './store.service';

describe('email trade alerts', () => {
  const env = { ...process.env };
  beforeEach(() => { process.env = { ...env, DATA_DIR: mkdtempSync(join(tmpdir(), 'email-alert-')), STRATEGY: 'NIFTY500_MOMENTUM', TRADING_MODE: 'PAPER', LOG_LEVEL: 'ERROR' }; for (const key of ['ALERT_TELEGRAM_TOKEN', 'ALERT_TELEGRAM_CHAT_ID']) delete process.env[key]; });
  afterAll(() => { process.env = env; });

  it('recognises executions but not plans, skips or non-trade messages', () => {
    const entry = (message: string, level: any = 'TRADE', category = 'momentum') => ({ message, level, category });
    expect(isExecutedTrade(entry('PAPER BUY INFY FILLED 2 @ 1000.00, charges 20.00. New in top 10'))).toBe(true);
    expect(isExecutedTrade(entry('PAPER SELL INFY FILLED 2 @ 1100.00, charges 20.00. Out of top 10'))).toBe(true);
    expect(isExecutedTrade(entry('PAPER BUY INFY SKIPPED. No quote'))).toBe(false);
    expect(isExecutedTrade(entry('Initial deployment planned: INFY'))).toBe(false);
    expect(isExecutedTrade(entry('problem', 'ERROR'))).toBe(false);
  });

  it('emails the configured recipient for a filled trade only', async () => {
    Object.assign(process.env, { ALERT_EMAIL_TO: 'gourishpnaik@gmail.com', ALERT_EMAIL_USER: 'sender@gmail.com', ALERT_EMAIL_APP_PASSWORD: 'app-password' });
    const sendMail = jest.fn().mockResolvedValue({ messageId: '1' });
    jest.spyOn(nodemailer, 'createTransport').mockReturnValue({ sendMail } as any);
    const store = new StoreService(), alerts = new AlertService(store); alerts.onModuleInit();
    store.log('TRADE', 'momentum', 'Initial deployment planned: INFY');
    store.log('TRADE', 'momentum', 'PAPER BUY INFY FILLED 2 @ 1000.00, charges 20.00. New in top 10');
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0][0]).toMatchObject({ to: 'gourishpnaik@gmail.com', subject: '[Upstox PAPER] BUY INFY' });
    expect(JSON.stringify(sendMail.mock.calls[0][0])).not.toContain('app-password');
    alerts.onModuleDestroy();
  });
});
