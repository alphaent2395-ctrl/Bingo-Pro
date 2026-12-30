# ZEMA Python Service

This directory contains an isolated FastAPI service scaffold.

## Safety boundary

- This service is not connected to the production Cloudflare Worker.
- It does not read or write wallet balances, deposits, withdrawals, bingo rounds, or Durable Object storage.
- It does not contain production secrets.
- Keep real-money functionality locked until the required legal approval is obtained.
- The authenticated endpoint is only a connectivity check; it returns no user, wallet, game, or admin data.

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

Health endpoint: `GET /health` (public liveness check)

Authenticated connectivity endpoint: `GET /v1/ping` (requires `Authorization: Bearer <token>`)

Interactive API documentation: `/docs`

## Render environment variable

Before testing `/v1/ping`, create a strong random secret and add it in the Render service's Environment settings as:

- Key: `ZEMA_SERVICE_TOKEN`
- Value: a newly generated secret (do not commit it to GitHub or send it in chat)

Do not reuse a Telegram bot token, Cloudflare API token, or any other existing credential.

## Next integration step

The Worker is not yet connected. Before connecting it, review the authenticated, read-only API contract and store the same secret securely as a Cloudflare Worker secret. Do not expose wallet mutation endpoints from this scaffold.
