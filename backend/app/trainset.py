"""The training set made from reviewed images: one zip with two parts.

    lora/{train,val}/source/{name}.jpg    the clear photo         } edit pairs: teach an image
    lora/{train,val}/target/{name}.jpg    the weather image       } model the weather change
    lora/{train,val}/target/{name}.txt    the instruction         }
    lora/{train,val}/metadata.jsonl       the same pairs as rows (file_name, source, prompt)
    yolo/images/{train,val}/{name}.jpg    the weather image       } detector data with the
    yolo/labels/{train,val}/{name}.txt    the reviewed boxes      } reviewer's labels
    yolo/data.yaml
    rejected/{name}.jpg                   images a person dumped (kept apart, never trained on)
    samples.csv                           one row per image: where it went and why
    summary.json                          the counts

Rules:
- Only images a person reviewed are used.
- All versions of one photo go to the same split. Otherwise the validation images would show
  streets the model was trained on. The split depends on the photo's name only, so it stays the
  same when more data comes in.
- An image is an edit pair only if its weather came out and the reviewer kept most of the
  original boxes: a pair with vanished cars would teach the model to remove cars. The reviewer
  decides this, not YOLO, which misses many objects at night that a person still sees.
"""

import csv
import io
import json
from collections import Counter, defaultdict
from dataclasses import dataclass
from hashlib import sha256
from typing import Any, Iterable, Optional, Sequence
from zipfile import ZIP_STORED, ZipFile

from PIL import Image

from app.cvat import BDD_CATEGORIES, clamp_box, map_category

VAL_SHARE = 0.2
MIN_RETAINED = 0.9  # share of the original boxes the reviewer kept, for an edit pair
SAME_OBJECT_IOU = 0.5

Box = tuple[float, float, float, float]
Label = tuple[str, Box]  # BDD category (or "other"), x1, y1, x2, y2 in pixels


@dataclass(frozen=True)
class Sample:
    """One generated image and what is known about it."""

    name: str  # unique, without extension
    photo: str  # the original photo: decides the split
    source: bytes  # JPEG of the original photo
    target: bytes  # JPEG of the weather image
    weather: dict[str, Any]  # the sliders (CARLA names)
    original: tuple[Label, ...]  # the labels of the original photo
    reviewed: Optional[tuple[Label, ...]]  # the labels after review; None: nobody reviewed it
    rejected: bool = False  # a person dumped the image
    weather_ok: Optional[bool] = None  # the CLIP check (None: not checked)
    diffusion: bool = True  # False: the quick preview, never an edit pair


def to_labels(boxes: Iterable[tuple[Optional[str], Sequence[float]]]) -> tuple[Label, ...]:
    return tuple((map_category(c), tuple(float(v) for v in b)) for c, b in boxes)


def condition(weather: dict[str, Any]) -> str:
    """The weather and time as one name, e.g. "rain_night"."""
    w = defaultdict(float, {k: v for k, v in weather.items() if isinstance(v, (int, float))})
    scores = {
        "snow": w["snow"] / 90,
        "rain": w["precipitation"] / 100,
        "fog": w["fog_density"] / 110,
        "cloudy": w["cloudiness"] / 180,
    }
    kind = max(scores, key=scores.__getitem__)
    sun = weather.get("sun_altitude_angle", 45)
    time = "night" if sun < -10 else "dusk" if sun < 0 else "day"
    return f"{kind if scores[kind] >= 0.25 else 'clear'}_{time}"


_WEATHER_WORDS = {
    "snow": "snowy weather with snow on the ground and falling snow",
    "rain": "rainy weather with a wet road",
    "fog": "foggy weather",
    "cloudy": "an overcast sky",
    "clear": "clear weather",
}
_TIME_WORDS = {"day": "in daylight", "dusk": "at dusk", "night": "at night"}


def instruction(tag: str) -> str:
    kind, time = tag.split("_")
    return (
        f"Change this street photo to {_WEATHER_WORDS[kind]}, {_TIME_WORDS[time]}. "
        "Keep every vehicle, person, traffic light, sign and the road exactly where they are."
    )


def split_of(photo: str) -> str:
    """ "train" or "val", from the photo's name alone."""
    return "val" if int(sha256(photo.encode()).hexdigest()[:8], 16) / 2**32 < VAL_SHARE else "train"


def _iou(a: Box, b: Box) -> float:
    w = min(a[2], b[2]) - max(a[0], b[0])
    h = min(a[3], b[3]) - max(a[1], b[1])
    if w <= 0 or h <= 0:
        return 0.0
    area = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1])
    return w * h / (area - w * h)


def retained(original: Sequence[Label], reviewed: Sequence[Label]) -> Optional[float]:
    """Share of the original boxes the reviewer still has, moved a little or with another class.
    None without original boxes."""
    if not original:
        return None
    found = sum(any(_iou(a, b) >= SAME_OBJECT_IOU for _, b in reviewed) for _, a in original)
    return found / len(original)


def _yolo_lines(labels: Sequence[Label], width: int, height: int) -> list[str]:
    lines = []
    for category, box in labels:
        xyxy = clamp_box(box, width, height)
        if category not in BDD_CATEGORIES or xyxy is None:
            continue
        x1, y1, x2, y2 = xyxy
        row = ((x1 + x2) / 2 / width, (y1 + y2) / 2 / height)
        row += ((x2 - x1) / width, (y2 - y1) / height)
        lines.append(f"{BDD_CATEGORIES.index(category)} " + " ".join(f"{v:.6f}" for v in row))
    return lines


def build(samples: Sequence[Sample]) -> tuple[bytes, dict[str, Any]]:
    """The zip and its summary."""
    names = Counter(s.name for s in samples)
    twice = [n for n, k in names.items() if k > 1]
    if twice:
        raise ValueError(f"the same image comes twice: {', '.join(twice[:5])}")

    rows: list[dict[str, Any]] = []
    meta: dict[str, list[str]] = {"train": [], "val": []}
    buf = io.BytesIO()
    with ZipFile(buf, "w", ZIP_STORED) as zf:  # JPEGs do not compress further
        for s in sorted(samples, key=lambda s: s.name):
            tag = condition(s.weather)
            split = split_of(s.photo)
            row = {"name": s.name, "photo": s.photo, "condition": tag, "split": split}
            row |= {"yolo": False, "lora": False, "retained": "", "boxes": "", "unknown_class": ""}
            row["why_no_lora"] = ""
            rows.append(row)
            if s.rejected:
                zf.writestr(f"rejected/{s.name}.jpg", s.target)
                row["why_no_lora"] = "dumped by the reviewer"
                continue
            if s.reviewed is None:
                row["why_no_lora"] = "not reviewed"
                continue

            with Image.open(io.BytesIO(s.target)) as im:
                lines = _yolo_lines(s.reviewed, *im.size)
            zf.writestr(f"yolo/images/{split}/{s.name}.jpg", s.target)
            zf.writestr(f"yolo/labels/{split}/{s.name}.txt", "".join(f"{x}\n" for x in lines))
            share = retained(s.original, s.reviewed)
            unknown = sum(c not in BDD_CATEGORIES for c, _ in s.reviewed)
            row |= {"yolo": True, "boxes": len(lines), "unknown_class": unknown}
            row["retained"] = "" if share is None else round(share, 3)

            if not s.diffusion:
                row["why_no_lora"] = "a preview without diffusion"
            elif s.weather_ok is False:
                row["why_no_lora"] = "the weather check failed"
            elif share is not None and share < MIN_RETAINED:
                row["why_no_lora"] = f"only {share:.0%} of the original boxes kept"
            else:
                row["lora"] = True
                prompt = instruction(tag)
                base = f"lora/{split}"
                zf.writestr(f"{base}/source/{s.name}.jpg", s.source)
                zf.writestr(f"{base}/target/{s.name}.jpg", s.target)
                zf.writestr(f"{base}/target/{s.name}.txt", prompt)
                pair = {"file_name": f"target/{s.name}.jpg", "source": f"source/{s.name}.jpg"}
                meta[split].append(json.dumps({**pair, "prompt": prompt}))

        for split, lines in meta.items():
            zf.writestr(f"lora/{split}/metadata.jsonl", "".join(f"{x}\n" for x in lines))
        classes = "".join(f"  {i}: {c}\n" for i, c in enumerate(BDD_CATEGORIES))
        zf.writestr("yolo/data.yaml", f"train: images/train\nval: images/val\nnames:\n{classes}")
        summary = summarize(rows)
        table = io.StringIO()
        if rows:
            writer = csv.DictWriter(table, list(rows[0]), lineterminator="\n")
            writer.writeheader()
            writer.writerows(rows)
        zf.writestr("samples.csv", table.getvalue())
        zf.writestr("summary.json", json.dumps(summary, indent=2))
    return buf.getvalue(), summary


def summarize(rows: Sequence[dict[str, Any]]) -> dict[str, Any]:
    def count(part: Sequence[dict[str, Any]]) -> dict[str, int]:
        return {
            "images": len(part),
            "photos": len({r["photo"] for r in part}),
            "yolo_train": sum(r["yolo"] and r["split"] == "train" for r in part),
            "yolo_val": sum(r["yolo"] and r["split"] == "val" for r in part),
            "lora_train": sum(r["lora"] and r["split"] == "train" for r in part),
            "lora_val": sum(r["lora"] and r["split"] == "val" for r in part),
        }

    tags = sorted({r["condition"] for r in rows})
    return {
        "all": count(rows),
        "by_condition": {t: count([r for r in rows if r["condition"] == t]) for t in tags},
        "boxes_of_unknown_class_left_out": sum(r["unknown_class"] or 0 for r in rows),
        "left_out_of_lora": dict(
            Counter(
                "too few original boxes kept" if why.startswith("only") else why
                for why in (r["why_no_lora"] for r in rows)
                if why
            )
        ),
    }
