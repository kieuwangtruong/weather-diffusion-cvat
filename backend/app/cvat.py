"""The link with CVAT (REST API v2): app.cvat.ai or your own server.

Pushes the images kept in the review queue to a CVAT project: one task per push, every label as
a rectangle with a qc_flag attribute, and a tag on each frame where YOLO lost a labeled object or
found a new one. The tags say how many and which, so a reviewer can filter the frames to open.
The same content can be downloaded as a COCO 1.0 zip. Checked against CVAT 2.82.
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
from collections import Counter
from dataclasses import dataclass
from typing import Any, Callable, Literal, Mapping, Optional, Sequence
from zipfile import ZIP_DEFLATED, ZipFile

from PIL import Image, ImageOps, UnidentifiedImageError
from pydantic import BaseModel, Field

DEFAULT_CVAT_URL = "https://app.cvat.ai"
LOCAL_CVAT_URL = "http://localhost:8080"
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
# qc_flag of a box: checked and kept (or fixed by a person), lost, new, or a label the detector
# could not check (a class it does not know, or missed on the original photo already)
QC_FLAGS = ("ok", "yolo_lost", "yolo_invented", "unchecked")
QC_TAGS = {"yolo_lost": QC_LOST_TAG, "yolo_invented": QC_INVENTED_TAG}

MAX_IMAGE_B64 = 20 * 1024 * 1024  # characters of one base64 image
UPLOAD_BATCH_BYTES = 20 * 1024 * 1024  # images sent to CVAT in one request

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


class CvatPermissionError(CvatError):
    status_code = 403


class CvatRateLimitError(CvatError):
    status_code = 429


class CvatTimeoutError(CvatError):
    status_code = 504


class CvatConnectionError(CvatError):
    status_code = 502


def normalize_cvat_url(raw_url: str) -> str:
    """A CVAT base URL: http(s)://host[:port][/path], without /api or /profile at the end."""
    parsed = urllib.parse.urlparse(raw_url.strip().rstrip("/"))
    if parsed.scheme not in {"http", "https"} or not parsed.netloc or "@" in parsed.netloc:
        raise CvatConfigError(
            "CVAT URL must start with http:// or https:// (for example https://app.cvat.ai)."
        )
    path = parsed.path.rstrip("/")
    for suffix in ("/profile", "/api"):  # a pasted profile page or API address
        path = path.removesuffix(suffix)
    return urllib.parse.urlunparse((parsed.scheme, parsed.netloc.lower(), path, "", "", ""))


def default_cvat_url() -> str:
    return normalize_cvat_url(os.getenv("CVAT_URL", "").strip() or DEFAULT_CVAT_URL)


def allowed_cvat_urls() -> list[str]:
    """The CVAT servers this backend may call: CVAT_URL first, then CVAT_ALLOWED_URLS (comma
    separated; default CVAT Online and a CVAT on this computer). The API is open to anyone who
    has its address, so it must not fetch any URL it is given."""
    raw = os.getenv("CVAT_ALLOWED_URLS", f"{DEFAULT_CVAT_URL},{LOCAL_CVAT_URL}")
    urls = [default_cvat_url(), *(normalize_cvat_url(u) for u in raw.split(",") if u.strip())]
    return list(dict.fromkeys(urls))


def checked_cvat_url(raw_url: Optional[str]) -> str:
    """The requested CVAT server (the default one when empty), if it is an allowed one."""
    if not (raw_url or "").strip():
        return default_cvat_url()
    url = normalize_cvat_url(raw_url)
    if url not in allowed_cvat_urls():
        raise CvatConfigError(
            f"{url} is not an allowed CVAT server ({', '.join(allowed_cvat_urls())}). "
            "Add it to CVAT_ALLOWED_URLS on the backend."
        )
    return url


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


def decode_normalize_jpeg(image_b64: str) -> tuple[bytes, int, int]:
    """Base64 image data as upright RGB JPEG: (bytes, width, height). An image that already is
    one keeps its bytes, so pushing it does not compress it a second time."""
    raw = image_b64.split(",", 1)[-1] if image_b64.startswith("data:") else image_b64
    try:
        decoded = base64.b64decode(raw, validate=True)
    except ValueError as e:
        raise CvatConfigError("Invalid base64 image payload.") from e
    try:
        with Image.open(io.BytesIO(decoded)) as im:
            im.load()
            if im.format == "JPEG" and im.mode == "RGB" and im.getexif().get(0x0112, 1) == 1:
                return decoded, *im.size
            upright = ImageOps.exif_transpose(im).convert("RGB")
            buf = io.BytesIO()
            upright.save(buf, format="JPEG", quality=95)
            return buf.getvalue(), *upright.size
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError) as e:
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
    """The labels of a WeatherGen project: the BDD100K boxes, each with qc_flag and qc_note, and
    the two frame tags (YOLO lost / new objects)."""
    qc_attrs = [
        {
            "name": "qc_flag",
            "mutable": True,
            "input_type": "select",
            "default_value": "ok",
            "values": list(QC_FLAGS),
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
    # what a frame's tag says: how many objects and which ("car x2, pedestrian x1")
    tag_attrs = [
        {
            "name": name,
            "mutable": True,
            "input_type": "text",
            "default_value": "",
            "values": [""],
        }
        for name in ("count", "objects")
    ]
    labels.extend(
        {"name": tag, "color": _LABEL_COLORS[tag], "type": "tag", "attributes": tag_attrs}
        for tag in QC_TAGS.values()
    )
    return labels


# ---- Request / Response Pydantic Schemas ---------------------------------------------


class CvatAuthPayload(BaseModel):
    cvat_url: Optional[str] = None
    token: Optional[str] = None
    username: Optional[str] = None
    password: Optional[str] = None


class CvatBoxInput(BaseModel):
    box: list[float] = Field(min_length=4, max_length=4)
    category: Optional[str] = None
    qc_flag: Literal["ok", "yolo_lost", "yolo_invented", "unchecked"] = "ok"
    qc_note: Optional[str] = None


class CvatItemInput(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    image: str = Field(min_length=4, max_length=MAX_IMAGE_B64)  # base64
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

    def tags(self) -> list[tuple[str, int, str]]:
        """(tag, count, objects) for each QC tag this frame needs."""
        out = []
        for flag, tag in QC_TAGS.items():
            names = Counter(b.category for b in self.boxes if b.qc_flag == flag)
            if names:
                listed = ", ".join(f"{name} x{n}" for name, n in names.most_common())
                out.append((tag, names.total(), listed))
        return out


def prepare_frames(items: Sequence[CvatItemInput]) -> list[PreparedFrame]:
    """The images to push: upright JPEGs with unique file names and boxes inside the image."""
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

        jpeg, width, height = decode_normalize_jpeg(item.image)
        boxes: list[PreparedBox] = []
        for b in item.boxes:
            xyxy = clamp_box(b.box, width, height)
            if xyxy is None:
                continue
            boxes.append(
                PreparedBox(
                    category=map_category(b.category),
                    xyxy=xyxy,
                    qc_flag=b.qc_flag,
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
            )
        )
    return frames


def build_coco_backup_zip(frames: Sequence[PreparedFrame]) -> bytes:
    """Create a self-contained COCO 1.0 zip, each box with its qc_flag / qc_note."""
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
            counts = dict.fromkeys(QC_FLAGS, 0)
            for b in fr.boxes:
                counts[b.qc_flag] += 1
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


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would resend the CVAT token to wherever it points: report it instead."""

    def redirect_request(self, *args, **kwargs):
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def urllib_transport(
    method: str, url: str, headers: dict[str, str], body: Optional[bytes], timeout: float
) -> HttpResponse:
    """Default HTTPS/HTTP transport using Python stdlib urllib (zero extra deps)."""
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with _opener.open(req, timeout=timeout) as resp:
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
    """CVAT REST API v2 client for one request; keeps nothing."""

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
        extra_headers: Optional[dict[str, str]] = None,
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
        headers.update(extra_headers or {})

        resp = self._transport(method, url, headers, body, timeout)
        if resp.status == 429:
            raise CvatRateLimitError(
                "CVAT rate limit reached (HTTP 429). Please wait a moment and retry."
            )
        if resp.status == 403:
            raise CvatPermissionError(
                f"CVAT does not allow this (403: {_extract_error_detail(resp)}). Check the "
                "token is not read-only, your role in the project and your plan's limits."
            )
        if 300 <= resp.status < 400:
            raise CvatError(f"{self.base_url} redirects elsewhere; use CVAT's final address.")
        if resp.status == 401:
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
        base_url = checked_cvat_url(payload.cvat_url)
        token = (payload.token or "").strip()
        username = (payload.username or "").strip()
        password = payload.password or ""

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

    def list_projects(self, *, page_size: int = 100) -> list[dict[str, Any]]:
        """The projects the user sees, newest first."""
        res = self._request("GET", f"/api/projects?sort=-id&page_size={page_size}").json() or {}
        return [self._project(p) for p in res.get("results", [])]

    def _project(self, p: Mapping[str, Any]) -> dict[str, Any]:
        pid = int(p["id"])
        return {"id": pid, "name": str(p["name"]), "url": f"{self.base_url}/projects/{pid}"}

    def create_project(self, name: str) -> dict[str, Any]:
        """A new project with the BDD100K labels and the QC tags."""
        return self._project(
            self._request(
                "POST", "/api/projects", json_body={"name": name, "labels": cvat_label_specs()}
            ).json()
        )

    def _existing_project(self, project_id: int) -> dict[str, Any]:
        """A project of the user, after adding the labels and QC attributes it lacks."""
        project = self._project(self._request("GET", f"/api/projects/{project_id}").json())
        res = self._request("GET", f"/api/labels?project_id={project_id}&page_size=500").json()
        existing = {str(lbl["name"]).lower(): lbl for lbl in (res or {}).get("results", [])}
        changes = []
        for spec in cvat_label_specs():
            old = existing.get(spec["name"])
            if old is None:
                changes.append(spec)
                continue
            if old.get("type", "any") not in ("any", spec["type"]):
                raise CvatConfigError(
                    f"Project #{project_id} has the label '{old['name']}' as {old['type']}, not "
                    f"{spec['type']}. Choose another project or create a new one."
                )
            attributes = self._missing_attributes(old, spec)
            if attributes:
                changes.append({"id": old["id"], "name": old["name"], "attributes": attributes})
        if changes:
            self._request("PATCH", f"/api/projects/{project_id}", json_body={"labels": changes})
        return project

    @staticmethod
    def _missing_attributes(old: Mapping[str, Any], spec: Mapping[str, Any]) -> list[dict]:
        """Attributes of spec to add to an existing label, and select values to append."""
        have = {a["name"]: a for a in old.get("attributes", [])}
        out = []
        for attr in spec["attributes"]:
            mine = have.get(attr["name"])
            if mine is None:
                out.append(attr)
            elif mine.get("input_type") == "select":
                values = list(mine.get("values", []))
                more = [v for v in attr["values"] if v not in values]
                if more:
                    out.append({**mine, "values": values + more})
        return out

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

    def _all(self, path: str) -> list[dict[str, Any]]:
        """Every row of a paged CVAT list."""
        rows: list[dict[str, Any]] = []
        page = 1
        while True:
            res = self._request("GET", f"{path}&page_size=100&page={page}").json() or {}
            rows += res.get("results", [])
            if not res.get("next"):
                return rows
            page += 1

    def pull_task(self, task_id: int) -> dict[str, Any]:
        """The labels of a task as they are in CVAT now: for each image its boxes, whether its
        job is marked Completed ("reviewed"), and whether the frame was deleted there."""
        task = self._request("GET", f"/api/tasks/{task_id}").json()
        labels = {x["id"]: x["name"] for x in self._all(f"/api/labels?task_id={task_id}")}
        meta = self._request("GET", f"/api/tasks/{task_id}/data/meta").json()
        jobs = [
            j
            for j in self._all(f"/api/jobs?task_id={task_id}")
            if j.get("type", "annotation") == "annotation"
        ]
        deleted = set(meta.get("deleted_frames") or [])
        data = self._request("GET", f"/api/tasks/{task_id}/annotations", timeout=60.0).json()
        if data.get("tracks"):
            raise CvatConfigError(f"Task #{task_id} has tracks; only boxes per image are read.")

        boxes: dict[int, list[dict[str, Any]]] = {}
        for shape in data.get("shapes", []):
            if shape["type"] != "rectangle" or shape.get("rotation"):
                raise CvatConfigError(
                    f"Task #{task_id}, frame {shape['frame']}: only upright rectangles are read."
                )
            boxes.setdefault(shape["frame"], []).append(
                {"category": map_category(labels[shape["label_id"]]), "box": shape["points"]}
            )
        frames = []
        for i, f in enumerate(meta["frames"]):
            states = [j["state"] for j in jobs if j["start_frame"] <= i <= j["stop_frame"]]
            frames.append(
                {
                    "filename": os.path.basename(str(f["name"])),
                    "reviewed": bool(states) and all(s == "completed" for s in states),
                    "deleted": i in deleted,
                    "boxes": boxes.get(i, []),
                }
            )
        return {"task_id": task_id, "name": task["name"], "frames": frames}

    def _upload_images(
        self, task_id: int, frames: Sequence[PreparedFrame], image_quality: int
    ) -> None:
        """Send the images in requests of limited size (CVAT's Upload-Start / -Multiple /
        -Finish protocol), then wait until CVAT has made the task's frames."""
        path = f"/api/tasks/{task_id}/data"
        quality = ("image_quality", str(image_quality))

        def send(step: str, fields, files=()):
            content_type, body = encode_multipart(fields, files)
            return self._request(
                "POST",
                path,
                raw_body=body,
                content_type=content_type,
                timeout=120.0,
                extra_headers={step: "true"},
            )

        send("Upload-Start", [quality])
        batch: list[tuple[str, str, bytes, str]] = []
        size = 0
        for fr in frames:
            if batch and size + len(fr.jpeg) > UPLOAD_BATCH_BYTES:
                send("Upload-Multiple", [quality], batch)
                batch, size = [], 0
            # every file of a request needs its own field name
            batch.append((f"client_files[{len(batch)}]", fr.filename, fr.jpeg, "image/jpeg"))
            size += len(fr.jpeg)
        send("Upload-Multiple", [quality], batch)
        finished = send(
            "Upload-Finish",
            [
                quality,
                ("use_zip_chunks", "true"),
                ("use_cache", "true"),
                ("sorting_method", "lexicographical"),
            ],
        ).json()
        if isinstance(finished, dict) and finished.get("rq_id"):
            self._wait_request(str(finished["rq_id"]))

    def push_task(
        self,
        *,
        project_id: Optional[int],
        project_name: str,
        task_name: str,
        image_quality: int,
        frames: Sequence[PreparedFrame],
    ) -> dict[str, Any]:
        """Create a task with the images, their boxes and QC tags, in an existing project or a
        new one. A task that fails half way is deleted again."""
        created_project = project_id is None
        project = (
            self.create_project(project_name)
            if project_id is None
            else self._existing_project(project_id)
        )
        pid = project["id"]

        task = self._request(
            "POST", "/api/tasks", json_body={"name": task_name, "project_id": pid}
        ).json()
        task_id = int(task["id"])

        try:
            label_map = self._task_labels(task_id)

            self._upload_images(task_id, frames, image_quality)
            meta = self._request("GET", f"/api/tasks/{task_id}/data/meta").json() or {}
            frame_index_by_name = {
                os.path.basename(str(f["name"])): idx
                for idx, f in enumerate(meta.get("frames", []))
            }

            shapes: list[dict[str, Any]] = []
            tags: list[dict[str, Any]] = []
            counts = dict.fromkeys(QC_FLAGS, 0)

            def attributes(label: str, values: dict[str, str]) -> tuple[int, list[dict]]:
                """The label's id in this task, and its attribute values as CVAT wants them."""
                label_id, specs = label_map[label]
                return label_id, [
                    {"spec_id": specs[k], "value": v} for k, v in values.items() if k in specs
                ]

            for fr in frames:
                # never guess a frame: the boxes would land on another image
                frame_idx = frame_index_by_name.get(fr.filename)
                if frame_idx is None:
                    raise CvatError(f"CVAT did not import {fr.filename}.")
                for b in fr.boxes:
                    counts[b.qc_flag] += 1
                    label_id, attrs = attributes(
                        b.category, {"qc_flag": b.qc_flag, "qc_note": b.qc_note}
                    )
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
                            # only a new object comes from the detector
                            "source": "auto" if b.qc_flag == "yolo_invented" else "manual",
                            "attributes": attrs,
                        }
                    )
                for tag, count, objects in fr.tags():
                    label_id, attrs = attributes(tag, {"count": str(count), "objects": objects})
                    tags.append(
                        {
                            "frame": frame_idx,
                            "label_id": label_id,
                            "source": "auto",
                            "attributes": attrs,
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
                "project_name": project["name"],
                "created_project": created_project,
                "project_url": project["url"],
                "task_id": task_id,
                "task_name": task_name,
                "task_url": f"{self.base_url}/tasks/{task_id}",
                "uploaded_images": len(frames),
                "filenames": [fr.filename for fr in frames],  # in the order they were sent
                "shapes_total": len(shapes),
                "tags_total": len(tags),
                "qc_counts": counts,
            }
        except Exception:
            self._delete_task_best_effort(task_id)
            raise
