import { createHmac, scryptSync, timingSafeEqual } from 'crypto';
import { NextFunction, Request, Response, Router, urlencoded } from 'express';
import { ConfigError } from './config';

/**
 * Access to the dashboard and the API. With DASHBOARD_PASSWORD: a signed HttpOnly cookie, and nothing
 * is served without it except the login page and a bare health check. Without it there is no login, and
 * the app answers only to this computer. Buttons pressed by other websites are refused either way.
 */
const COOKIE = 'trader_session', SESSION_MS = 7 * 86400000, WINDOW_MS = 15 * 60000, MAX_FAILURES = 10, MIN_LENGTH = 12;
const LOCAL = ['localhost', '127.0.0.1', '[::1]', '::1'];
const OPEN_FILES = ['/login.html', '/style.css', '/favicon.svg'];

export function dashboardPassword(env: Record<string, string | undefined> = process.env) {
  const password = env.DASHBOARD_PASSWORD?.trim() || '', address = env.BIND_ADDRESS?.trim() || '127.0.0.1';
  if (!password && !LOCAL.includes(address)) throw new ConfigError(`BIND_ADDRESS=${address} opens the dashboard to the network: set DASHBOARD_PASSWORD, or use BIND_ADDRESS=127.0.0.1`);
  if (password && password.length < MIN_LENGTH) throw new ConfigError(`DASHBOARD_PASSWORD needs at least ${MIN_LENGTH} characters, or leave it empty for no login`);
  return password;
}

export function authentication(password: string, now: () => number = Date.now) {
  // Derived from the password: sessions survive a restart and end when the password changes.
  const key = scryptSync(password, 'upstox-algo-trader dashboard session', 32), sign = (text: string) => createHmac('sha256', key).update(text).digest('hex');
  const same = (a: string, b: string) => timingSafeEqual(Buffer.from(sign(a)), Buffer.from(sign(b)));
  let failures: number[] = [];
  const valid = (req: Request) => {
    const cookie = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) || '', [expires, mac = ''] = cookie.split('.');
    return /^\d+$/.test(expires) && Number(expires) > now() && same(mac, sign(expires));
  };
  const cookie = (res: Response, value: string, maxAge: number) => res.cookie(COOKIE, value, { httpOnly: true, sameSite: 'lax', path: '/', maxAge });

  const router = Router();
  router.use((req, res, next) => { res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'same-origin'); next(); });
  router.get('/api/health', (_req, res) => { res.json({ ok: true }); });
  // A page on another site must not be able to press a button here.
  router.use((req, res, next) => {
    const origin = req.headers.origin;
    if (!['GET', 'HEAD'].includes(req.method) && origin && (() => { try { return new URL(origin).host !== req.headers.host; } catch { return true; } })()) { res.status(403).json({ message: 'Request from another site refused' }); return; }
    next();
  });
  if (!password) {
    // A website can point its own name at 127.0.0.1 and then read the answers: only this computer's names are served.
    router.use((req, res, next) => {
      const local = (() => { try { return LOCAL.includes(new URL(`http://${req.headers.host}`).hostname); } catch { return false; } })();
      if (!local) { res.status(403).json({ message: 'Without DASHBOARD_PASSWORD the dashboard is only available at localhost' }); return; }
      if (req.path === '/login.html' || req.path.startsWith('/api/session')) { res.redirect(303, '/'); return; }
      res.setHeader('Cache-Control', 'no-store'); next();
    });
    return router;
  }
  router.post('/api/session', urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
    failures = failures.filter(at => at > now() - WINDOW_MS);
    if (failures.length >= MAX_FAILURES) { res.redirect(303, '/login.html?error=wait'); return; }
    if (!same(String(req.body?.password ?? ''), password)) { failures.push(now()); res.redirect(303, '/login.html?error=password'); return; }
    const expires = String(now() + SESSION_MS); cookie(res, `${expires}.${sign(expires)}`, SESSION_MS); res.redirect(303, '/');
  });
  router.post('/api/session/end', (_req, res) => { cookie(res, '', 0); res.redirect(303, '/login.html'); });
  router.use((req: Request, res: Response, next: NextFunction) => {
    if (valid(req)) { res.setHeader('Cache-Control', 'no-store'); next(); return; }
    if (['GET', 'HEAD'].includes(req.method) && OPEN_FILES.includes(req.path)) { next(); return; }
    if (req.path.startsWith('/api/') && !req.path.startsWith('/api/auth/')) { res.status(401).json({ message: 'Login needed' }); return; }
    res.redirect(303, '/login.html');
  });
  return router;
}
