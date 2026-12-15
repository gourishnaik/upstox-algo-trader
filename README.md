# Upstox MA Trend Trader

NestJS app that trades a **conservative EMA trend-following strategy** on an NSE ETF
(default **NIFTYBEES**) through Upstox. It has three modes: historical **backtest**, **paper**
trading on live market data, and **live** trading (off by default). Positions, orders, stop
levels and logs are persisted, so a restart resumes exactly where it stopped.

> This is trading software, not a promise of returns. Read the backtest section before using
> real money: with small capital, fixed per-order charges outweigh this strategy's edge.

## Strategy

All parameters come from environment variables (see `.env.example`). Defaults:

| Rule | Default |
| --- | --- |
| Buy signal (completed daily candle) | EMA 20 crosses above EMA 50, ETF close > EMA 200, Nifty 50 > its EMA 200 |
| Execution | Next trading session, inside `BUY_WINDOW_START`–`BUY_WINDOW_END` (09:30–11:00 IST), only if EMA 20 > EMA 50 and the current ETF and Nifty prices are still above their EMA 200 |
| Position size | Smallest of: ≤ 25% of strategy equity (incl. charges), planned risk ≤ 0.5% of equity, available cash after a 1% buffer. Cash only: no leverage, margin or shorting |
| Initial stop | 2% below the **actual average fill price** |
| Profit target | 4% above the fill price (nominal 1:2 before costs) |
| Trailing stop | Activates when price reaches +2%; then 1.5% below the highest price since entry. The effective stop only moves up |
| Other exits | EMA 20 crosses below EMA 50 (completed candle, acted on from 09:20 next session), or 30 sessions held |
| Re-entry | A fresh signal dated after the exit, and 3 full trading days after the exit |
| Positions | One at a time, long only |
| Risk halts | Daily loss ≥ 1% of day-start equity, monthly drawdown ≥ 3% from the month's peak, emergency stop. They block new buys; with `EXIT_ON_DAILY_LOSS_LIMIT` / `EXIT_ON_MONTHLY_DRAWDOWN_LIMIT` they also sell |

Price exits (stop, trailing stop, target) are checked every `MONITOR_INTERVAL_SECONDS` (10 s)
throughout market hours, independently of the buy window. Exits are never blocked by risk
limits or the emergency stop.

Profits, losses and every charge flow into strategy cash, and the next position is sized from
the updated equity (compounding).

## Quick start (paper)

```bash
cp .env.example .env     # set UPSTOX_API_KEY / UPSTOX_API_SECRET, AUTO_START=true
npm install
npm test
npm run backtest         # downloads history, prints metrics, saves data/reports/
npm run start:dev        # dashboard: http://localhost:4300
```

Open <http://localhost:4300/api/auth/login> to connect Upstox. The Upstox session expires every
day at 03:30 IST, so reconnect each morning before 09:15. Without a session nothing is monitored.

With Docker:

```bash
docker compose up --build -d
docker compose logs -f trader
docker compose exec trader npm run backtest
```

## Modes

| Mode | How | Orders |
| --- | --- | --- |
| Backtest | `npm run backtest -- [--from 2016-01-01] [--to 2026-12-12] [--capital 100000] [--refresh] [--etf-csv f --index-csv f]` | none |
| Paper | `TRADING_MODE=PAPER` (default) | simulated at the live price ± `SLIPPAGE_PERCENT`, modelled charges |
| Live | `TRADING_MODE=LIVE` **and** `LIVE_TRADING_CONFIRMATION=I_UNDERSTAND_LIVE_ORDERS` | real Upstox delivery market orders |

Paper and live keep separate books (cash, positions, orders) in `data/state.json`, so
switching modes never mixes simulated and real trades. Capital: `PAPER_INITIAL_BALANCE` /
`LIVE_CAPITAL_LIMIT`; raising either later adds the difference as cash.

## Backtest

- Signals use only candles up to each day's close and are acted on at the next open:
  no look-ahead (covered by tests that truncate future data).
- Fills: entries at next open + slippage; stops and targets on an intraday path (open → low →
  high → close on up days, open → high → low → close on down days); overnight gaps through a
  level fill at the open; every order pays modelled Indian delivery charges (brokerage, STT,
  exchange, SEBI, stamp duty, DP, GST) and slippage.
- Historical NIFTYBEES bars contain freak opening-auction prints (opens 10–20% off on quiet
  days). Opens/highs/lows further than `MAX_TRACKING_DEVIATION_PERCENT` from the Nifty-implied
  price are replaced by it; the count is reported. Live trading applies the same check to ticks.
- Reports: net profit, CAGR, max drawdown, Sharpe, win rate, profit factor, expectancy,
  consecutive losses, exposure, charges, exit reasons, and the ETF's buy-and-hold for comparison.
  Saved as JSON + trades CSV under `data/reports/` and shown on the dashboard's Backtest tab.

### Results with the default parameters (NIFTYBEES, 2005-01 → 2026-12)

| Capital | Net | CAGR | Max DD | Trades | Win rate | Profit factor | Charges |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ₹1,00,000 | −2.0% | −0.09% | 4.5% | 31 | 55% | 0.75 | ₹2,373 |
| ₹10,000 | −21.8% | −1.11% | 22.2% | 31 | 10% | 0.02 | ₹2,210 |

The rules are very selective (about 1.4 trades a year, ~3% time in market). At ₹10,000 each
position is about ₹2,500, so the fixed ₹20 brokerage per order plus the DP charge on each sell
costs about 2.8% per round trip, more than half the 4% target. Over the same period, holding
NIFTYBEES returned 12.7% CAGR with a 60% max drawdown.

### Trend profile (the values in `.env.example`)

The code defaults above are the original specification. `.env.example` ships a different
profile, chosen by a parameter sweep (`npm run backtest:sweep`) ranked on 2005–2015 only and
then checked on 2016–2026:

```
ENTRY_MODE=TREND                 # buy whenever EMA20 > EMA50 and both trend filters hold
STOP_LOSS_PERCENT=3
PROFIT_TARGET_ENABLED=false      # let winners run
TRAILING_ACTIVATION_PERCENT=5
TRAILING_SL_PERCENT=12
MAX_HOLDING_DAYS=250
MAX_POSITION_ALLOCATION_PERCENT=100
MAX_RISK_PER_TRADE_PERCENT=3
MAX_DAILY_LOSS_PERCENT=5
EXIT_ON_DAILY_LOSS_LIMIT=true     # sell, not only stop buying
MAX_MONTHLY_DRAWDOWN_PERCENT=10
EXIT_ON_MONTHLY_DRAWDOWN_LIMIT=true
```

| Period | Capital | CAGR | Max DD | Sharpe | Buy & hold CAGR / DD |
| --- | --- | --- | --- | --- | --- |
| 2005–2026 (full) | ₹10,000 | 9.49% | 22.8% | 0.81 | 12.72% / 59.7% |
| 2005–2015 (in-sample) | ₹10,000 | 8.25% | 22.8% | 0.63 | 12.84% / 59.7% |
| 2016–2026 (out-of-sample) | ₹10,000 | 10.21% | 19.3% | 1.09 | 12.59% / 36.3% |
| 2005–2026 (full) | ₹1,00,000 | 10.32% | 20.2% | 0.88 | 12.72% / 59.7% |
| 2016–2026 (out-of-sample) | ₹1,00,000 | 11.05% | 18.0% | 1.17 | — |

It earns less than holding the ETF but with about a third of its drawdown.
`npm run backtest:compare` writes `data/reports/compare.json`, shown at `/report.html`
together with the alternatives below.

### Safety alternatives (₹10,000, each changes one setting)

| Setting | CAGR | Max DD | Worst day | 2016–26 CAGR / DD |
| --- | --- | --- | --- | --- |
| Profile above | 9.49% | 22.8% | −5.9% | 10.21% / 19.3% |
| Position 75% of capital | 7.10% | 20.1% | −5.4% | 7.51% / 15.8% |
| Position 50% of capital | 4.57% | 17.2% | −5.4% | 4.59% / 12.1% |
| Position 25% of capital | 1.40% | 13.2% | −3.5% | 1.52% / 8.3% |
| Trailing stop 10% / 15% | 9.00% / 9.43% | 23.0% / 22.9% | −5.9% | 9.95% / 10.21% |
| Loss limits only block buys | 9.98% | 27.5% | −11.7% | 10.21% / 19.3% |
| Sell at a 2% daily loss | −4.09% | 68.7% | −6.0% | 3.23% / 31.9% |

- Lower exposure cuts drawdown less than it cuts return: idle cash earns nothing here, and at
  ₹10,000 the fixed ₹20 brokerage and DP charge weigh more on smaller positions.
- Selling on the loss limits costs about 0.5% a year but halves the worst day. A tight daily
  exit (1–2%) is harmful: a full position trips it on ordinary moves and churns the account.
- Overnight gaps through a stop happened twice in 2005–2026; the worst filled 0.7% below the
  stop (more with tighter daily exits). A stop cannot cap a gap loss; exposure can.
- The loss-limit levels were chosen on 2005–2015 and left 2016–2026 unchanged; nearby values
  (monthly 10–15%, daily 4–5%) behave alike, while monthly 8% or daily ≤ 2% are clearly worse.

### ADX filter and ATR stops (optional, off by default)

| Setting | Default | Effect |
| --- | --- | --- |
| `ADX_MIN` | 0 (off) | Buy only when ADX of the signal candle is at least this. |
| `ADX_PERIOD` | 14 | ADX period (Wilder). |
| `ATR_STOP_MULTIPLIER` | 0 (off) | Initial stop this many ATRs below the fill, instead of `STOP_LOSS_PERCENT`. Sizing uses the same distance. |
| `ATR_TRAILING_MULTIPLIER` | 0 (off) | Trailing stop this many ATRs below the high, instead of `TRAILING_SL_PERCENT`. ATR comes from the latest completed candle; the stop still only moves up. |
| `ATR_PERIOD` | 14 | ATR period (Wilder). |

ATR is taken as a fraction of the signal close, so it also applies when signals come from the
proxy series. Without enough history for ATR, the percentage stops apply.

GOLDPETAL research backtest (proxy COMEX gold x USD-INR, ₹1,29,889, whole 1 g lots, all costs,
monthly roll costs; 3,456 combinations ranked on 2004–2015, then checked on 2016–2026):

| Configuration | 2004–2015 CAGR / DD | 2016–2026 CAGR / DD | Full Sharpe |
| --- | --- | --- | --- |
| Current (2.5% risk, 5% stop, 12% trail) | 1.52% / 18.7% | 5.35% / 14.4% | 0.47 |
| `ADX_MIN=25`, `ATR_STOP_MULTIPLIER=3`, `ATR_TRAILING_MULTIPLIER=8` | 3.24% / 13.2% | 5.79% / 10.8% | 0.60 |
| The same with `MAX_RISK_PER_TRADE_PERCENT=1.5` | 2.43% / 9.6% | 4.11% / 6.8% | 0.65 |

About two trades a year, so the profit factors behind these numbers rest on few winners; the
combination was picked after the one-change-at-a-time results for both periods were seen.
Proxy data, not MCX contract history.

## Reliability

- **Restarts**: state is written atomically after every change. The open position keeps its
  entry, initial stop, target, highest price, trailing flag and effective stop.
- **Duplicate orders**: unique order tags (`MAT-B-YYMMDD-n`); the order is saved before it is
  sent; the broker order book is checked for the tag before sending and after any send error;
  a signal is marked used before its order goes out; a single-scheduler lock file.
- **Partial fills**: the unfilled rest is cancelled after `ORDER_FILL_TIMEOUT_SECONDS`; the
  filled part is booked and protected; a partly filled exit is retried. Late fills are booked by
  reconciliation exactly once (`bookedQuantity`).
- **Rejections / insufficient funds**: recorded with the broker's message; entries are sized on
  the lower of strategy cash and broker cash; a rejected buy is not retried for that signal;
  exits are retried up to `MAX_EXIT_ATTEMPTS_PER_DAY`, then an ERROR asks for manual action.
- **API failures**: GETs retry with backoff, every request has a timeout, and order placement
  is never blindly retried.
- **Stale or bad data**: the daily signal must come from the previous trading session; quotes
  older than `MAX_QUOTE_AGE_SECONDS` block buys; ETF prints that disagree with Nifty are ignored
  until confirmed.
- **Holidays**: the NSE holiday calendar is loaded from Upstox daily (weekends always skipped).
- **Reconciliation** (live): at start-up, before the open, while orders are working and after
  the close. It adopts orders sent before a crash, books a broker stop that fired while the app
  was away, and checks broker holdings against the book.

## Safety controls

| Risk | Control |
| --- | --- |
| App, network or price feed down while holding (live) | **Broker-side stop**: an Upstox GTT sell order rests at the broker, `BROKER_STOP_BUFFER_PERCENT` (0.5%) below the engine's stop, raised as the trailing stop rises (never lowered). The engine cancels it just before its own sell; if it has already fired, its sell is booked instead of selling twice. Placement failures are logged and retried every minute and never block the engine. |
| No usable price | After `DATA_OUTAGE_ALERT_SECONDS` (60 s) without a fresh, sane quote while holding, an ERROR log and a dashboard banner say what still protects the position. Being logged out of Upstox during market hours while holding is an ERROR too. |
| Losses on the open position | `EXIT_ON_DAILY_LOSS_LIMIT` / `EXIT_ON_MONTHLY_DRAWDOWN_LIMIT` sell at the price where equity reaches the limit; otherwise the limits only block new buys. |
| Overnight gaps | Modelled in the backtest (fills at the open) and reported as gap exits and the worst fill below a stop. No stop prevents them; position size is the control. |
| Something is wrong | **Emergency stop** on the dashboard blocks new buys and offers to sell the position now (emergency exit). The exit works without a fresh quote and ignores the daily exit-attempt cap. |

Check the broker stop on your first live trade: Upstox documents single-leg GTTs with an
`ENTRY` rule and `BELOW` trigger, but delivery sells may need your demat (eDIS/TPIN)
authorisation, and a GTT on shares bought the same day may be refused until they settle. The
dashboard's position card shows the GTT id and trigger, or the broker's error.

## Logs

Every decision is logged with a level and category: `startup`, `signal`, `entry`, `order`,
`trailing`, `exit`, `risk`, `reconcile`, `market-data`, `broker-stop`, `monitoring`,
`heartbeat` (every 15 min), `summary` (daily). `TRADE` lines mark buys, sells, trailing activation and signals.

- stdout: `docker compose logs -f trader`
- files: `data/logs/YYYY-MM-DD.jsonl` (one JSON object per line, UTC date)
- API: `GET /api/logs?level=TRADE&category=exit&date=2026-12-15&limit=200`
- dashboard: Activity tab, filterable by level

`LOG_LEVEL=DEBUG` adds more detail.

## Operator API

- `GET /api/status`: mode, signal, position and levels, entry blockers, risk, orders, logs
- `GET /api/events`: live dashboard stream (server-sent events)
- `GET /api/backtest/latest`: latest backtest report
- `POST /api/controls/emergency-stop` `{ "reason": "...", "flatten": false }`: block new buys
  (`flatten: true` is an emergency exit: cancel the broker stop and sell now). Also settable
  with `EMERGENCY_STOP=true` (blocks buys only)
- `POST /api/controls/resume`: clear the emergency stop (reconnecting Upstox does not)
- `POST /api/controls/exit-position`: sell the whole position at market now
- `GET /api/auth/login`, `GET /api/auth/callback`: Upstox OAuth
- `GET /api/broker/reconcile`, `GET /api/broker/portfolio`

## Known limits

- The primary stop is enforced by this app every `MONITOR_INTERVAL_SECONDS`. In live mode the
  GTT broker stop is a backstop, triggering 0.5% lower. In paper mode there is no backstop.
- Any stop sells at the next available price: an opening gap fills below it.
- The backtest fills entries at the open rather than inside the buy window, and assumes an
  intraday path from daily OHLC.
- Protect the operator API (it has no authentication) and keep `.env` and `data/` private.
