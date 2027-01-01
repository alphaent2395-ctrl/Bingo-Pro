# ZEMA Python Service

This directory contains an isolated FastAPI service used for an authenticated, read-only connectivity check.

## Safety boundary

- The Cloudflare Worker has a fixed, authenticated route to this service: `GET /internal/python-service/ping`.
- The service does not read or write wallet balances, deposits, withdrawals, bingo rounds, or Durable Object storage.
- It does not contain production secrets. Configure `ZEMA_SERVICE_TOKEN` only in the hosting platform's secret/environment settings.
- Keep real-money functionality locked until the required legal approval is obtained.
- The authenticated endpoint is only a connectivity check; it returns no user, wallet, game, or admin data.

## Endpoints

- `GET /health`: public liveness check; returns service status only. It does not test Worker connectivity.
- `GET /v1/ping`: requires `Authorization: Bearer <token>`; returns an authenticated, read-only status.
- Interactive API documentation and schema endpoints (`/docs`, `/redoc`, `/openapi.json`) are disabled in this service configuration.

## Local development

```bash
python -m venv .venv
# Windows PowerShell:
.venv\\Scripts\\Activate.ps1
# macOS/Linux:
# source .venv/bin/activate

pip install -r requirements.txt
uvicorn main:app --app-dir python-service --reload
```

## Render environment variable

Configure the same strong random secret in Render and Cloudflare as `ZEMA_SERVICE_TOKEN`. Do not commit it to GitHub or send it in chat. Do not reuse a Telegram bot token, Cloudflare API token, or any other existing credential.

The Worker forwards the configured token only to the fixed Render endpoint. The ping route has a 10-second timeout and returns a generic error if the upstream service is unavailable.

## Scope

This service remains isolated from ZEMA wallet, deposit, withdrawal, bingo game, admin, and Durable Object state. Do not add financial or game mutation endpoints without a separate security and legal review.
