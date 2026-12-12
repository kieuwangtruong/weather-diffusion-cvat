import base64
import csv
import io
import json
from zipfile import ZipFile

import pytest
from fastapi.testclient import TestClient
from test_cvat import FakeCvatTransport, _b64_jpeg

from app import trainset_cli
from app.cvat import HttpResponse, cvat_label_specs
from app.cvat_api import get_cvat_transport
from app.main import app
from app.trainset import Sample, build, condition, retained, split_of

RAIN_NIGHT = {"precipitation": 80, "cloudiness": 90, "sun_altitude_angle": -30}
CAR = ("car", (10.0, 10.0, 60.0, 50.0))
SIGN = ("traffic sign", (100.0, 10.0, 120.0, 30.0))


def jpeg(color=(90, 120, 150)) -> bytes:
    return base64.b64decode(_b64_jpeg(color=color))


def sample(name="a", photo="p", **fields) -> Sample:
    base = {"source": jpeg(), "target": jpeg((1, 2, 3)), "weather": RAIN_NIGHT}
    return Sample(
        name=name, photo=photo, **{**base, "original": (CAR,), "reviewed": (CAR,), **fields}
    )


def unpack(data: bytes):
    zf = ZipFile(io.BytesIO(data))
    rows = {r["name"]: r for r in csv.DictReader(io.StringIO(zf.read("samples.csv").decode()))}
    return zf, rows


def test_condition_is_read_from_the_sliders():
    assert condition(RAIN_NIGHT) == "rain_night"
    assert condition({"snow": 90, "cloudiness": 100, "sun_altitude_angle": -5}) == "snow_dusk"
    assert condition({"sun_altitude_angle": 45}) == "clear_day"


def test_reviewed_boxes_decide_what_is_kept():
    moved = ("truck", (12.0, 12.0, 62.0, 52.0))  # another class, a little off: the same object
    assert retained([CAR, SIGN], [moved]) == 0.5
    assert retained([], [CAR]) is None


def test_build_sorts_images_into_lora_yolo_and_rejected():
    data, summary = build(
        [
            sample("good"),
            sample("dumped", reviewed=None, rejected=True),
            sample("todo", reviewed=None),
            sample("lost", original=(CAR, SIGN)),
            sample("weak", weather_ok=False),
            sample("preview", diffusion=False),
            sample("odd", reviewed=(CAR, ("other", SIGN[1]))),
        ]
    )
    zf, rows = unpack(data)
    split = split_of("p")
    assert {r["split"] for r in rows.values()} == {split}  # one photo, one split
    assert {n for n, r in rows.items() if r["lora"] == "True"} == {"good", "odd"}
    yolo = {n for n, r in rows.items() if r["yolo"] == "True"}
    assert yolo == {"good", "lost", "weak", "preview", "odd"}
    names = zf.namelist()
    assert "rejected/dumped.jpg" in names
    assert not any("todo" in n for n in names)
    # 320x180: class x y w h, all relative
    label = zf.read(f"yolo/labels/{split}/odd.txt").decode()
    assert label == "0 0.109375 0.166667 0.156250 0.222222\n"
    assert summary["boxes_of_unknown_class_left_out"] == 1
    pairs = zf.read(f"lora/{split}/metadata.jsonl").decode().splitlines()
    assert len(pairs) == 2
    assert "rainy weather with a wet road, at night" in json.loads(pairs[0])["prompt"]


def test_build_refuses_the_same_image_twice():
    with pytest.raises(ValueError, match="twice"):
        build([sample(), sample()])


def test_trainset_route():
    box = {"box": list(CAR[1]), "category": "car"}
    item = {"name": "a", "photo": "p", "source": _b64_jpeg(), "image": _b64_jpeg()}
    item |= {"weather": RAIN_NIGHT, "original": [box], "reviewed": [box]}
    with TestClient(app) as c:
        r = c.post("/api/trainset", json={"items": [item]})
        assert r.status_code == 200
        assert unpack(r.content)[1]["a"]["lora"] == "True"
        assert c.post("/api/trainset", json={"items": [item, item]}).status_code == 422


class ReviewedCvat(FakeCvatTransport):
    """Task 99: frames 0-1 in a Completed job (1 deleted), frame 2 in a job still in progress."""

    names = ("a.jpg", "b.jpg", "c.jpg")
    shape_type = "rectangle"

    def __call__(self, method, url, headers, body, timeout):
        def reply(data):
            return HttpResponse(200, json.dumps(data).encode(), {})

        if method == "GET" and url.endswith("/api/tasks/99"):
            return reply({"id": 99, "name": "Rain"})
        if method == "GET" and url.endswith("/api/tasks/99/data/meta"):
            return reply({"frames": [{"name": n} for n in self.names], "deleted_frames": [1]})
        if "/api/jobs?task_id=99" in url:
            job = {"type": "annotation"}
            rows = [
                {**job, "start_frame": 0, "stop_frame": 1, "state": "completed"},
                {**job, "start_frame": 2, "stop_frame": 2, "state": "in progress"},
                {"type": "ground_truth", "start_frame": 0, "stop_frame": 2, "state": "new"},
            ]
            page = int(url.rsplit("page=", 1)[1])  # one job per page
            return reply({"results": [rows[page - 1]], "next": "more" if page < 3 else None})
        if method == "GET" and url.endswith("/api/tasks/99/annotations"):
            car = next(i for i, s in enumerate(cvat_label_specs(), 1) if s["name"] == "car")
            shape = {"type": self.shape_type, "label_id": car, "points": list(CAR[1])}
            return reply({"shapes": [{**shape, "frame": i} for i in range(3)], "tracks": []})
        return super().__call__(method, url, headers, body, timeout)


def test_pull_reads_labels_and_job_states():
    fake = ReviewedCvat()
    app.dependency_overrides[get_cvat_transport] = lambda: fake
    try:
        with TestClient(app) as c:
            ask = {"token": "valid-pat-token", "task_ids": [99]}
            frames = c.post("/api/cvat/pull", json=ask).json()["tasks"][0]["frames"]
            states = [(f["filename"], f["reviewed"], f["deleted"]) for f in frames]
            assert states == [
                ("a.jpg", True, False),
                ("b.jpg", True, True),
                ("c.jpg", False, False),
            ]
            assert frames[0]["boxes"] == [{"category": "car", "box": list(CAR[1])}]
            fake.shape_type = "polygon"
            assert c.post("/api/cvat/pull", json=ask).status_code == 422
    finally:
        app.dependency_overrides.clear()


def review_package(path):
    """A handoff zip of the notebook, with three images; returns their names."""
    inner, names = io.BytesIO(), []
    labels = [{"category": "car", "box2d": {"x1": 10, "y1": 10, "x2": 60, "y2": 50}}]
    with ZipFile(inner, "w") as zf:
        zf.writestr("sources/labels.json", json.dumps([{"name": "p.jpg", "labels": labels}]))
        zf.writestr("sources/images/p.jpg", jpeg())
        for k, tag in enumerate(("rain", "snow", "fog")):
            image = jpeg((k * 40, 0, 0))
            record = {"source": "p.jpg", "seed": 7, **RAIN_NIGHT}
            zf.writestr(f"results/p_{tag}.jpg", image)
            zf.writestr(f"results/p_{tag}.json", json.dumps(record))
            names.append(f"p_{tag}_s7_{trainset_cli.sha256(image).hexdigest()[:10]}")
    with ZipFile(path, "w") as zf:
        zf.writestr("x-review.zip", inner.getvalue())
    return names


def test_cli_pulls_from_cvat_then_builds(tmp_path, monkeypatch):
    names = review_package(tmp_path / "x-handoff.zip")
    fake = ReviewedCvat()
    fake.names = [f"{n}.jpg" for n in names]
    login = trainset_cli.CvatClient.authenticate
    monkeypatch.setattr(
        trainset_cli.CvatClient, "authenticate", lambda payload: login(payload, transport=fake)
    )
    monkeypatch.setenv("CVAT_TOKEN", "valid-pat-token")
    assert trainset_cli.main(["pull", "--task", "99", "--out", str(tmp_path / "rev")]) == 0
    out = tmp_path / "t.zip"
    args = ["build", "--generated", str(tmp_path / "*-handoff.zip"), "--out", str(out)]
    assert trainset_cli.main([*args, "--reviewed", str(tmp_path / "rev" / "*.json")]) == 0
    _, rows = unpack(out.read_bytes())
    why = [rows[n]["why_no_lora"] for n in names]
    assert why == ["", "dumped by the reviewer", "not reviewed"]


def test_cli_refuses_labels_from_before_the_review(tmp_path, capsys):
    review_package(tmp_path / "g.zip")
    with ZipFile(tmp_path / "pre.zip", "w") as zf:
        zf.writestr("weather_manifest.json", "{}")
    args = ["build", "--generated", str(tmp_path / "g.zip"), "--out", str(tmp_path / "o.zip")]
    assert trainset_cli.main([*args, "--reviewed", str(tmp_path / "pre.zip")]) == 1
    assert "before review" in capsys.readouterr().err
    assert not (tmp_path / "o.zip").exists()
