from fastapi import FastAPI

app = FastAPI(
    title="ZEMA Python Service",
    version="0.1.0",
    description="Isolated auxiliary service for ZEMA. It does not modify wallet, game, or admin state.",
)

@app.get("/health")
async def health():
    return {
        "service": "zema-python-service",
        "status": "ok",
        "integration": "not-connected",
    }
