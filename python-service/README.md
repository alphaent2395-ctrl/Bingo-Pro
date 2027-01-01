# ZEMA Python Service

Isolated FastAPI service for read-only source analysis. It does not modify wallet balances, deposits, withdrawals, bingo rounds, Durable Object storage, or production code.

## Safety boundaries

- Repository and source paths are fixed allowlists; arbitrary URLs and file paths are rejected.
- Source is fetched from the public GitHub repository at the fixed `main` ref.
- Known secret-like strings are redacted before source is sent to Claude. This is defense in depth, not a substitute for never committing secrets.
- Only source files are sent. No player records, wallet ledgers, runtime logs, environment files, or production database contents are requested.
- Claude is instructed to review only. The service has no code-writing, deployment, shell, or wallet mutation tools.
- The report is a source review, not a penetration test or proof that the application is secure.
- Keep real-money functionality locked until legal approval is obtained.

## Endpoints

- `GET /health`: public liveness check only.
- `GET /v1/ping`: authenticated connectivity check.
- `POST /v1/analyze/repository`: authenticated, read-only Claude source analysis.
- `/docs`, `/redoc`, and `/openapi.json` are disabled.

## Render environment variables

Set these in Render service Environment settings. Never put values in GitHub or chat.

- `ZEMA_SERVICE_TOKEN`: existing strong shared secret used by the Worker and this service.
- `ANTHROPIC_API_KEY`: Claude Console Developer API key.
- `ANTHROPIC_MODEL`: optional model identifier; defaults to `claude-opus-5-6`.

After saving variables, redeploy the Render service. A successful `/v1/ping` still proves connectivity only; a successful `POST /v1/analyze/repository` response with a report proves that Claude analysis ran.

## Request example

```json
{
  "category": "full",
  "files": [
    "worker.js",
    "Index.html",
    "python-service/main.py",
    "python-service/requirements.txt"
  ]
}
```

Send this to `POST /v1/analyze/repository` with `Authorization: Bearer <ZEMA_SERVICE_TOKEN>` and `Content-Type: application/json`.

Allowed categories: `security`, `reliability`, `performance`, `code_quality`, `full`.

Allowed files are fixed in `main.py`. Each file and the total request are size-limited. The endpoint returns the report and reviewed file names. It does not make changes.

## Local development

```bash
pip install -r python-service/requirements.txt
uvicorn main:app --app-dir python-service --reload
```
