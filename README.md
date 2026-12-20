# Upstox Algo Trader

NestJS app with two strategies, chosen with `STRATEGY`:

- **[Nifty 500 Momentum Rotation](#nifty-500-momentum-rotation-paper-only)**: the default in
  `.env.example`. Paper only.
- **MA trend**: a conservative EMA trend-following strategy on an NSE ETF (default **NIFTYBEES**),
  described in the sections from [MA trend strategy](#ma-trend-strategy) on.

The MA trend strategy trades through Upstox. It has three modes: historical **backtest**, **paper**
trading on live market data, and **live** trading (off by default). Positions, orders, stop
levels and logs are persisted, so a restart resumes exactly where it stopped.

> This is trading software, not a promise of returns. Read the backtest section before using
> real money: with small capital, fixed per-order charges outweigh this strategy's edge.

## MA trend strategy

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
cp .env.example .env     # set UPSTOX_API_KEY and UPSTOX_API_SECRET
npm install
npm test
npm run backtest         # MA trend only: downloads history, prints metrics, saves data/reports/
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

On a Windows PC without Docker, run it in the background from every sign-in on:

```powershell
npm run build
powershell -ExecutionPolicy RemoteSigned -File scripts\windows\install-startup.ps1
Start-ScheduledTask UpstoxAlgoTraderPaper     # Stop-ScheduledTask stops the trader
```

It starts the trader again if it ends, makes Windows warn before a shutdown or restart, and opens the
Upstox login only when there is no valid session: after start-up, when it expires at 03:30 IST, and again at
08:30 IST on weekdays if nobody has signed in. The warning cannot stop a forced shutdown,
a power cut or holding the power button. The trader starts when you sign in to Windows, not before.

## Access, alerts and backups

**Access.** The dashboard and API answer only to this computer, and buttons pressed by other websites
are refused. Anyone using this computer can open it. Set `DASHBOARD_PASSWORD` (at least 12 characters) to
require a login: it lasts 7 days and ends when the password changes, and ten wrong passwords block
logins for 15 minutes. `BIND_ADDRESS=0.0.0.0` opens the port to the network and is refused without a
password. That is plain HTTP, where the password can be read along the way: use an SSH tunnel, a VPN or an
HTTPS proxy instead.

**Alerts.** Warnings, errors, trades and the daily summary can go to Telegram. Create a bot with
`@BotFather`, send it any message, read your chat id from
`https://api.telegram.org/bot<token>/getUpdates`, then set `ALERT_TELEGRAM_TOKEN` and
`ALERT_TELEGRAM_CHAT_ID` and recreate the container. A start-up message confirms it works. The app
cannot report that it, the computer or the network is down: a missing daily summary is the sign of that.

Actual filled buys and sells can also be emailed. For Gmail, enable two-step verification, create a
Google App Password, and set `ALERT_EMAIL_TO`, `ALERT_EMAIL_USER` and
`ALERT_EMAIL_APP_PASSWORD` in `.env`. The app password belongs only in `.env`; do not commit it or
send it in chat. Email delivery failures are logged but never interrupt trading. Planned, skipped
and held decisions are not emailed because no trade occurred.

**Backups.** Within five minutes of a change both portfolios are copied to
`data/backups/YYYY-MM-DD/`, without the Upstox session; 90 days are kept. Set `BACKUP_HOST_DIR` to
another disk or a synced folder, otherwise a disk failure takes the copies along. To restore, stop the
container, copy the file of the wanted day to `data/`, and start it again.

## Modes

| Mode | How | Orders |
| --- | --- | --- |
| Backtest | `npm run backtest -- [--from 2016-01-01] [--to 2026-12-12] [--capital 100000] [--refresh] [--etf-csv f --index-csv f]` | none |
| Paper | `TRADING_MODE=PAPER` (default) | simulated at the live price ± `SLIPPAGE_PERCENT`, modelled charges |
| Live | `TRADING_MODE=LIVE` **and** `LIVE_TRADING_CONFIRMATION=I_UNDERSTAND_LIVE_ORDERS`, with `LIVE_TRADING_ENABLED` not `false` | real Upstox delivery market orders |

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

The code defaults above are the original specification. `.env.example` lists a different
profile (commented out), chosen by a parameter sweep (`npm run backtest:sweep`) ranked on 2005–2015 only and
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

## Nifty 500 Momentum Rotation (paper only)

Holds the 10 strongest Nifty 500 stocks by volatility-adjusted momentum and reviews them twice a
year. Switch it on with `STRATEGY=NIFTY500_MOMENTUM`, or `MA_TREND,NIFTY500_MOMENTUM` to run both;
`AUTO_START=true` is needed as well. Dashboard: <http://localhost:4300/momentum.html>, which is also the
home page while MA trend is off.

**It cannot trade with real money.** The engine only has access to a market-data service without
order methods, it refuses to start with `TRADING_MODE=LIVE` or `LIVE_TRADING_ENABLED=true`, and
`UpstoxService` blocks every order request unless live trading is fully unlocked.

| Rule | Value |
| --- | --- |
| Score | 50% Z-score of the 126-session return and 50% of the 252-session return, each divided by annualised volatility (252 daily log returns) |
| Left out | Too little history; the 10% of stocks with the lowest average daily turnover over 126 sessions |
| Portfolio | Top 10, equal weight of the whole equity, whole shares, cash only |
| First purchase | At the open after the latest completed candle |
| Rebalance | Ranked after the last session of June and December, traded at the next open, sells before buys |
| Stops, targets, filters | None. Optional stop-loss, trailing stop, profit target and portfolio drawdown limit are off |

How the engine behaves:

- **Settings.** It reads only `MOMENTUM_<NAME>` (see `.env.example`), so no value meant for MA trend
  reaches it. The old names without the prefix are refused at start-up.
- **Prices.** Orders fill at the official opening price plus slippage and Upstox delivery charges, but
  only if the app was running and logged in to Upstox before the open and saw the first quotes
  within two minutes of it. Otherwise they fill at the last traded price, the way a late order would. A stock
  without a quote for 30 minutes is skipped with the reason and its purchase is retried on later
  sessions. A stock locked at its price limit is not bought (or sold), and execution rejects a bid/ask
  spread above 0.5% by default (`MOMENTUM_MAX_BID_ASK_SPREAD_PERCENT`).
- **Login.** The Upstox session ends every day at 03:30, so connect between 03:30 and 09:15 on rebalance days;
  a warning goes out from 08:30. Rankings and daily valuation work without it.
- **Halt.** *Halt* on the dashboard, `POST /api/momentum/controls/halt` or `EMERGENCY_STOP=true` stops all
  orders at once, including a rebalance that is under way. Valuation continues. *Resume* carries on with
  what was planned. The engine also halts itself when its books do not add up.
- **Candles.** Upstox publishes a day's candle overnight, so the ranking of 31 December appears in
  the early hours of the next day. The app has to be running between then and the open, or it catches up later.
- **Corporate actions.** Upstox restates past candles for splits and bonuses, not for demergers or rights.
  The engine reads NSE's announcements and adjusts the ranking for them. Dividends, the value of rights and
  the value of a demerged business are credited to cash on the ex-date. Without NSE's announcements (copies up
  to 7 days old are accepted) it does not rank.
- **Crashes.** A fall of more than 25% counts immediately when NSE lists no corporate action for that day. Only
  when NSE cannot be reached is the old price kept, for at most three sessions, with a warning.
- **Bad history and delistings.** A stock with an unexplained move above 25% is excluded from selection;
  if it is already held, the rebalance is refused instead of selling it on suspect data. A holding that
  stops trading permanently is written off at zero, not credited with imaginary last-price proceeds.
- **State.** `data/momentum-state.json` has its own cash and history. Each rebalance is written in one
  step and has a fixed id, so a restart or a second process cannot repeat it. To start again, stop
  the app and move the file away.

Limits of the paper engine: a spun-off company is credited as cash (the fall of the parent on the
ex-date) instead of being added to the portfolio; dividends count on the ex-date, though
they are paid weeks later; taxes are not modelled.

### Backtest

Point-in-time constituents, rebuilt from 19 archived lists and NSE's index-change announcements;
NSE bhavcopies including companies delisted since; adjusted for splits, bonuses, rights and
demergers; dividends credited; all charges and 0.05% slippage included. ₹1,00,000 up to 17 December 2026:

The generated report also includes an **indicative post-tax view** by Indian financial year. It
uses 20% STCG, 12.5% LTCG above the annual ₹1.25 lakh exemption and 4% cess. It is deliberately
labelled an estimate: surcharge, dividend slab tax, loss carry-forward, the investor's other gains
and exact FIFO tax lots require the investor's full books and are not inferred by the strategy.

| | Strategy CAGR | Max drawdown | Nifty 500 TRI | Nifty500 Momentum 50 TRI |
| --- | --- | --- | --- | --- |
| 1 year | 24.5% | 14.7% | 3.2% | 6.7% |
| 5 years | 15.0% | 35.9% | 11.5% | 11.7% |
| 10 years | 26.2% | 39.9% | 14.4% | 19.7% |

It trailed the Nifty 500 in 2018, 2022 and 2025. Moving the start date by up to 23 months gives a
10-year CAGR between 20.0% and 28.5%. Up to 35 constituents are uncertain before 2019, at most 8 from
December 2020; leaving them out gives 25.1%.

| 10 years, one protection at a time | CAGR | Max drawdown |
| --- | --- | --- |
| None (the strategy) | 26.2% | 39.9% |
| Stop-loss 15% | 16.6% | 43.1% |
| Trailing stop 20% | 18.8% | 40.0% |
| Profit target 50% | 17.5% | 36.4% |
| Portfolio drawdown limit 15% | 21.3% | 32.2% |

```bash
npm run momentum:download     # raw NSE data into data/momentum/raw (about 500 MB)
npm run momentum:dataset      # builds data/momentum/dataset.json
npm run momentum:backtest     # results above, also shown on the dashboard
npm run momentum:improve      # 10/15/20 stocks, semiannual/quarterly, drawdown protection
npm run momentum:replay       # runs the paper engine itself through past sessions and compares
```

The improvement study can also test a 25% sector cap with
`--sectors path/to/sector-history.json`; this is a placeholder for a file you supply, not a file
included in this repository. The file is an array of dated snapshots shaped like
`[{"date":"2020-06-30","sectors":{"RELIANCE":"Oil Gas & Consumable Fuels"}}]`. A snapshot is
used only for signals on or after its date; the study fails when historical classifications are
missing rather than filling them with today's sectors. Consistent historical constituent-level
sector data is not included in NSE's public index archives and must be supplied separately.

The replay runs the paper engine through 2016-2026 with the same prices and NSE announcements. With
₹10 crore it places the same 374 orders as the backtest and ends on the same value. With ₹1,00,000 the dates
and stocks are the same but the share counts drift apart, because one share more or less after a
bonus on the same day as a split matters at that size; it ends 1.5% above the backtest.

`data/` is not in the repository, so the numbers above can only be checked by building the dataset:
run the commands above in this order. They download from NSE's public archives. The dataset behind
the table has SHA-256 `5971c0714e58d5e24368049e7e33c831bce1fe07f4bd88dbf2c874bfadf9f2e1`; a later
download includes later days, so pass `--to 2026-12-17` to the backtest to compare.

The constituent history is in
`src/momentum/research/nifty500-membership.json`. `npm run momentum:membership` rebuilds it, but needs
`pdftotext` and archived copies of NSE's `ind_nifty500list.csv` in `raw/lists/YYYY-MM-DD.csv`, for example
from the Internet Archive.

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
- `POST /api/momentum/controls/halt` `{ "reason": "..." }`, `POST /api/momentum/controls/resume`: stop and resume the momentum strategy's orders
- `POST /api/controls/resume`: clear the emergency stop (reconnecting Upstox does not)
- `POST /api/controls/exit-position`: sell the whole position at market now
- `GET /api/auth/login`, `GET /api/auth/callback`: Upstox OAuth
- `GET /api/broker/reconcile`, `GET /api/broker/portfolio`
- `GET /api/momentum/status`, `GET /api/momentum/backtest`: momentum dashboard data
- `POST /api/session` (form field `password`), `POST /api/session/end`: log in and out when a password is set; `GET /api/health`: open health check

## Known limits

- The primary stop is enforced by this app every `MONITOR_INTERVAL_SECONDS`. In live mode the
  GTT broker stop is a backstop, triggering 0.5% lower. In paper mode there is no backstop.
- Any stop sells at the next available price: an opening gap fills below it.
- The backtest fills entries at the open rather than inside the buy window, and assumes an
  intraday path from daily OHLC.
- Keep `.env` and `data/` private: they hold the broker keys and the Upstox session.
