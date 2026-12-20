import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import express = require('express');
import { AddressInfo } from 'net';
import { request, Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { AlertService } from './alert.service';
import { authentication, dashboardPassword } from './auth';
import { BackupService } from './backup.service';
import { BacktestService } from './backtest.service';
import { StoreService } from './store.service';

const PASSWORD = 'correct horse battery';
let dir: string;
const env = { ...process.env };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'access-')); process.env = { ...env, DATA_DIR: dir, TRADING_MODE: 'PAPER', STRATEGY: 'NIFTY500_MOMENTUM', LOG_LEVEL: 'ERROR' }; for (const k of ['PAPER_INITIAL_BALANCE', 'BACKUP_DIR', 'ALERT_TELEGRAM_TOKEN', 'ALERT_TELEGRAM_CHAT_ID', 'ALERT_EMAIL_TO', 'ALERT_EMAIL_USER', 'ALERT_EMAIL_APP_PASSWORD', 'ALERT_EMAIL_SMTP_HOST', 'ALERT_EMAIL_SMTP_PORT']) delete process.env[k]; });
afterEach(() => { jest.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); process.env = env; });

describe('login', () => {
  let server: Server, base: string, clock: number;
  beforeEach(async () => {
    clock = Date.parse('2026-12-18T10:00:00Z');
    const app = express(); app.use(authentication(PASSWORD, () => clock)); app.use((req, res) => { res.send(`reached ${req.path}`); });
    await new Promise<void>(ready => { server = app.listen(0, '127.0.0.1', () => ready()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });
  const call = (path: string, init: RequestInit = {}) => fetch(base + path, { redirect: 'manual', ...init });
  const login = (password: string) => call('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password }) });
  const cookieOf = (r: Response) => r.headers.get('set-cookie')!.split(';')[0];

  it('serves nothing but the login page and the health check without a session', async () => {
    for (const path of ['/api/status', '/api/events', '/api/momentum/status', '/api/logs', '/api/broker/portfolio', '/API/status', '//api/status', '/api/health/../status']) expect([path, (await call(path)).status]).toEqual([path, path === '/API/status' || path === '//api/status' ? 303 : 401]);
    for (const path of ['/api/controls/exit-position', '/api/momentum/controls/resume', '/login.html', '/style.css']) expect((await call(path, { method: 'POST' })).status).not.toBe(200);
    for (const path of ['/', '/momentum.html', '/app.js', '/api/auth/login', '/api/auth/callback?code=a&state=b', '/login.html/../app.js']) { const r = await call(path); expect([path, r.status, r.headers.get('location')]).toEqual([path, 303, '/login.html']); }
    expect(await (await call('/api/health')).json()).toEqual({ ok: true });
    for (const path of ['/login.html', '/style.css', '/favicon.svg']) expect(await (await call(path)).text()).toBe(`reached ${path}`);
  });

  it('opens everything after the right password, with a cookie scripts cannot read', async () => {
    const r = await login(PASSWORD); expect(r.headers.get('set-cookie')).toMatch(/HttpOnly/i); expect(r.headers.get('set-cookie')).toMatch(/SameSite=Lax/i); expect(r.headers.get('set-cookie')).not.toContain(PASSWORD);
    const headers = { cookie: cookieOf(r) };
    // Upstox sends the browser back here: the session has to survive that.
    for (const path of ['/', '/api/status', '/api/auth/callback?code=a&state=b']) expect((await call(path, { headers })).status).toBe(200);
    expect((await call('/api/controls/exit-position', { method: 'POST', headers })).status).toBe(200);
    clock += 8 * 86400000; expect((await call('/api/status', { headers })).status).toBe(401);
  });

  it('refuses a wrong password and an altered cookie', async () => {
    const r = await login('wrong'); expect(r.headers.get('location')).toBe('/login.html?error=password'); expect(r.headers.get('set-cookie')).toBeNull();
    const [name, value] = cookieOf(await login(PASSWORD)).split('='), [expires, mac] = decodeURIComponent(value).split('.');
    for (const forged of [`${Number(expires) + 1}.${mac}`, `${expires}.`, expires, `${expires}.${'0'.repeat(64)}`, '']) expect((await call('/api/status', { headers: { cookie: `${name}=${forged}` } })).status).toBe(401);
  });

  it('refuses a button press coming from another site, even with a session', async () => {
    const cookie = cookieOf(await login(PASSWORD)), press = (origin: string) => call('/api/controls/exit-position', { method: 'POST', headers: { cookie, origin } });
    for (const origin of ['https://evil.example', 'http://127.0.0.1:1', 'null']) expect((await press(origin)).status).toBe(403);
    expect((await press(base)).status).toBe(200);
  });

  it('stops guessing after ten wrong passwords for 15 minutes', async () => {
    for (let i = 0; i < 10; i++) await login(`guess ${i}`);
    expect((await login(PASSWORD)).headers.get('location')).toBe('/login.html?error=wait');
    clock += 15 * 60000 + 1; expect((await login(PASSWORD)).headers.get('location')).toBe('/');
  });

  it('can go without a password only on this computer, and refuses a short one', () => {
    expect(dashboardPassword({})).toBe(''); expect(dashboardPassword({ DASHBOARD_PASSWORD: '', BIND_ADDRESS: '127.0.0.1' })).toBe('');
    for (const BIND_ADDRESS of ['0.0.0.0', '::', '192.168.1.5']) expect(() => dashboardPassword({ BIND_ADDRESS })).toThrow(/set DASHBOARD_PASSWORD/);
    expect(() => dashboardPassword({ DASHBOARD_PASSWORD: 'short' })).toThrow(/at least 12/);
    expect(dashboardPassword({ DASHBOARD_PASSWORD: PASSWORD })).toBe(PASSWORD);
  });
});

describe('without a password', () => {
  let server: Server, port: number;
  beforeEach(async () => { const app = express(); app.use(authentication('')); app.use((req, res) => { res.send(`reached ${req.path}`); }); await new Promise<void>(ready => { server = app.listen(0, '127.0.0.1', () => ready()); }); port = (server.address() as AddressInfo).port; });
  afterEach(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });
  // fetch does not allow another Host header.
  const call = (path: string, headers: Record<string, string> = {}, method = 'GET') => new Promise<{ status?: number; location?: string }>((resolve, reject) => { request({ host: '127.0.0.1', port, path, method, headers }, r => { r.resume(); resolve({ status: r.statusCode, location: r.headers.location }); }).on('error', reject).end(); });

  it('opens without a login on this computer, and skips the login page', async () => {
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) { for (const path of ['/', '/api/status', '/api/auth/callback?code=a']) expect((await call(path, { host })).status).toBe(200); expect((await call('/api/controls/exit-position', { host, origin: `http://${host}` }, 'POST')).status).toBe(200); }
    expect(await call('/login.html')).toEqual({ status: 303, location: '/' });
  });
  it('refuses other websites: their buttons, and their names pointed at this computer', async () => {
    for (const origin of ['https://evil.example', 'null']) expect((await call('/api/controls/exit-position', { origin }, 'POST')).status).toBe(403);
    for (const host of ['evil.example', `evil.example:${port}`, 'localhost.evil.example', '192.168.1.5:4300']) expect((await call('/api/status', { host, origin: `http://${host}` })).status).toBe(403);
  });
});

describe('alerts', () => {
  const flush = async () => { for (let i = 0; i < 400; i++) await Promise.resolve(); };
  const start = () => { Object.assign(process.env, { ALERT_TELEGRAM_TOKEN: '123:secret', ALERT_TELEGRAM_CHAT_ID: '42' }); const store = new StoreService(), alerts = new AlertService(store); alerts.onModuleInit(); return { store, alerts }; };
  const texts = (send: jest.SpyInstance) => send.mock.calls.map(c => JSON.parse(c[1].body).text as string);

  it('sends warnings, errors and trades, once an hour for the same message, and not routine lines', async () => {
    const send = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('{}')), { store } = start(); await flush(); send.mockClear();
    store.log('INFO', 'ranking', 'routine'); store.log('ERROR', 'data', 'broken'); store.log('ERROR', 'data', 'broken'); store.log('TRADE', 'momentum', 'bought'); store.log('INFO', 'summary', 'day closed'); await flush();
    expect(texts(send)).toEqual(['ERROR [PAPER data] broken', 'TRADE [PAPER momentum] bought', 'INFO [PAPER summary] day closed']);
  });
  it('sends at most 31 messages an hour', async () => {
    const send = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('{}')), { store } = start(); for (let i = 0; i < 100; i++) store.log('ERROR', 'x', `problem ${i}`); await new Promise(r => setTimeout(r, 50));
    expect(send).toHaveBeenCalledTimes(31); expect(texts(send).at(-1)).toMatch(/Too many alerts/);
  });
  it('never prints the token and never disturbs the app when Telegram refuses', async () => {
    const printed = jest.spyOn(console, 'error').mockImplementation(() => undefined); jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('{}', { status: 401 }));
    const { store, alerts } = start(); store.log('ERROR', 'x', 'problem'); await flush();
    expect(alerts.status()).toMatchObject({ configured: true, telegram: true, email: false, lastError: 'Telegram HTTP 401' }); expect(JSON.stringify(printed.mock.calls)).not.toContain('secret'); expect(JSON.stringify(store.get())).not.toContain('secret');
  });
  it('stays off until it is configured', () => { const send = jest.spyOn(global, 'fetch'), store = new StoreService(), alerts = new AlertService(store); alerts.onModuleInit(); store.log('ERROR', 'x', 'y'); expect(send).not.toHaveBeenCalled(); expect(alerts.status().configured).toBe(false); });
});

describe('backups', () => {
  const momentum = () => join(dir, 'momentum-state.json'), copy = (day: string, name: string) => join(dir, 'backups', day, name);
  it('copies both portfolios into a folder per day, without the Upstox session', () => {
    const store = new StoreService(); store.update(s => { s.accessToken = 'secret-token'; s.oauthState = 'secret-state'; }); writeFileSync(momentum(), '{"cash":1}');
    const backup = new BackupService(store); backup.run(new Date('2026-12-18T10:00:00+05:30')); writeFileSync(momentum(), '{"cash":2}'); backup.run(new Date('2026-12-19T10:00:00+05:30'));
    expect([readFileSync(copy('2026-12-18', 'momentum-state.json'), 'utf8'), readFileSync(copy('2026-12-19', 'momentum-state.json'), 'utf8')]).toEqual(['{"cash":1}', '{"cash":2}']);
    expect(JSON.parse(readFileSync(copy('2026-12-18', 'state.json'), 'utf8')).books).toBeDefined(); expect(readFileSync(copy('2026-12-18', 'state.json'), 'utf8')).not.toContain('secret');
    expect(store.get().accessToken).toBe('secret-token');
  });
  it('keeps the last good copy when the file is damaged, and reports it', () => {
    const store = new StoreService(), backup = new BackupService(store), now = new Date('2026-12-18T10:00:00+05:30'); writeFileSync(momentum(), '{"cash":1}'); backup.run(now); writeFileSync(momentum(), '{"cash":'); backup.run(new Date(now.getTime() + 1000));
    expect(readFileSync(copy('2026-12-18', 'momentum-state.json'), 'utf8')).toBe('{"cash":1}'); expect(backup.status().error).toBeDefined(); expect(store.get().logs[0]).toMatchObject({ level: 'ERROR', category: 'backup' });
  });
  it('keeps 90 days', () => {
    const store = new StoreService(), backup = new BackupService(store); writeFileSync(momentum(), '{}');
    for (let i = 0; i < 95; i++) backup.run(new Date(Date.parse('2026-01-01T10:00:00+05:30') + i * 86400000));
    expect(existsSync(copy('2026-01-05', 'momentum-state.json'))).toBe(false); expect(existsSync(copy('2026-01-06', 'momentum-state.json'))).toBe(true);
  });
});

it('runs without any MA trend setting while that strategy is off', () => {
  const store = new StoreService(); expect(store.book().portfolio.cash).toBe(0);
  expect(new BacktestService(store).status()).toMatchObject({ running: false, current: undefined });
});
