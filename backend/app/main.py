"""HTTP API around weather_gen (the weather generator).

Endpoints
    GET  /api/health    -> {"status": "ok", "gpu": bool}
    POST /api/generate  -> multipart form: image file + Weather fields + source_timeofday
                           + use_diffusion + verify + boxes (optional JSON list in source
                           pixels, each [x1, y1, x2, y2] or {"box": [x1, y1, x2, y2],
                           "category": "car"}; pinned during diffusion so labels stay valid)
                           returns {"image": base64 JPEG, "meta": {...},
                                    "verification": {...} | null, "verification_error": str | null,
                                    "source": {"timeofday", "weather", "method", scores...,
                                               "not_clear", "used_timeofday"} | null}
                           source_timeofday="auto" uses the detected time of day (CLIP, or
                           brightness without it); the source is described whenever verify is on
    POST /api/jobs      -> same form as /api/generate; starts the generation and returns at once
                           (202) with the job as GET /api/jobs/{id} shows it
    GET  /api/jobs/{id} -> {"id", "status": queued|running|done|failed, "mode", "queue_position",
                            "elapsed_s", "eta_s", "steps": [{"id", "label", "state", "seconds"}],
                            "diffusion": {"step", "steps"} | null, "artifacts": {"depth", "canny",
                            "preview" (base64 JPEG), "prompt": {...}, "scene"}, "result": same as
                            /api/generate once done | null, "error": str | null}  (see app.jobs)

The image is always returned, even when the check fails (app.generation has the order and the
error policy). The verification (verify.service) only reports how it looks: pass / review /
reject with the reasons; a human makes the final call.

Run locally:
    uvicorn app.main:app --reload --port 8000      (from the backend/ folder)
"""

import base64
import io
import os
import threading
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, File, Form, HTTPException, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field, PrivateAttr, TypeAdapter, ValidationError, model_validator

import weather_gen as wg
from app.cvat import (
    DEFAULT_CVAT_URL,
    CvatAuthPayload,
    CvatClient,
    CvatError,
    CvatExportRequest,
    CvatItemInput,
    Transport,
    build_coco_backup_zip,
    prepare_frames,
    server_cvat_configured,
    urllib_transport,
)
from app.generation import generate_and_check
from app.jobs import JobQueue
from verify.labels import GTBox
from verify.service import PhotoChecker, shared_verifier

MAX_UPLOAD_BYTES = int(os.getenv("MAX_UPLOAD_MB", "10")) * 1024 * 1024
ALLOWED_ORIGINS = [
    o.strip() for o in os.getenv("ALLOWED_ORIGINS", "http://localhost:3000").split(",") if o.strip()
]

app = FastAPI(title="Weather Diffusion API", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)


class WeatherParams(BaseModel):
    """Same names and ranges as CARLA WeatherParameters (see weather_gen.weather), plus snow."""

    cloudiness: float = Field(0, ge=0, le=100)
    precipitation: float = Field(0, ge=0, le=100)
    fog_density: float = Field(0, ge=0, le=100)
    wetness: float = Field(0, ge=0, le=100)
    snow: float = Field(0, ge=0, le=100)
    sun_altitude_angle: float = Field(45, ge=-90, le=90)
    sun_azimuth_angle: float = Field(0, ge=0, le=360)
    seed: int = Field(42, ge=0)
    # Time of day of the uploaded photo. "auto": detected by CLIP (verify.source), brightness
    # rule when CLIP is unavailable.
    source_timeofday: wg.TimeOfDay | Literal["auto"] = "daytime"


Box = Annotated[list[float], Field(min_length=4, max_length=4)]  # x1, y1, x2, y2 in source pixels


class LabeledBox(BaseModel):
    box: Box
    category: str | None = None  # BDD category, e.g. "car", "pedestrian", "traffic light"


_BOXES = TypeAdapter(list[Box | LabeledBox])


class GenerateForm(WeatherParams):
    use_diffusion: bool = False
    # check the result (label check + weather check); the image is returned either way
    verify: bool = True
    # Ground-truth boxes to protect, as a JSON string (a multipart form field is text):
    # '[[x1, y1, x2, y2], {"box": [x1, y1, x2, y2], "category": "car"}, ...]'. Pinned during
    # diffusion; lamp removal, the sky mask, the rain prior and the winter snow cover skip them.
    # Dusk and night relighting still change them. Boxes with a category are the labels the
    # verification checks; without any, it checks what the detector finds on the original.
    boxes: str | None = None
    _labels: list[GTBox] = PrivateAttr(default_factory=list)

    @model_validator(mode="after")
    def _parse_boxes(self) -> "GenerateForm":
        # parsed once here; a bad value becomes a 422
        if self.boxes:
            try:
                parsed = _BOXES.validate_json(self.boxes)
            except ValidationError as e:
                msg = e.errors(include_url=False)[0]["msg"]
                raise ValueError(
                    "boxes must be JSON [[x1, y1, x2, y2], ...] or "
                    f'[{{"box": [x1, y1, x2, y2], "category": "car"}}, ...]: {msg}'
                ) from e
            labels = [
                GTBox(tuple(b.box), b.category or None)
                if isinstance(b, LabeledBox)
                else GTBox(tuple(b), None)
                for b in parsed
            ]
            # same check and wording as parseBoxes in frontend/src/api.ts (fast UI feedback);
            # this one is the authority
            bad = [g.box for g in labels if g.box[2] <= g.box[0] or g.box[3] <= g.box[1]]
            if bad:
                raise ValueError(f"box {list(bad[0])} needs x2 > x1 and y2 > y1")
            self._labels = labels
        return self

    @property
    def labels(self) -> list[GTBox]:
        """The boxes with their categories (None when a box has none)."""
        return self._labels

    @property
    def protected_boxes(self) -> list[tuple[float, ...]]:
        return [g.box for g in self._labels]

    def weather(self) -> wg.Weather:
        fields = self.model_dump(exclude={"use_diffusion", "verify", "boxes"})
        if fields["source_timeofday"] == "auto":
            fields["source_timeofday"] = None
        return wg.Weather(**fields)


# One generation at a time. All requests share one Models bundle: two runs at once would share
# its diffusion scheduler state (wrong images) and could load the models twice (OOM).
_generate_lock = threading.Lock()
# Jobs run on one worker thread and take the same lock, so they queue with /api/generate.
jobs = JobQueue(lock=_generate_lock)


def get_models() -> wg.Models:
    """The model bundle generations run on (tests override it with wg.Models.offline())."""
    return wg.shared_models()


def get_verifier() -> PhotoChecker:
    """The label and weather check (tests override it with fake detectors)."""
    return shared_verifier()


@app.get("/api/health")
def health():
    # CUDA or Apple MPS: both run diffusion in weather_gen
    return {"status": "ok", "gpu": wg.detect_device() != "cpu"}


def _read_image(form: GenerateForm, image: UploadFile) -> Image.Image:
    """The uploaded image, after the checks every generation needs (size, boxes, GPU)."""
    data = image.file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, f"image larger than {MAX_UPLOAD_BYTES // (1024 * 1024)} MB")
    try:
        img = Image.open(io.BytesIO(data)).convert("RGB")
    except (UnidentifiedImageError, OSError) as e:
        raise HTTPException(400, "file is not a readable image") from e

    outside = [
        b
        for b in form.protected_boxes
        if b[2] <= 0 or b[3] <= 0 or b[0] >= img.width or b[1] >= img.height
    ]
    if outside:
        raise HTTPException(
            422, f"box {list(outside[0])} is outside the {img.width}x{img.height} image"
        )

    if form.use_diffusion and wg.detect_device() == "cpu":
        raise HTTPException(
            503,
            "diffusion needs a GPU; retry with use_diffusion=false for the physics-only preview",
        )
    return img


def _generate(
    img: Image.Image, form: GenerateForm, models: wg.Models, checker: PhotoChecker
) -> dict:
    """Generate and check (app.generation), then build the response body.

    The caller holds _generate_lock.
    """
    run = generate_and_check(
        img,
        form.weather(),
        auto_source=form.source_timeofday == "auto",
        use_diffusion=form.use_diffusion,
        labels=form.labels,
        verify=form.verify,
        models=models,
        checker=checker,
    )
    buf = io.BytesIO()
    run.image.save(buf, format="JPEG", quality=92)
    return {
        "image": base64.b64encode(buf.getvalue()).decode("ascii"),
        "meta": run.meta,
        "verification": run.verification,
        "verification_error": run.verification_error,
        "source": run.source,
    }


@app.post("/api/generate")
def generate(
    form: Annotated[GenerateForm, Form()],
    models: Annotated[wg.Models, Depends(get_models)],
    verifier: Annotated[PhotoChecker, Depends(get_verifier)],
    image: UploadFile = File(...),
):
    # A plain def: FastAPI runs it in a worker thread, so a slow generation does not block
    # the event loop (health checks keep answering). _generate_lock queues the generations.
    img = _read_image(form, image)
    with _generate_lock:  # the verifier's models are shared too
        return _generate(img, form, models, verifier)


@app.post("/api/jobs", status_code=202)
def start_job(
    form: Annotated[GenerateForm, Form()],
    models: Annotated[wg.Models, Depends(get_models)],
    verifier: Annotated[PhotoChecker, Depends(get_verifier)],
    image: UploadFile = File(...),
):
    """Start a generation and return at once; poll GET /api/jobs/{id} for progress."""
    img = _read_image(form, image)  # bad input fails here, before the job exists
    job = jobs.submit(
        lambda: _generate(img, form, models, verifier),
        mode="diffusion" if form.use_diffusion else "preview",
    )
    return jobs.snapshot(job)


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    job = jobs.get(job_id)
    if job is None:
        raise HTTPException(404, "no such job (finished jobs are kept for an hour)")
    return jobs.snapshot(job)


def get_cvat_transport() -> Transport:
    """HTTP transport for CVAT Online calls (tests override it with a fake transport)."""
    return urllib_transport


class CvatZipRequest(BaseModel):
    image_quality: int = Field(92, ge=50, le=100)
    items: list[CvatItemInput] = Field(min_length=1, max_length=200)


@app.get("/api/cvat/config")
def cvat_config():
    return {
        "default_url": os.getenv("CVAT_URL", DEFAULT_CVAT_URL).rstrip("/"),
        "server_auth_configured": server_cvat_configured(),
    }


@app.post("/api/cvat/auth-check")
def cvat_auth_check(
    payload: CvatAuthPayload,
    transport: Annotated[Transport, Depends(get_cvat_transport)],
):
    try:
        client, user = CvatClient.authenticate(payload, transport=transport)
        projects = client.list_projects()
    except CvatError as e:
        raise HTTPException(e.status_code, str(e)) from e
    return {
        "authenticated": True,
        "cvat_url": client.base_url,
        "user": {
            "id": user.get("id"),
            "username": user.get("username"),
            "email": user.get("email"),
        },
        "projects": projects,
    }


@app.post("/api/cvat/export-task")
def cvat_export_task(
    payload: CvatExportRequest,
    transport: Annotated[Transport, Depends(get_cvat_transport)],
):
    try:
        client, user = CvatClient.authenticate(payload, transport=transport)
        frames = prepare_frames(payload.items, image_quality=payload.image_quality)
        result = client.push_task(
            project_id=payload.project_id,
            project_name=payload.project_name,
            task_name=payload.task_name,
            image_quality=payload.image_quality,
            frames=frames,
        )
    except CvatError as e:
        raise HTTPException(e.status_code, str(e)) from e
    return {
        **result,
        "username": user.get("username"),
    }


@app.post("/api/cvat/coco-zip")
def cvat_coco_zip(payload: CvatZipRequest):
    try:
        frames = prepare_frames(payload.items, image_quality=payload.image_quality)
        archive = build_coco_backup_zip(frames)
    except CvatError as e:
        raise HTTPException(e.status_code, str(e)) from e
    return Response(
        content=archive,
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="weathergen-cvat-coco.zip"'},
    )
