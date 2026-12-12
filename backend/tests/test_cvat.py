import base64
import io
import json
import re
from zipfile import ZipFile

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.cvat import (
    CvatConfigError,
    CvatTimeoutError,
    HttpResponse,
    checked_cvat_url,
    cvat_label_specs,
    normalize_cvat_url,
)
from app.cvat_api import get_cvat_transport
from app.cvat_bridge import app as bridge_app
from app.main import app


def _b64_jpeg(w=320, h=180, color=(90, 120, 150)) -> str:
    buf = io.BytesIO()
    Image.new("RGB", (w, h), color).save(buf, format="JPEG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


class FakeCvatTransport:
    """In-memory mock of CVAT Online REST API v2 for unit/integration testing."""

    def __init__(self, *, fail_mode: str | None = None, car_type: str = "rectangle") -> None:
        self.car_type = car_type
        self.fail_mode = fail_mode
        self.calls: list[tuple[str, str, dict[str, str]]] = []
        self.created_projects: list[dict] = []
        self.created_tasks: list[dict] = []
        self.deleted_tasks: list[int] = []
        self.uploaded_annotations: list[dict] = []
        self.rq_polls = 0
        self.uploads: list[tuple[str, bytes]] = []  # (protocol step, body)
        self.patched_labels: list[dict] = []

    def frame_names(self) -> list[str]:
        """The uploaded files, sorted by name as CVAT does."""
        found = [re.findall(rb'filename="([^"]+)"', body) for _, body in self.uploads]
        return sorted(name.decode() for names in found for name in names)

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
            self.patched_labels += json.loads((body or b"{}").decode())["labels"]
            return HttpResponse(200, json.dumps({"id": 10, "name": "Existing BDD"}).encode(), {})

        if url.endswith("/api/projects") and method == "POST":
            payload = json.loads((body or b"{}").decode())
            self.created_projects.append(payload)
            return HttpResponse(201, json.dumps({"id": 42, "name": payload["name"]}).encode(), {})

        if "/api/labels?project_id=10" in url:  # a project made by hand
            car = {"id": 1, "name": "car", "type": self.car_type, "attributes": []}
            return HttpResponse(200, json.dumps({"results": [car]}).encode(), {})

        if "/api/labels?task_id=" in url:
            results = [
                {
                    **spec,
                    "id": idx,
                    "attributes": [
                        {**a, "id": idx * 10 + k} for k, a in enumerate(spec["attributes"], 1)
                    ],
                }
                for idx, spec in enumerate(cvat_label_specs(), 1)
            ]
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
            step = next(h for h in headers if h.startswith("Upload-"))
            self.uploads.append((step, body or b""))
            reply = {"rq_id": "rq-123"} if step == "Upload-Finish" else None
            return HttpResponse(202, json.dumps(reply).encode(), {})

        if url.endswith("/api/requests/rq-123") and method == "GET":
            self.rq_polls += 1
            status = "queued" if self.rq_polls == 1 else "finished"
            return HttpResponse(200, json.dumps({"status": status}).encode(), {})

        if url.endswith("/api/tasks/99/data/meta") and method == "GET":
            return HttpResponse(
                200,
                json.dumps({"frames": [{"name": n} for n in self.frame_names()]}).encode(),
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


def test_only_allowed_cvat_servers_are_called(monkeypatch, client):
    fake = FakeCvatTransport()
    app.dependency_overrides[get_cvat_transport] = lambda: fake
    r = client.post(
        "/api/cvat/auth-check",
        json={"cvat_url": "http://169.254.169.254", "token": "valid-pat-token"},
    )
    assert r.status_code == 422
    assert fake.calls == []  # the token never left

    monkeypatch.setenv("CVAT_URL", "https://cvat.example.org/")
    assert client.get("/api/cvat/config").json() == {
        "default_url": "https://cvat.example.org",
        "allowed_urls": [
            "https://cvat.example.org",
            "https://app.cvat.ai",
            "http://localhost:8080",
        ],
    }
    assert checked_cvat_url("") == "https://cvat.example.org"


def test_bridge_serves_the_cvat_routes_without_the_generator():
    with TestClient(bridge_app) as c:
        assert c.get("/api/cvat/config").status_code == 200
        assert c.get("/api/health").json() == {"status": "ok"}
        assert c.post("/api/generate").status_code == 404


def test_password_login_returns_a_token_to_use_instead(client):
    app.dependency_overrides[get_cvat_transport] = lambda: FakeCvatTransport()
    r = client.post("/api/cvat/auth-check", json={"username": "okuser", "password": "okpass"})
    assert r.status_code == 200
    assert r.json()["token"] == "Token session-key-123"
    again = client.post("/api/cvat/auth-check", json={"token": r.json()["token"]})
    assert again.status_code == 200


def test_create_project_has_the_bdd_labels_and_qc_tags(client):
    fake = FakeCvatTransport()
    app.dependency_overrides[get_cvat_transport] = lambda: fake
    r = client.post("/api/cvat/projects", json={"token": "valid-pat-token", "name": "Rain QC"})
    assert r.status_code == 201
    assert r.json() == {"id": 42, "name": "Rain QC", "url": "https://app.cvat.ai/projects/42"}
    labels = {x["name"]: x for x in fake.created_projects[0]["labels"]}
    assert labels["traffic sign"]["type"] == "rectangle"
    assert "unchecked" in labels["car"]["attributes"][0]["values"]
    assert labels["yolo_lost_warning"]["type"] == "tag"
    assert [a["name"] for a in labels["yolo_lost_warning"]["attributes"]] == ["count", "objects"]


def _push(client, **fields):
    return client.post(
        "/api/cvat/export-task",
        json={
            "token": "valid-pat-token",
            "items": [{"filename": "a.jpg", "image": _b64_jpeg(), "boxes": []}],
            **fields,
        },
    )


def test_push_to_an_existing_project_adds_only_what_it_lacks(client):
    fake = FakeCvatTransport()
    app.dependency_overrides[get_cvat_transport] = lambda: fake
    assert _push(client, project_id=10).status_code == 200
    assert fake.created_projects == []
    car = next(x for x in fake.patched_labels if x["name"] == "car")
    assert car["id"] == 1
    assert [a["name"] for a in car["attributes"]] == ["qc_flag", "qc_note"]
    assert "yolo_invented_warning" in {x["name"] for x in fake.patched_labels}


def test_push_refuses_a_project_whose_labels_are_not_boxes(client):
    fake = FakeCvatTransport(car_type="polygon")
    app.dependency_overrides[get_cvat_transport] = lambda: fake
    r = _push(client, project_id=10)
    assert r.status_code == 422
    assert "polygon" in r.json()["detail"]
    assert fake.patched_labels == [] and fake.created_tasks == []


def test_images_go_up_in_batches_and_boxes_land_on_their_own_frame(client, monkeypatch):
    monkeypatch.setattr("app.cvat.UPLOAD_BATCH_BYTES", 1)  # one image per request
    fake = FakeCvatTransport()
    app.dependency_overrides[get_cvat_transport] = lambda: fake
    image = _b64_jpeg()
    items = [
        {"filename": name, "image": image, "boxes": [{"box": [x, 10, x + 20, 40]}]}
        for name, x in (("b.jpg", 100), ("a.jpg", 10))
    ]
    assert _push(client, items=items).status_code == 200
    steps = [step for step, _ in fake.uploads]
    assert steps == ["Upload-Start", "Upload-Multiple", "Upload-Multiple", "Upload-Finish"]
    # CVAT sorts by name: a.jpg is frame 0 although it was sent second
    shapes = fake.uploaded_annotations[0]["shapes"]
    assert {(s["frame"], s["points"][0]) for s in shapes} == {(1, 100), (0, 10)}
    # the JPEG is sent as it is, not compressed again
    assert base64.b64decode(image) in fake.uploads[1][1]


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
    assert body["qc_counts"] == {
        "ok": 1,
        "yolo_lost": 1,
        "yolo_invented": 1,
        "unchecked": 0,
    }
    assert body["shapes_total"] == 3
    assert body["tags_total"] == 2  # both lost and invented frame warning tags

    pushed = fake.uploaded_annotations[0]
    names = {i: spec["name"] for i, spec in enumerate(cvat_label_specs(), 1)}
    assert [names[x["label_id"]] for x in pushed["shapes"]] == ["car", "car", "pedestrian"]
    assert [x["source"] for x in pushed["shapes"]] == ["manual", "manual", "auto"]
    # each tag says how many objects and which, so the reviewer sees it without opening the boxes
    tags = {names[t["label_id"]]: [a["value"] for a in t["attributes"]] for t in pushed["tags"]}
    assert tags == {
        "yolo_lost_warning": ["1", "car x1"],
        "yolo_invented_warning": ["1", "pedestrian x1"],
    }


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
