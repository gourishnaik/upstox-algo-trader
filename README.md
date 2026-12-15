# Upstox Momentum ETF Trader

NestJS app that accumulates an ETF tracking the NSE **Nifty200 Momentum 30**
index through Upstox. It includes Upstox OAuth, paper/live order adapters,
broker reconciliation, persistent state, and a live operator dashboard.

> This is trading software, not a promise of returns. The index's published
> track record is a backtest from 2005 plus live data since its 2020 launch;
> past returns do not guarantee future ones, and momentum has deep drawdowns
> (about −32% from September 2024 to April 2025).

## Strategy

The Nifty200 Momentum 30 index holds the 30 Nifty 200 stocks with the highest
volatility-adjusted 6- and 12-month returns and rebalances every June and
December. NSE Indices publishes its methodology and backtest. Buying an ETF that
tracks it gets that exact portfolio for any amount of money, with the
rebalancing done inside the fund.

The engine:

- Buys the ETF set in `ETF_SYMBOL` (default `MOM30IETF`) once per trading day,
  between `ETF_BUY_WINDOW_START` and `ETF_BUY_WINDOW_END` IST (10:00–11:00),
  with all idle strategy cash, keeping `ETF_CASH_BUFFER_PERCENT` back for
  charges. Each day gets one attempt; a rejected order is not retried until the
  next day.
- Never sells. There is no stop-loss, target, drawdown halt or daily-loss halt.
  The dashboard's Stop button pauses new buys; connecting Upstox again resumes
  them.
- Adds money when you raise `LIVE_CAPITAL_LIMIT` (or `PAPER_INITIAL_BALANCE`):
  the difference becomes idle cash and is invested at the next buy window.

Keep the strategy's ETF separate from any units of the same ETF you hold
yourself. Reconciliation only lowers the strategy's units if the broker holds
fewer than the strategy has booked.

## Start the project on Windows

Requirements: Node.js 20 or newer and npm.

Open PowerShell in the project directory and run:

```powershell
Copy-Item .env.example .env
npm install
npm test
npm run build
npm run start:dev
```

When the terminal prints `Momentum ETF dashboard: http://localhost:4300`, open:

- Dashboard: <http://localhost:4300>
- API status: <http://localhost:4300/api/status>

Keep the terminal open while using the application. Press `Ctrl+C` to stop it.
For later starts, only run:

```powershell
npm run start:dev
```

### Port 4300 already in use

Find the process using the port:

```powershell
netstat -ano | findstr :4300
```

Stop only the old project process, replacing `<PID>` with its process ID:

```powershell
Stop-Process -Id <PID>
npm run start:dev
```

## Configure `.env`

Start in paper mode. Edit `.env` and use values like these:

```dotenv
PORT=4300
UPSTOX_API_KEY=your_api_key
UPSTOX_API_SECRET=your_api_secret
UPSTOX_REDIRECT_URI=http://localhost:4300/api/auth/callback

PAPER_INITIAL_BALANCE=100000
LIVE_CAPITAL_LIMIT=100000
ETF_SYMBOL=MOM30IETF
TRADING_MODE=PAPER

LIVE_TRADING_CONFIRMATION=
AUTO_START=false
```

The code reads `PAPER_INITIAL_BALANCE` and `LIVE_CAPITAL_LIMIT`.
`TOTAL_CAPITAL` is not a supported setting.

Portfolio data is persisted in `data/state.json`. Changing the initial balance
after the first run does not overwrite existing state. Keep both `.env` and
`data/state.json` private because they can contain credentials or access tokens.

## Start with Docker

Requirements: [Docker Desktop](https://www.docker.com/products/docker-desktop/)
installed and running with Linux containers. Verify it before continuing:

```powershell
docker --version
docker compose version
```

Create and configure `.env` first. If the local npm server is already running,
stop it with `Ctrl+C` so Docker can use port 4300. Then build and start the app:

```powershell
docker compose up --build -d
```

Open <http://localhost:4300> after the container becomes healthy. Check status
and follow logs with:

```powershell
docker compose ps
docker compose logs -f trader
```

Stop the container without deleting persisted portfolio state:

```powershell
docker compose down
```

After changing `.env`, recreate the container so it loads the new values:

```powershell
docker compose up -d --force-recreate
```

After changing source code or dependencies, rebuild it:

```powershell
docker compose up --build -d
```

The Compose service:

- Loads runtime settings and secrets from `.env`.
- Publishes the configured `PORT` (4300 by default).
- Mounts `./data` at `/app/data`, preserving portfolio state across restarts.
- Includes an HTTP health check for `/api/status`.

Do not copy `.env` into the image or commit it to Git. The included
`.dockerignore` excludes credentials and persisted state from the build context.

## Connect Upstox

1. Create an app in the Upstox developer console.
2. Register `http://localhost:4300/api/auth/callback` as the redirect URI.
3. Add the API key and secret to `.env`.
4. Restart the project.
5. Open <http://localhost:4300/api/auth/login>.
6. Approve access on Upstox. Upstox returns to the callback automatically.

Do not open `/api/auth/callback` manually. It requires temporary `code` and
`state` parameters supplied by Upstox and returns an error without them.

Upstox access tokens generally require daily authentication. Restart the app
after changing credentials or environment settings.

## Trading modes and safety lock

Paper mode simulates local orders and sends no broker orders:

```dotenv
TRADING_MODE=PAPER
LIVE_TRADING_CONFIRMATION=
```

Live orders require both settings below:

```dotenv
TRADING_MODE=LIVE
LIVE_TRADING_CONFIRMATION=I_UNDERSTAND_LIVE_ORDERS
```

Do not enable live confirmation until paper results, instrument keys, holdings
reconciliation, charges, holidays, and failure recovery have
been validated.

## Useful commands

```powershell
npm test           # Run unit tests
npm run build      # Compile the production build
npm run start:dev  # Development server with file watching
npm run start:prod # Run an existing build from dist/
```

## Operator APIs

- `GET /api/status` — dashboard state and buy gate
- `GET /api/events` — live dashboard stream (server-sent events): `status` on
  every engine change, `portfolio` every 30 seconds
- `GET /api/auth/login` — start Upstox OAuth
- `GET /api/auth/callback` — OAuth callback used by Upstox
- `GET /api/broker/reconcile` — read holdings, orders, and funds
- `POST /api/controls/pause` — stop new buys (connecting Upstox again resumes them)

## Automated workflow

With `AUTO_START=true`, the scheduler finds the ETF's instrument key in the
official Upstox NSE instrument master and loads NSE holidays before the
session. It reconciles broker orders and holdings at the open, inside the buy
window and after the close, and books any fill that arrived after an order was
recorded. During market hours it polls the ETF's last price every 15 seconds to
value the holding.

## Dashboard

The dashboard keeps a live connection to `/api/events` and updates as soon as
the engine changes; there is no refresh button. The badge in the top bar shows
**Live**, or **Reconnecting** while the browser re-establishes a dropped
connection.

## Remaining operational requirements

Before unattended live use, check that the chosen ETF has enough daily traded
volume, and that its market price stays close to its published iNAV during the
buy window. Protect the operator APIs, encrypt secrets, and run only one
scheduler instance.
