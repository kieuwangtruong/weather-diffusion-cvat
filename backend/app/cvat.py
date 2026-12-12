"""CVAT Online (REST API v2) & COCO 1.0 QC integration for Weather Diffusion.

Keeps all image generation and verification logic untouched. Formats reviewed images and
YOLO QC signals (ok / yolo_lost / yolo_invented) for direct upload to CVAT Online or
fallback COCO 1.0 ZIP download.
"""

from __future__ import annotations

import base64
import io
import json
import os
import re
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Optional, Sequence
from zipfile import ZIP_DEFLATED, ZipFile

from PIL import Image, ImageOps, UnidentifiedImageError
from pydantic import BaseModel, Field, field_validator

DEFAULT_CVAT_URL = "https://app.cvat.ai"
BDD_CATEGORIES = (
    "car",
    "truck",
    "bus",
    "train",
    "pedestrian",
    "rider",
    "bike",
    "motor",
    "traffic light",
    "traffic sign",
)
COCO_TO_BDD = {
    "person": "pedestrian",
    "bicycle": "bike",
    "motorcycle": "motor",
    "stop sign": "traffic sign",
}
QC_LOST_TAG = "yolo_lost_warning"
QC_INVENTED_TAG = "yolo_invented_warning"

_SAFE_NAME = re.compile(r"[^A-Za-z0-9_.-]+")
_LABEL_COLORS = {
    "car": "#3399ff",
    "truck": "#0066cc",
    "bus": "#6600cc",
    "train": "#9933ff",
    "pedestrian": "#ff3366",
    "rider": "#ff6600",
    "bike": "#00cc66",
    "motor": "#009999",
    "traffic light": "#ffcc00",
    "traffic sign": "#ff9900",
    "other": "#888888",
    QC_LOST_TAG: "#e11d48",
    QC_INVENTED_TAG: "#d97706",
}


class CvatError(RuntimeError):
    """Base error for CVAT integration failures mapped cleanly to HTTP responses."""

    status_code: int = 502

    def __init__(self, message: str, *, status_code: Optional[int] = None) -> None:
        super().__init__(message)
        if status_code is not None:
            self.status_code = status_code


class CvatConfigError(CvatError):
    status_code = 422


class CvatAuthError(CvatError):
    status_code = 401


class CvatRateLimitError(CvatError):
    status_code = 429


class CvatTimeoutError(CvatError):
    status_code = 504


class CvatConnectionError(CvatError):
    status_code = 502


def normalize_cvat_url(raw_url: Optional[str]) -> str:
    """Validate and normalize a CVAT base URL (http/https only)."""
    candidate = (raw_url or os.getenv("CVAT_URL") or DEFAULT_CVAT_URL).strip().rstrip("/")
    parsed = urllib.parse.urlparse(candidate)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise CvatConfigError(
            "CVAT URL must start with http:// or https:// (for example https://app.cvat.ai)."
        )
    # Strip trailing /api or /profile if a user pasted their profile page URL
    path = parsed.path.rstrip("/")
    for suffix in ("/profile", "/api"):
        if path.endswith(suffix):
            path = path[: -len(suffix)]
    return urllib.parse.urlunparse((parsed.scheme, parsed.netloc, path, "", "", ""))


def server_cvat_configured() -> bool:
    """True when fallback CVAT credentials exist in server environment variables."""
    has_token = bool(os.getenv("CVAT_TOKEN", "").strip())
    has_user = bool(
        os.getenv("CVAT_USERNAME", "").strip() and os.getenv("CVAT_PASSWORD", "").strip()
    )
    return has_token or has_user


def map_category(raw: Optional[str]) -> str:
    """Map COCO/BDD label names into canonical BDD100K classes (or 'other')."""
    if not raw:
        return "other"
    norm = raw.strip().lower()
    mapped = COCO_TO_BDD.get(norm, norm)
    return mapped if mapped in BDD_CATEGORIES else "other"


def safe_image_name(name: str, index: int) -> str:
    """Sanitize a filename to an ASCII .jpg basename safe for CVAT tasks & ZIPs."""
    stem = os.path.splitext(os.path.basename(name.strip()))[0]
    cleaned = _SAFE_NAME.sub("_", stem).strip("._") or f"image_{index + 1:04d}"
    return f"{cleaned}.jpg"


def decode_normalize_jpeg(image_b64: str, *, quality: int = 92) -> tuple[bytes, int, int]:
    """Decode base64 image data into upright RGB JPEG bytes and return (bytes, width, height)."""
    raw = (
        image_b64.split(",", 1)[1]
        if image_b64.startswith("data:") and "," in image_b64
        else image_b64
    )
    try:
        decoded = base64.b64decode(raw, validate=True)
    except Exception as e:
        raise CvatConfigError("Invalid base64 image payload.") from e
    try:
        with Image.open(io.BytesIO(decoded)) as im:
            upright = ImageOps.exif_transpose(im).convert("RGB")
            w, h = upright.size
            buf = io.BytesIO()
            upright.save(buf, format="JPEG", quality=quality, optimize=True)
            return buf.getvalue(), w, h
    except (UnidentifiedImageError, OSError) as e:
        raise CvatConfigError("Image payload is corrupted or unreadable.") from e


def clamp_box(
    box: Sequence[float], width: int, height: int
) -> Optional[tuple[float, float, float, float]]:
    """Clamp [x1, y1, x2, y2] inside image bounds; return None if degenerate."""
    if len(box) != 4:
        return None
    x1, y1, x2, y2 = (float(v) for v in box)
    x1 = max(0.0, min(float(width), x1))
    x2 = max(0.0, min(float(width), x2))
    y1 = max(0.0, min(float(height), y1))
    y2 = max(0.0, min(float(height), y2))
    if x2 - x1 < 1.0 or y2 - y1 < 1.0:
        return None
    return (round(x1, 2), round(y1, 2), round(x2, 2), round(y2, 2))


def cvat_label_specs() -> list[dict[str, Any]]:
    """BDD100K rectangle labels (with Way 1 QC attributes) + frame-level QC warning tags."""
    qc_attrs = [
        {
            "name": "qc_flag",
            "mutable": True,
            "input_type": "select",
            "default_value": "ok",
            "values": ["ok", "yolo_lost", "yolo_invented"],
        },
        {
            "name": "qc_note",
            "mutable": True,
            "input_type": "text",
            "default_value": "",
            "values": [""],
        },
    ]
    labels: list[dict[str, Any]] = [
        {
            "name": cat,
            "color": _LABEL_COLORS[cat],
            "type": "rectangle",
            "attributes": qc_attrs,
        }
        for cat in (*BDD_CATEGORIES, "other")
    ]
    labels.extend(
        [
            {
                "name": QC_LOST_TAG,
                "color": _LABEL_COLORS[QC_LOST_TAG],
                "type": "tag",
                "attributes": [],
            },
            {
                "name": QC_INVENTED_TAG,
                "color": _LABEL_COLORS[QC_INVENTED_TAG],
                "type": "tag",
                "attributes": [],
            },
        ]
    )
    return labels


# ---- Request / Response Pydantic Schemas ---------------------------------------------


class CvatAuthPayload(BaseModel):
    cvat_url: Optional[str] = None
    token: Optional[str] = None
    username: Optional[str] = None
    password: Optional[str] = None
    use_server_auth: bool = False


class CvatBoxInput(BaseModel):
    box: list[float] = Field(min_length=4, max_length=4)
    category: Optional[str] = None
    qc_flag: Optional[str] = None
    qc_note: Optional[str] = None

    @field_validator("qc_flag")
    @classmethod
    def _validate_flag(cls, v: Optional[str]) -> Optional[str]:
        if v is not None and v not in {"ok", "yolo_lost", "yolo_invented"}:
            raise ValueError("qc_flag must be ok, yolo_lost, or yolo_invented")
        return v


class CvatItemInput(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    image: str = Field(min_length=4)
    source: Optional[str] = None
    weather: Optional[str] = None
    human_decision: Optional[str] = None
    auto_decision: Optional[str] = None
    boxes: list[CvatBoxInput] = Field(default_factory=list)


class CvatExportRequest(CvatAuthPayload):
    project_id: Optional[int] = Field(None, ge=1)
    project_name: str = Field("WeatherGen QC", min_length=1, max_length=256)
    task_name: str = Field("WeatherGen Review Batch", min_length=1, max_length=256)
    image_quality: int = Field(92, ge=50, le=100)
    items: list[CvatItemInput] = Field(min_length=1, max_length=200)


# ---- Prepared QC Payload -------------------------------------------------------------


@dataclass(frozen=True)
class PreparedBox:
    category: str
    xyxy: tuple[float, float, float, float]
    qc_flag: str
    qc_note: str


@dataclass(frozen=True)
class PreparedFrame:
    filename: str
    jpeg: bytes
    width: int
    height: int
    source: Optional[str]
    weather: Optional[str]
    human_decision: Optional[str]
    auto_decision: Optional[str]
    boxes: tuple[PreparedBox, ...]
    has_lost: bool
    has_invented: bool


def prepare_frames(
    items: Sequence[CvatItemInput], *, image_quality: int = 92
) -> list[PreparedFrame]:
    """Normalize images, deduplicate filenames, and build Way 1 QC boxes/flags."""
    used_names: set[str] = set()
    frames: list[PreparedFrame] = []
    for idx, item in enumerate(items):
        base = safe_image_name(item.filename, idx)
        name = base
        suffix = 2
        while name in used_names:
            stem = os.path.splitext(base)[0]
            name = f"{stem}_{suffix}.jpg"
            suffix += 1
        used_names.add(name)

        jpeg, width, height = decode_normalize_jpeg(item.image, quality=image_quality)
        boxes: list[PreparedBox] = []
        has_lost = False
        has_invented = False
        for b in item.boxes:
            xyxy = clamp_box(b.box, width, height)
            if xyxy is None:
                continue
            flag = b.qc_flag or "ok"
            if flag == "yolo_lost":
                has_lost = True
            elif flag == "yolo_invented":
                has_invented = True
            boxes.append(
                PreparedBox(
                    category=map_category(b.category),
                    xyxy=xyxy,
                    qc_flag=flag,
                    qc_note=(b.qc_note or "").strip()[:200],
                )
            )
        frames.append(
            PreparedFrame(
                filename=name,
                jpeg=jpeg,
                width=width,
                height=height,
                source=item.source,
                weather=item.weather,
                human_decision=item.human_decision,
                auto_decision=item.auto_decision,
                boxes=tuple(boxes),
                has_lost=has_lost,
                has_invented=has_invented,
            )
        )
    return frames


def build_coco_backup_zip(frames: Sequence[PreparedFrame]) -> bytes:
    """Create a self-contained COCO 1.0 ZIP archive with Way 1 qc_flag / qc_note attributes."""
    categories = [
        {"id": i, "name": cat, "supercategory": "object"}
        for i, cat in enumerate((*BDD_CATEGORIES, "other"), 1)
    ]
    cat_ids = {c["name"]: c["id"] for c in categories}
    images = []
    annotations = []
    manifest = []
    buf = io.BytesIO()
    with ZipFile(buf, "w", ZIP_DEFLATED) as zf:
        for image_id, fr in enumerate(frames, 1):
            zf.writestr(f"images/default/{fr.filename}", fr.jpeg)
            images.append(
                {
                    "id": image_id,
                    "file_name": fr.filename,
                    "width": fr.width,
                    "height": fr.height,
                }
            )
            counts = {"ok": 0, "yolo_lost": 0, "yolo_invented": 0}
            for b in fr.boxes:
                counts[b.qc_flag] = counts.get(b.qc_flag, 0) + 1
                x1, y1, x2, y2 = b.xyxy
                w, h = round(x2 - x1, 2), round(y2 - y1, 2)
                annotations.append(
                    {
                        "id": len(annotations) + 1,
                        "image_id": image_id,
                        "category_id": cat_ids[b.category],
                        "bbox": [x1, y1, w, h],
                        "area": round(w * h, 2),
                        "iscrowd": 0,
                        "segmentation": [],
                        "attributes": {"qc_flag": b.qc_flag, "qc_note": b.qc_note},
                    }
                )
            manifest.append(
                {
                    "file_name": fr.filename,
                    "source": fr.source,
                    "weather": fr.weather,
                    "human_decision": fr.human_decision,
                    "auto_decision": fr.auto_decision,
                    "qc_counts": counts,
                }
            )
        coco = {
            "info": {"description": "WeatherGen QC Export (COCO 1.0 + YOLO lost/invented flags)"},
            "images": images,
            "annotations": annotations,
            "categories": categories,
        }
        zf.writestr("annotations/instances_default.json", json.dumps(coco, indent=2))
        zf.writestr("weather_manifest.json", json.dumps(manifest, indent=2))
        zf.writestr("cvat_labels.json", json.dumps(cvat_label_specs(), indent=2))
    return buf.getvalue()


# ---- HTTP Transport & CVAT REST API v2 Client ----------------------------------------


@dataclass(frozen=True)
class HttpResponse:
    status: int
    body: bytes
    headers: Mapping[str, str]

    def json(self) -> Any:
        if not self.body:
            return None
        return json.loads(self.body.decode("utf-8"))


Transport = Callable[[str, str, dict[str, str], Optional[bytes], float], HttpResponse]


def urllib_transport(
    method: str, url: str, headers: dict[str, str], body: Optional[bytes], timeout: float
) -> HttpResponse:
    """Default HTTPS/HTTP transport using Python stdlib urllib (zero extra deps)."""
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return HttpResponse(resp.status, resp.read(), dict(resp.headers))
    except urllib.error.HTTPError as e:
        return HttpResponse(e.code, e.read(), dict(e.headers or ()))
    except (TimeoutError, socket.timeout) as e:
        raise CvatTimeoutError(f"CVAT request timed out after {int(timeout)}s.") from e
    except urllib.error.URLError as e:
        if isinstance(e.reason, (TimeoutError, socket.timeout)):
            raise CvatTimeoutError(f"CVAT request timed out after {int(timeout)}s.") from e
        raise CvatConnectionError(f"Could not reach CVAT server: {e.reason}") from e


def encode_multipart(
    fields: Sequence[tuple[str, str]], files: Sequence[tuple[str, str, bytes, str]]
) -> tuple[str, bytes]:
    """Encode multipart/form-data payload without external packages."""
    boundary = f"----WeatherGenCVAT{uuid.uuid4().hex}"
    chunks: list[bytes] = []
    for name, val in fields:
        chunks.append(
            (
                f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{val}\r\n'
            ).encode("utf-8")
        )
    for field_name, filename, content, content_type in files:
        header = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'
            f"Content-Type: {content_type}\r\n\r\n"
        ).encode("utf-8")
        chunks.append(header + content + b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("utf-8"))
    return f"multipart/form-data; boundary={boundary}", b"".join(chunks)


def _extract_error_detail(resp: HttpResponse) -> str:
    try:
        data = resp.json()
        if isinstance(data, dict):
            for key in ("detail", "message", "non_field_errors", "error"):
                if key in data and data[key]:
                    val = data[key]
                    return "; ".join(str(v) for v in val) if isinstance(val, list) else str(val)
            return json.dumps(data, ensure_ascii=False)[:300]
        if isinstance(data, list) and data:
            return "; ".join(str(x) for x in data)[:300]
    except Exception:
        pass
    text = resp.body.decode("utf-8", errors="replace").strip()
    return text[:300] or f"HTTP {resp.status}"


class CvatClient:
    """Stateless per-request CVAT Online REST API v2 client."""

    def __init__(
        self,
        base_url: str,
        *,
        auth_header: Optional[str] = None,
        transport: Transport = urllib_transport,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self.base_url = normalize_cvat_url(base_url)
        self.auth_header = auth_header
        self._transport = transport
        self._sleep = sleep_fn

    def _request(
        self,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        raw_body: Optional[bytes] = None,
        content_type: Optional[str] = None,
        timeout: float = 30.0,
        auth_override: Optional[str] = None,
    ) -> HttpResponse:
        url = path if path.startswith("http") else f"{self.base_url}{path}"
        headers: dict[str, str] = {"Accept": "application/vnd.cvat+json, application/json"}
        auth = auth_override if auth_override is not None else self.auth_header
        if auth:
            headers["Authorization"] = auth
        body = raw_body
        if json_body is not None:
            body = json.dumps(json_body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        elif content_type:
            headers["Content-Type"] = content_type

        resp = self._transport(method, url, headers, body, timeout)
        if resp.status == 429:
            raise CvatRateLimitError(
                "CVAT rate limit reached (HTTP 429). Please wait a moment and retry."
            )
        if resp.status in (401, 403):
            detail = _extract_error_detail(resp)
            raise CvatAuthError(
                f"CVAT authentication failed ({resp.status}: {detail}). "
                "If your token expired or you log in via GitHub, "
                f"create a new Personal Access Token at {self.base_url}/profile."
            )
        if resp.status >= 400:
            detail = _extract_error_detail(resp)
            hint = ""
            if "limit" in detail.lower() or "quota" in detail.lower():
                hint = (
                    " (CVAT Free Tier quota reached — reuse an existing project "
                    "or download the COCO 1.0 .zip backup.)"
                )
            raise CvatError(f"CVAT API error ({resp.status}): {detail}{hint}", status_code=502)
        return resp

    @classmethod
    def authenticate(
        cls,
        payload: CvatAuthPayload,
        *,
        transport: Transport = urllib_transport,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> tuple["CvatClient", dict[str, Any]]:
        """Authenticate with PAT (Bearer/Token) or username+password; return (client, user_info)."""
        base_url = normalize_cvat_url(payload.cvat_url)
        token = (payload.token or "").strip()
        username = (payload.username or "").strip()
        password = payload.password or ""

        if payload.use_server_auth and not token and not (username and password):
            token = os.getenv("CVAT_TOKEN", "").strip()
            username = os.getenv("CVAT_USERNAME", "").strip()
            password = os.getenv("CVAT_PASSWORD", "")
            if not token and not (username and password):
                raise CvatConfigError(
                    "Server CVAT credentials are not configured. "
                    "Enter your CVAT Personal Access Token instead."
                )

        client = cls(base_url, transport=transport, sleep_fn=sleep_fn)

        if token:
            # GitHub/OAuth CVAT Cloud accounts use Personal Access Tokens (Bearer, fallback Token).
            last_err: Optional[CvatAuthError] = None
            for scheme in ("Bearer", "Token"):
                header = token if token.startswith(("Bearer ", "Token ")) else f"{scheme} {token}"
                try:
                    user = client._request("GET", "/api/users/self", auth_override=header).json()
                    client.auth_header = header
                    return client, user
                except CvatAuthError as e:
                    last_err = e
                    if token.startswith(("Bearer ", "Token ")):
                        break
            assert last_err is not None
            raise last_err

        if username and password:
            try:
                login_res = client._request(
                    "POST",
                    "/api/auth/login",
                    json_body={"username": username, "password": password},
                ).json()
            except CvatError as e:
                raise CvatAuthError(
                    f"CVAT username/password login failed ({e}). "
                    f"Note: accounts linked with GitHub (e.g. {base_url}/profile) "
                    "must use a Personal Access Token."
                ) from e
            key = (login_res or {}).get("key")
            if not key:
                raise CvatAuthError("CVAT login did not return a session token.")
            client.auth_header = f"Token {key}"
            user = client._request("GET", "/api/users/self").json()
            return client, user

        raise CvatConfigError(
            "Provide a CVAT Personal Access Token "
            f"(recommended for GitHub login at {base_url}/profile) or username/password."
        )

    def list_projects(self, *, page_size: int = 50) -> list[dict[str, Any]]:
        res = self._request("GET", f"/api/projects?page_size={page_size}").json() or {}
        return [
            {
                "id": p["id"],
                "name": p["name"],
                "url": f"{self.base_url}/projects/{p['id']}",
            }
            for p in res.get("results", [])
        ]

    def ensure_project(
        self, *, project_id: Optional[int], project_name: str
    ) -> tuple[int, str, bool]:
        """Return (project_id, project_name, created_new)."""
        if project_id is not None:
            proj = self._request("GET", f"/api/projects/{project_id}").json()
            return int(proj["id"]), str(proj["name"]), False
        proj = self._request(
            "POST",
            "/api/projects",
            json_body={"name": project_name, "labels": cvat_label_specs()},
        ).json()
        return int(proj["id"]), str(proj["name"]), True

    def _task_labels(self, task_id: int) -> dict[str, tuple[int, dict[str, int]]]:
        res = self._request("GET", f"/api/labels?task_id={task_id}&page_size=100").json() or {}
        mapping: dict[str, tuple[int, dict[str, int]]] = {}
        for lbl in res.get("results", []):
            attrs = {a["name"]: int(a["id"]) for a in lbl.get("attributes", [])}
            mapping[str(lbl["name"]).lower()] = (int(lbl["id"]), attrs)
        return mapping

    def _wait_request(self, rq_id: str, *, max_wait_s: float = 180.0) -> dict[str, Any]:
        deadline = time.monotonic() + max_wait_s
        interval = 1.0
        while True:
            req = self._request("GET", f"/api/requests/{urllib.parse.quote(rq_id)}").json() or {}
            status = str(req.get("status", "")).lower()
            if status == "finished":
                return req
            if status == "failed":
                msg = req.get("message") or "CVAT background job failed"
                raise CvatError(f"CVAT processing failed: {msg}")
            if time.monotonic() >= deadline:
                raise CvatTimeoutError("Timed out waiting for CVAT to process uploaded images.")
            self._sleep(interval)
            interval = min(3.0, interval + 0.5)

    def _delete_task_best_effort(self, task_id: int) -> None:
        try:
            self._request("DELETE", f"/api/tasks/{task_id}", timeout=15.0)
        except Exception:
            pass

    def push_task(
        self,
        *,
        project_id: Optional[int],
        project_name: str,
        task_name: str,
        image_quality: int,
        frames: Sequence[PreparedFrame],
    ) -> dict[str, Any]:
        """Create a CVAT Task inside a Project, upload images, and attach Way 1 QC annotations."""
        pid, pname, created_project = self.ensure_project(
            project_id=project_id, project_name=project_name
        )

        if not created_project:
            proj_labels = (
                self._request("GET", f"/api/labels?project_id={pid}&page_size=100").json() or {}
            )
            existing_results = proj_labels.get("results", [])
            existing_names = {str(lbl["name"]).lower() for lbl in existing_results}
            missing_specs = [
                spec for spec in cvat_label_specs() if spec["name"].lower() not in existing_names
            ]
            if missing_specs:
                merged_labels = [
                    {"id": lbl["id"], "name": lbl["name"], "type": lbl.get("type", "rectangle")}
                    for lbl in existing_results
                ] + missing_specs
                self._request("PATCH", f"/api/projects/{pid}", json_body={"labels": merged_labels})

        task = self._request(
            "POST", "/api/tasks", json_body={"name": task_name, "project_id": pid}
        ).json()
        task_id = int(task["id"])

        try:
            label_map = self._task_labels(task_id)

            fields = [
                ("image_quality", str(image_quality)),
                ("use_zip_chunks", "true"),
                ("use_cache", "true"),
                ("sorting_method", "lexicographical"),
            ]
            files = [("client_files", fr.filename, fr.jpeg, "image/jpeg") for fr in frames]
            content_type, body = encode_multipart(fields, files)
            upload_res = self._request(
                "POST",
                f"/api/tasks/{task_id}/data",
                raw_body=body,
                content_type=content_type,
                timeout=120.0,
            ).json()
            if isinstance(upload_res, dict) and upload_res.get("rq_id"):
                self._wait_request(str(upload_res["rq_id"]))

            meta = self._request("GET", f"/api/tasks/{task_id}/data/meta").json() or {}
            frame_index_by_name = {
                os.path.basename(str(f["name"])): idx
                for idx, f in enumerate(meta.get("frames", []))
            }

            shapes: list[dict[str, Any]] = []
            tags: list[dict[str, Any]] = []
            counts = {"ok": 0, "yolo_lost": 0, "yolo_invented": 0}

            for idx, fr in enumerate(frames):
                frame_idx = frame_index_by_name.get(fr.filename, idx)
                for b in fr.boxes:
                    counts[b.qc_flag] = counts.get(b.qc_flag, 0) + 1
                    lbl_entry = label_map.get(b.category) or label_map.get("other")
                    if lbl_entry is None:
                        continue
                    label_id, attrs = lbl_entry
                    attr_vals = []
                    if "qc_flag" in attrs:
                        attr_vals.append({"spec_id": attrs["qc_flag"], "value": b.qc_flag})
                    if "qc_note" in attrs and b.qc_note:
                        attr_vals.append({"spec_id": attrs["qc_note"], "value": b.qc_note})
                    shapes.append(
                        {
                            "frame": frame_idx,
                            "label_id": label_id,
                            "type": "rectangle",
                            "occluded": False,
                            "outside": False,
                            "z_order": 0,
                            "rotation": 0.0,
                            "points": list(b.xyxy),
                            "source": "auto" if b.qc_flag != "ok" else "manual",
                            "attributes": attr_vals,
                        }
                    )
                if fr.has_lost and QC_LOST_TAG in label_map:
                    tags.append(
                        {
                            "frame": frame_idx,
                            "label_id": label_map[QC_LOST_TAG][0],
                            "source": "auto",
                        }
                    )
                if fr.has_invented and QC_INVENTED_TAG in label_map:
                    tags.append(
                        {
                            "frame": frame_idx,
                            "label_id": label_map[QC_INVENTED_TAG][0],
                            "source": "auto",
                        }
                    )

            # Chunk annotation writes to stay well under server body limits.
            chunk_size = 500
            for i in range(0, max(1, len(shapes)), chunk_size):
                batch_shapes = shapes[i : i + chunk_size]
                batch_tags = tags if i == 0 else []
                if not batch_shapes and not batch_tags:
                    continue
                self._request(
                    "PATCH",
                    f"/api/tasks/{task_id}/annotations?action=create",
                    json_body={"shapes": batch_shapes, "tracks": [], "tags": batch_tags},
                    timeout=60.0,
                )

            return {
                "project_id": pid,
                "project_name": pname,
                "created_project": created_project,
                "project_url": f"{self.base_url}/projects/{pid}",
                "task_id": task_id,
                "task_name": task_name,
                "task_url": f"{self.base_url}/tasks/{task_id}",
                "uploaded_images": len(frames),
                "shapes_total": len(shapes),
                "tags_total": len(tags),
                "qc_counts": counts,
            }
        except Exception:
            self._delete_task_best_effort(task_id)
            raise
