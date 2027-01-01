import os
import secrets

from fastapi import FastAPI, Header, HTTPException, status

app = FastAPI(
    title="ZEMA Python Service",
    version="0.2.0",
    description="Isolated auxiliary service for ZEMA. It does not modify wallet, game, or admin state.",
    # Disable interactive API documentation and schema endpoints in production.
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)


@app.get("/health")
async def health():
    # Public liveness check. Do not expose secrets or business data here.
    return {
        "service": "zema-python-service",
        "status": "ok",
        "integration": "worker-connected",
    }


@app.get("/v1/ping")
async def authenticated_ping(authorization: str | None = Header(default=None)):
    """Authenticated connectivity check; intentionally returns no user or wallet data."""
    expected_token = os.getenv("ZEMA_SERVICE_TOKEN")
    if not expected_token:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Service authentication is not configured",
        )

    scheme, _, supplied_token = (authorization or "").partition(" ")
    if (
        scheme.lower() != "bearer"
        or not supplied_token
        or not secrets.compare_digest(supplied_token, expected_token)
    ):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Unauthorized",
            headers={"WWW-Authenticate": "Bearer"},
        )

    return {
        "service": "zema-python-service",
        "status": "authenticated",
        "access": "read-only",
    }
