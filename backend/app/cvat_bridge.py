"""The CVAT routes on their own: no model, no GPU.

Two uses:
- on your computer, to reach a CVAT that runs there (http://localhost:8080): the GPU backend on
  Modal cannot see it, this service can;
- on Modal, as a small CPU function (modal_app.cvat_web), so pushing images to CVAT does not
  start the GPU container.

Run locally (from the backend/ folder):
    uvicorn app.cvat_bridge:app --port 8001
and set VITE_CVAT_API_URL=http://localhost:8001 in frontend/.env.local.
"""

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.cvat_api import router, trainset_router
from app.settings import allowed_origins

app = FastAPI(title="WeatherGen CVAT bridge", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins(),
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)
app.include_router(router)
app.include_router(trainset_router)


@app.get("/api/health")
def health():
    return {"status": "ok"}
