import base64
import io
import json
from zipfile import ZipFile

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.cvat import (
    CvatConfigError,
    CvatTimeoutError,
    HttpResponse,
    normalize_cvat_url,
)
from app.main import app, get_cvat_transport


def _b64_jpeg(w=320, h=180, color=(90, 120, 150)) -> str:
    buf = io.BytesIO()
    Image.new("RGB", (w, h), color).save(buf, format="JPEG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


class FakeCvatTransport:
    """In-memory mock of CVAT Online REST API v2 for unit/integration testing."""

    def __init__(self, *, fail_mode: str | None = None) -> None:
        self.fail_mode = fail_mode
        self.calls: list[tuple[str, str, dict[str, str]]] = []
        self.created_projects: list[dict] = []
        self.created_tasks: list[dict] = []
        self.deleted_tasks: list[int] = []
        self.uploaded_annotations: list[dict] = []
        self.rq_polls = 0

    def __call__(
        self, method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float
    ) -> HttpResponse:
        self.calls.append((method, url, headers))
        if self.fail_mode == "timeout":
            raise CvatTimeoutError("CVAT request timed out after 30s.")
        if self.fail_mode == "rate_limit":
            return HttpResponse(429, b'{"detail": "throttled"}', {})
        if self.fail_mode == "quota" and method == "POST" and url.endswith("/api/tasks"):
            return HttpResponse(400, b'{"detail": "Task quota limit exceeded"}', {})

        auth = headers.get("Authorization", "")
        if url.endswith("/api/users/self"):
            if auth != "Bearer valid-pat-token" and auth != "Token session-key-123":
                return HttpResponse(401, b'{"detail": "Invalid token"}', {})
            return HttpResponse(
                200,
                json.dumps(
                    {"id": 7, "username": "kieuwangtruong", "email": "t@example.com"}
                ).encode(),
                {},
            )

        if url.endswith("/api/auth/login"):
            payload = json.loads((body or b"{}").decode())
            if payload.get("username") == "okuser" and payload.get("password") == "okpass":
                return HttpResponse(200, json.dumps({"key": "session-key-123"}).encode(), {})
            return HttpResponse(400, b'{"non_field_errors": ["Unable to log in"]}', {})

        if "/api/projects?" in url and method == "GET":
            return HttpResponse(
                200,
                json.dumps({"results": [{"id": 10, "name": "Existing BDD"}]}).encode(),
                {},
            )

        if url.endswith("/api/projects/10") and method == "GET":
            return HttpResponse(
                200,
                json.dumps({"id": 10, "name": "Existing BDD"}).encode(),
                {},
            )

        if url.endswith("/api/projects/10") and method == "PATCH":
            return HttpResponse(200, json.dumps({"id": 10, "name": "Existing BDD"}).encode(), {})

        if url.endswith("/api/projects") and method == "POST":
            payload = json.loads((body or b"{}").decode())
            self.created_projects.append(payload)
            return HttpResponse(201, json.dumps({"id": 42, "name": payload["name"]}).encode(), {})

        if "/api/labels?" in url and method == "GET":
            results = []
            for idx, name in enumerate(
                ("car", "pedestrian", "other", "yolo_lost_warning", "yolo_invented_warning"), 1
            ):
                attrs = (
                    []
                    if "warning" in name
                    else [
                        {"id": idx * 10 + 1, "name": "qc_flag"},
                        {"id": idx * 10 + 2, "name": "qc_note"},
                    ]
                )
                results.append(
                    {
                        "id": idx,
                        "name": name,
                        "type": "tag" if "warning" in name else "rectangle",
                        "attributes": attrs,
                    }
                )
            return HttpResponse(200, json.dumps({"results": results}).encode(), {})

        if url.endswith("/api/tasks") and method == "POST":
            payload = json.loads((body or b"{}").decode())
            self.created_tasks.append(payload)
            return HttpResponse(201, json.dumps({"id": 99, "name": payload["name"]}).encode(), {})

        if url.endswith("/api/tasks/99") and method == "DELETE":
            self.deleted_tasks.append(99)
            return HttpResponse(204, b"", {})

        if url.endswith("/api/tasks/99/data") and method == "POST":
            if self.fail_mode == "upload_fail":
                return HttpResponse(500, b'{"detail": "Storage write failed"}', {})
            return HttpResponse(202, json.dumps({"rq_id": "rq-123"}).encode(), {})

        if url.endswith("/api/requests/rq-123") and method == "GET":
            self.rq_polls += 1
            status = "queued" if self.rq_polls == 1 else "finished"
            return HttpResponse(200, json.dumps({"status": status}).encode(), {})

        if url.endswith("/api/tasks/99/data/meta") and method == "GET":
            return HttpResponse(
                200,
                json.dumps({"frames": [{"name": "img_rain_s42.jpg"}]}).encode(),
                {},
            )

        if "/api/tasks/99/annotations" in url and method == "PATCH":
            payload = json.loads((body or b"{}").decode())
            self.uploaded_annotations.append(payload)
            return HttpResponse(200, b"{}", {})

        return HttpResponse(404, b'{"detail": "not found"}', {})


@pytest.fixture
def client():
    yield TestClient(app)
    app.dependency_overrides.clear()


def test_normalize_cvat_url_strips_profile_and_rejects_bad_scheme():
    assert normalize_cvat_url("https://app.cvat.ai/profile#profile") == "https://app.cvat.ai"
    assert normalize_cvat_url("http://localhost:8080/api/") == "http://localhost:8080"
    with pytest.raises(CvatConfigError):
        normalize_cvat_url("ftp://app.cvat.ai")


def test_cvat_config_never_exposes_secret_values(monkeypatch, client):
    monkeypatch.setenv("CVAT_TOKEN", "super-secret-value")
    r = client.get("/api/cvat/config")
    assert r.status_code == 200
    body = r.json()
    assert body["server_auth_configured"] is True
    assert "super-secret-value" not in r.text


def test_cvat_auth_check_bearer_and_invalid_errors(client):
    fake = FakeCvatTransport()
    app.dependency_overrides[get_cvat_transport] = lambda: fake

    ok = client.post(
        "/api/cvat/auth-check",
        json={"cvat_url": "https://app.cvat.ai/profile#profile", "token": "valid-pat-token"},
    )
    assert ok.status_code == 200
    assert ok.json()["user"]["username"] == "kieuwangtruong"
    assert ok.json()["cvat_url"] == "https://app.cvat.ai"
    assert ok.json()["projects"][0]["id"] == 10

    bad = client.post(
        "/api/cvat/auth-check",
        json={"cvat_url": "https://app.cvat.ai", "token": "expired-token"},
    )
    assert bad.status_code == 401
    assert "Personal Access Token" in bad.json()["detail"]

    oauth_pw = client.post(
        "/api/cvat/auth-check",
        json={"cvat_url": "https://app.cvat.ai", "username": "kieuwangtruong", "password": "wrong"},
    )
    assert oauth_pw.status_code == 401
    assert "GitHub" in oauth_pw.json()["detail"]


def test_cvat_export_task_pushes_way1_flags_and_tags(client):
    fake = FakeCvatTransport()
    app.dependency_overrides[get_cvat_transport] = lambda: fake

    res = client.post(
        "/api/cvat/export-task",
        json={
            "cvat_url": "https://app.cvat.ai",
            "token": "valid-pat-token",
            "project_name": "WeatherGen Rain Pilot",
            "task_name": "Rain Batch 01",
            "items": [
                {
                    "filename": "img_rain_s42.jpg",
                    "image": _b64_jpeg(),
                    "source": "img.jpg",
                    "weather": "rain",
                    "human_decision": "keep",
                    "auto_decision": "review",
                    "boxes": [
                        {
                            "box": [10, 20, 100, 120],
                            "category": "car",
                            "qc_flag": "ok",
                            "qc_note": "IoU=0.88",
                        },
                        {
                            "box": [130, 40, 200, 110],
                            "category": "car",
                            "qc_flag": "yolo_lost",
                            "qc_note": "YOLO missed",
                        },
                        {
                            "box": [220, 50, 290, 140],
                            "category": "person",
                            "qc_flag": "yolo_invented",
                            "qc_note": "score=0.81",
                        },
                    ],
                }
            ],
        },
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["project_id"] == 42
    assert body["task_id"] == 99
    assert body["task_url"] == "https://app.cvat.ai/tasks/99"
    assert body["qc_counts"] == {"ok": 1, "yolo_lost": 1, "yolo_invented": 1}
    assert body["shapes_total"] == 3
    assert body["tags_total"] == 2  # both lost and invented frame warning tags

    pushed = fake.uploaded_annotations[0]
    assert len(pushed["shapes"]) == 3
    assert len(pushed["tags"]) == 2
    # COCO 'person' mapped to BDD 'pedestrian' (label_id=2)
    assert pushed["shapes"][2]["label_id"] == 2
    assert pushed["shapes"][1]["source"] == "auto"


def test_cvat_export_cleans_up_task_on_upload_failure_and_handles_timeout_quota(client):
    fake_fail = FakeCvatTransport(fail_mode="upload_fail")
    app.dependency_overrides[get_cvat_transport] = lambda: fake_fail
    r1 = client.post(
        "/api/cvat/export-task",
        json={
            "token": "valid-pat-token",
            "items": [{"filename": "a.jpg", "image": _b64_jpeg(), "boxes": []}],
        },
    )
    assert r1.status_code == 502
    assert fake_fail.deleted_tasks == [99]  # orphan empty task cleaned up

    app.dependency_overrides[get_cvat_transport] = lambda: FakeCvatTransport(fail_mode="timeout")
    r2 = client.post("/api/cvat/auth-check", json={"token": "valid-pat-token"})
    assert r2.status_code == 504

    app.dependency_overrides[get_cvat_transport] = lambda: FakeCvatTransport(fail_mode="quota")
    r3 = client.post(
        "/api/cvat/export-task",
        json={
            "token": "valid-pat-token",
            "items": [{"filename": "a.jpg", "image": _b64_jpeg(), "boxes": []}],
        },
    )
    assert r3.status_code == 502
    assert "Free Tier quota" in r3.json()["detail"]


def test_cvat_coco_zip_backup_contains_qc_attributes(client):
    r = client.post(
        "/api/cvat/coco-zip",
        json={
            "items": [
                {
                    "filename": "frame 01.png",
                    "image": _b64_jpeg(),
                    "weather": "snow",
                    "boxes": [
                        {
                            "box": [10, 10, 60, 60],
                            "category": "car",
                            "qc_flag": "yolo_lost",
                            "qc_note": "missed",
                        }
                    ],
                }
            ]
        },
    )
    assert r.status_code == 200
    assert r.headers["content-type"] == "application/zip"
    with ZipFile(io.BytesIO(r.content)) as zf:
        names = set(zf.namelist())
        assert "annotations/instances_default.json" in names
        assert "images/default/frame_01.jpg" in names
        assert "cvat_labels.json" in names
        coco = json.loads(zf.read("annotations/instances_default.json"))
        assert coco["annotations"][0]["attributes"] == {"qc_flag": "yolo_lost", "qc_note": "missed"}
