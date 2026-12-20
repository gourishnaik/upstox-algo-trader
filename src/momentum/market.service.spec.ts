import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { MomentumMarketService } from './market.service';

describe('NSE corporate actions download', () => {
  const rows = Array.from({ length: 600 }, (_, i) => ({ symbol: `S${i}`, isin: `INE${i}`, series: 'EQ', exDate: '07-Sep-2026', subject: 'Dividend - Rs 2 Per Share', faceVal: '10' }));
  const reset = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ERR_HTTP2_STREAM_ERROR' } });
  const cookieOf = (init?: RequestInit) => (init?.headers as Record<string, string>)?.Cookie;
  let dir: string, calls: { url: string; cookie?: string }[];
  const service = () => new MomentumMarketService({ dataDir: dir, log: jest.fn() } as any, {} as any);
  const network = (api: (cookie?: string) => Response) => jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input), cookie = cookieOf(init); calls.push({ url, cookie });
    return url.includes('/api/') ? api(cookie) : new Response('<html>', { headers: { 'Set-Cookie': 'nsit=abc; Path=/' } });
  });
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'market-')); calls = []; });
  afterEach(() => { jest.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

  it('works where NSE resets requests with cookies', async () => {
    network(cookie => { if (cookie) throw reset(); return Response.json(rows); });
    expect((await service().actions()).rows).toHaveLength(600);
    expect(calls).toHaveLength(1); expect(calls[0].cookie).toBeUndefined();
    expect(existsSync(join(dir, 'momentum', 'corporate-actions.json'))).toBe(true);
  });

  it('sends the cookies of a page visit when NSE refuses without them', async () => {
    network(cookie => (cookie === 'nsit=abc' ? Response.json(rows) : new Response('', { status: 403 })));
    expect((await service().actions()).rows).toHaveLength(600);
    expect(calls.map(c => c.cookie)).toEqual([undefined, undefined, 'nsit=abc']);
  });

  it('names the network error of both attempts', async () => {
    network(() => { throw reset(); });
    await expect(service().actions()).rejects.toThrow('fetch failed (ERR_HTTP2_STREAM_ERROR); with cookies: fetch failed (ERR_HTTP2_STREAM_ERROR)');
  });

  it('does not accept a short list', async () => {
    network(() => Response.json(rows.slice(0, 10)));
    await expect(service().actions()).rejects.toThrow('only 10 announcements');
  });
});
