# Upstox CLTF Algo Trader

End-to-end NestJS implementation of the supplied **Conservative Large-Cap Trend Following (CLTF V1)** specification. It defaults to paper trading and exposes an operator dashboard at `http://localhost:4300`.

> This is trading software, not a promise of returns. Backtest and paper-trade it, validate every assumption, and get professional financial/compliance advice before risking money.

## Included

- Upstox OAuth 2.0 login and server-side token exchange
- V3 historical daily candles and V3 LTP quote adapter
- EMA 20/50/200, RSI 14, volume SMA 20, ATR 14 and 20-day return
- Nifty trend filter and fresh bullish crossover scanner
- Ranking, 1% opening-gap guard, position sizing and risk gates
- Paper/live order adapter with a second live-trading confirmation lock
- Target/stop monitoring, persistent portfolio/order/audit state
- Responsive local dashboard, pause/resume controls, unit tests

The earnings calendar, verified Nifty constituent master, sector map, exchange holiday calendar, WebSocket feed, and daily delivery-token approval are external data/operational dependencies. The app blocks or requires explicit input where those are unavailable; do not silently treat missing data as safe.

## Setup

```powershell
Copy-Item .env.example .env
npm install
npm test
npm run build
npm run start:dev
```

Create an app in the Upstox developer console and register this exact redirect URI:

`http://localhost:4300/api/auth/callback`

Set `UPSTOX_API_KEY`, `UPSTOX_API_SECRET`, and `UPSTOX_REDIRECT_URI` in `.env`, then select **Connect Upstox**. Keep `.env` and `data/state.json` private.

Upstox access tokens expire at 3:30 AM the next day. Authentication therefore needs daily handling (interactive, manual, or the supported semi-automated approval flow).

## Modes and safety lock

`TRADING_MODE=PAPER` performs the full local workflow without sending broker orders. To enable broker orders, both settings are required:

```dotenv
TRADING_MODE=LIVE
LIVE_TRADING_CONFIRMATION=I_UNDERSTAND_LIVE_ORDERS
```

Do not set these until paper results, instrument keys, holdings reconciliation, DP/charge assumptions, holidays, earnings, and failure recovery are validated.

## Operator APIs

- `GET /api/status` — dashboard state and risk gate
- `GET /api/auth/login` — start OAuth
- `POST /api/scan` — scan with `{ "instruments": { "RELIANCE": "NSE_EQ|..." }, "earnings": [] }`
- `POST /api/execute` — execute pending signals with `{ "prices": { "NSE_EQ|...": 123.45 } }`
- `POST /api/monitor` — evaluate stops/targets with the same price map
- `GET /api/broker/reconcile` — Upstox holdings, orders, and funds
- `POST /api/controls/pause` and `/resume` — entry kill switch

## Production readiness checklist

1. Replace manual instrument input with the daily Upstox NSE BOD JSON and verify the current Nifty 50 list.
2. Add a licensed, reliable corporate-results calendar. Missing earnings data must block entries.
3. Add an NSE trading calendar and count the 30-day hold/cooldown in trading sessions, not calendar days.
4. Decode Market Data Feed V3 Protobuf for live monitoring, reconnect/backfill safely, and reject stale ticks.
5. Reconcile broker order updates and partial fills before creating positions; never assume submission equals execution.
6. Add CNC sell authorization/TPIN or DDPI handling appropriate to the account.
7. Store secrets/tokens in an encrypted secret manager and run with database transactions and a single elected worker.
8. Backtest with survivorship-bias-free constituents, splits/dividends, brokerage, taxes, DP charges and slippage.

## Strategy notes

The implementation preserves the document's limits: 10% per stock, 50% maximum exposure, five positions, two entries/day, 0.2% planned risk/trade including estimated costs, 1% daily loss pause, 5% drawdown halt, five-loss halt, 3% target, and 1.5% stop. `estimatedCostRate=0.004` is only the supplied illustrative allowance and must be replaced with a reviewed cost model.
