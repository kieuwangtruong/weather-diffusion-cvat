"""Make the training set (app.trainset) from packages made on Kaggle and labels fixed in CVAT.

From the backend/ folder:

    # 1. the fixed labels: a COCO 1.0 export of the CVAT task, or straight from CVAT
    #    (the token comes from the CVAT_TOKEN environment variable)
    python -m app.trainset_cli pull --task 12 13 --out reviewed

    # 2. the training set
    python -m app.trainset_cli build --generated *-handoff.zip --reviewed reviewed/*.json \
        --out trainset.zip

--generated takes the review packages of the Kaggle notebook (*-review.zip, or the handoff zip
around them): they hold the original photos, the weather images and the settings. Images are
matched by name; the name holds a hash of the image, so labels never land on another version.
"""

import argparse
import glob
import io
import json
import os
import re
import sys
from dataclasses import replace
from hashlib import sha256
from pathlib import Path, PurePosixPath
from typing import Iterable, Optional
from zipfile import BadZipFile, ZipFile

from app.cvat import CvatAuthPayload, CvatClient, CvatError, default_cvat_url
from app.trainset import Label, Sample, build, to_labels

_HASHED = re.compile(r"_[0-9a-f]{10}$")  # the packages name images {photo}_{tag}_s{seed}_{hash}
_PRELABEL_MARK = "weather_manifest.json"  # only the package sent to CVAT has it

# image name (without extension) -> its boxes; None: the reviewer deleted the image
Reviews = dict[str, Optional[tuple[Label, ...]]]


class InputError(ValueError):
    pass


def _expand(patterns: Iterable[str]) -> list[Path]:
    """The files of each pattern (the Windows shell does not expand * itself)."""
    out: list[Path] = []
    for p in patterns:
        found = [Path(f) for f in sorted(glob.glob(p))] or [Path(p)]
        out += [f for f in found if f not in out]
    return out


def read_generated(archive: ZipFile) -> dict[str, Sample]:
    """The images of a review package, and of every zip inside it, by name."""
    out: dict[str, Sample] = {}
    names = set(archive.namelist())
    for name in sorted(names):
        if name.endswith(".zip"):
            with ZipFile(io.BytesIO(archive.read(name))) as inner:
                out |= read_generated(inner)
    if "sources/labels.json" not in names:
        return out
    frames = {f["name"]: f for f in json.loads(archive.read("sources/labels.json"))}
    for name in sorted(names):
        image = name.removesuffix(".json") + ".jpg"
        if not (name.startswith("results/") and name.endswith(".json") and image in names):
            continue
        record = json.loads(archive.read(name))
        frame = frames[record["source"]]
        target = archive.read(image)
        stem = f"{PurePosixPath(name).stem}_s{record['seed']}_{sha256(target).hexdigest()[:10]}"
        boxes = [(x["category"], x["box2d"]) for x in frame["labels"] if x.get("box2d")]
        out[stem] = Sample(
            name=stem,
            photo=Path(record["source"]).stem,
            source=archive.read(f"sources/images/{record['source']}"),
            target=target,
            weather=record,
            original=to_labels((c, [b[k] for k in ("x1", "y1", "x2", "y2")]) for c, b in boxes),
            reviewed=None,
            weather_ok=(record.get("verification") or {}).get("weather_ok"),
        )
    return out


def read_coco(data: dict) -> Reviews:
    categories = {c["id"]: c["name"] for c in data["categories"]}
    names = {i["id"]: PurePosixPath(i["file_name"].replace("\\", "/")).stem for i in data["images"]}
    boxes: dict[str, list] = {n: [] for n in names.values()}
    for a in data["annotations"]:
        x, y, w, h = a["bbox"]
        boxes[names[a["image_id"]]].append((categories[a["category_id"]], (x, y, x + w, y + h)))
    rejected = {names[i["id"]] for i in data["images"] if i.get("rejected")}  # from "pull"
    return {n: None if n in rejected else to_labels(b) for n, b in boxes.items()}


def read_reviewed(path: Path) -> Reviews:
    if path.suffix.lower() == ".json":
        return read_coco(json.loads(path.read_bytes()))
    with ZipFile(path) as zf:
        if _PRELABEL_MARK in zf.namelist():
            raise InputError(
                f"{path.name} is the package sent to CVAT, with the labels before review. "
                "Export the task from CVAT (COCO 1.0) and give that file."
            )
        found = [n for n in zf.namelist() if re.search(r"(^|/)instances_[^/]*\.json$", n)]
        if len(found) != 1:
            raise InputError(f"{path.name}: expected one COCO instances_*.json, got {len(found)}")
        return read_coco(json.loads(zf.read(found[0])))


def combine(generated: dict[str, Sample], reviews: dict[str, Reviews]) -> list[Sample]:
    """Give each image its reviewed labels. reviews: file name -> its images."""
    labels: dict[str, tuple[str, Optional[tuple[Label, ...]]]] = {}
    unknown = []
    for file, images in reviews.items():
        for name, boxes in images.items():
            if name not in generated:
                unknown.append(name)
            elif name in labels and labels[name][1] != boxes:
                raise InputError(
                    f"{name} was reviewed twice, in {labels[name][0]} and {file}: "
                    "give only the final version of each batch."
                )
            else:
                labels[name] = (file, boxes)
    if unknown:
        hint = "" if _HASHED.search(unknown[0]) else " (these names hold no image hash)"
        raise InputError(
            f"{len(unknown)} reviewed images are in no --generated package{hint}, "
            f"for example {unknown[0]}. Add the review package they were made with."
        )
    return [
        replace(s, reviewed=labels[n][1], rejected=labels[n][1] is None) if n in labels else s
        for n, s in generated.items()
    ]


def cmd_build(args: argparse.Namespace) -> None:
    generated: dict[str, Sample] = {}
    for path in _expand(args.generated):
        with ZipFile(path) as zf:
            found = read_generated(zf)
        print(f"{path.name}: {len(found)} images")
        generated |= found  # the same image in two packages is the same name and bytes
    reviews = {p.name: read_reviewed(p) for p in _expand(args.reviewed)}
    samples = combine(generated, reviews)
    data, summary = build(samples)
    args.out.write_bytes(data)
    print(json.dumps(summary, indent=2))
    print(f"wrote {args.out}")


def cmd_pull(args: argparse.Namespace, token: Optional[str]) -> None:
    if not token:
        raise InputError("set CVAT_TOKEN to a CVAT personal access token")
    client, _ = CvatClient.authenticate(CvatAuthPayload(cvat_url=args.url, token=token))
    args.out.mkdir(parents=True, exist_ok=True)
    for task_id in args.task:
        task = client.pull_task(task_id)
        done = [f for f in task["frames"] if args.any_state or f["reviewed"]]
        images, annotations = [], []
        classes = sorted({b["category"] for f in done for b in f["boxes"]})
        for f in done:
            image = {"id": len(images) + 1, "file_name": f["filename"]}
            images.append({**image, "rejected": True} if f["deleted"] else image)
            for b in [] if f["deleted"] else f["boxes"]:
                x1, y1, x2, y2 = b["box"]
                annotations.append(
                    {
                        "id": len(annotations) + 1,
                        "image_id": len(images),
                        "category_id": classes.index(b["category"]) + 1,
                        "bbox": [x1, y1, x2 - x1, y2 - y1],
                    }
                )
        coco = {
            "images": images,
            "annotations": annotations,
            "categories": [{"id": i, "name": c} for i, c in enumerate(classes, 1)],
        }
        out = args.out / f"task_{task_id}.json"
        out.write_text(json.dumps(coco), encoding="utf-8")
        waiting = len(task["frames"]) - len(done)
        print(f"task {task_id} {task['name']}: {len(done)} images -> {out}")
        if waiting:
            print(f"  {waiting} images left out: their job is not Completed (see --any-state)")


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m app.trainset_cli", description=__doc__)
    parser.formatter_class = argparse.RawDescriptionHelpFormatter
    commands = parser.add_subparsers(dest="command", required=True)
    b = commands.add_parser("build", help="make the training set zip")
    b.add_argument("--generated", nargs="+", required=True, help="review packages (zip)")
    b.add_argument("--reviewed", nargs="+", required=True, help="labels fixed in CVAT (COCO)")
    b.add_argument("--out", type=Path, default=Path("trainset.zip"))
    p = commands.add_parser("pull", help="save the fixed labels of CVAT tasks as COCO files")
    p.add_argument("--task", type=int, nargs="+", required=True)
    p.add_argument("--url", default=default_cvat_url(), help="the CVAT server")
    p.add_argument("--out", type=Path, default=Path("reviewed"))
    p.add_argument("--any-state", action="store_true", help="also take jobs not marked Completed")
    args = parser.parse_args(argv)
    try:
        if args.command == "build":
            cmd_build(args)
        else:
            cmd_pull(args, os.environ.get("CVAT_TOKEN"))
    except (ValueError, CvatError, BadZipFile, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
