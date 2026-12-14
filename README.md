# Upstox CLTF Algo Trader

NestJS implementation of a Conservative Large-Cap Trend Following strategy.
It includes Upstox OAuth, market-data adapters, risk gates, paper/live order
adapters, persistent state, and a local operator dashboard.

> This is trading software, not a promise of returns. Backtest and paper-trade
> it before risking money. The current implementation is not production-ready.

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

When the terminal prints `CLTF dashboard: http://localhost:4300`, open:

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
UPSTOX_ACCESS_TOKEN=

PAPER_INITIAL_BALANCE=100000
LIVE_CAPITAL_LIMIT=100000
MAX_OPEN_POSITIONS=5
STOP_LOSS_PERCENT=1.5
PROFIT_TARGET_PERCENT=3
MAX_NEW_TRADES_PER_DAY=2
TRADING_MODE=PAPER

LIVE_TRADING_CONFIRMATION=
AUTO_START=false
NIFTY_INSTRUMENT_KEY=NSE_INDEX|Nifty 50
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

- `GET /api/status` — dashboard state and risk gate
- `GET /api/auth/login` — start Upstox OAuth
- `GET /api/auth/callback` — OAuth callback used by Upstox
- `POST /api/scan` — scan supplied instrument keys
- `POST /api/execute` — execute pending signals
- `POST /api/monitor` — evaluate stops and targets
- `GET /api/broker/reconcile` — read holdings, orders, and funds
- `POST /api/controls/pause` — pause new entries
- `POST /api/controls/resume` — resume new entries

## Automated workflow

With `AUTO_START=true`, the scheduler refreshes the Upstox NSE instrument
master and NSE holidays before the session. It
reconciles broker orders, executes queued entries and daily exits after 09:30,
polls live prices every 15 seconds during market hours, and runs completed-daily-
candle scans after 16:00 IST.

Daily exits include stock close below EMA50, Nifty 50 close below EMA200, and
30 completed trading sessions. Intraday exits include the configured stop and
target. All daily signals are queued for the next session rather than executed
from an incomplete candle.

The intraday stop is monotonic and persisted. Its default ladder is: initial
−1.5%, then −0.5% after a 1% gain, break-even after 1.5%, +1% after 2%, and
+1.5% after 2.5%. All triggers and stop levels are configurable with the
`TSL_TRIGGER_*_PERCENT` and `TSL_STOP_*_PERCENT` environment variables. At +3%
the target sends a market sell immediately. Positions retain the highest price,
broker-estimated charges, adverse slippage, gross P&L and net P&L based on actual
fills. `TRANSACTION_CHARGE_FALLBACK_PERCENT` is used if charge lookup fails.

The application downloads the official Upstox NSE JSON instrument master.

## Remaining operational requirements

Before unattended live use, validate the current Nifty constituent/sector list,
CNC sell authorization (TPIN or DDPI), and exchange permissions
from the deployment network. Protect the operator APIs, encrypt
secrets, run only one scheduler instance, and backtest charges, corporate
actions and realistic slippage. REST polling is used for live prices; a decoded
Market Data Feed V3 stream with stale-tick detection is preferable for stronger
production monitoring.
