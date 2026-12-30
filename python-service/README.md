# ZEMA Python Service

This directory contains an isolated FastAPI service scaffold.

## Safety boundary

- This service is not connected to the production Cloudflare Worker.
- It does not read or write wallet balances, deposits, withdrawals, bingo rounds, or Durable Object storage.
- It does not contain production secrets.
- Keep real-money functionality locked until the required legal approval is obtained.

## Local development

```bash
python -m venv .venv
# Windows PowerShell:
.venv\Scripts\Activate.ps1
# macOS/Linux:
# source .venv/bin/activate

pip install -r requirements.txt
uvicorn main:app --app-dir python-service --reload
```

Health endpoint: `GET /health`

Interactive API documentation: `/docs`

## Next integration step

Before connecting this service to the Worker, define and review an authenticated, read-only API contract. Do not expose wallet mutation endpoints from this scaffold.
