# Training set from reviewed images

Two ways to the same zip (`backend/app/trainset.py`):

- **In the app**: the CVAT page, steps 4 and 5, for images in the review queue.
- **On the command line**, for packages made with the Kaggle notebook and reviewed in CVAT.

## Command line

From `backend/`, with `pip install -r requirements.txt`:

```bash
# read the fixed labels from CVAT. CVAT_TOKEN: a personal access token, read-only is enough
export CVAT_TOKEN=...            # PowerShell: $env:CVAT_TOKEN = "..."
python -m app.trainset_cli pull --task 12 13 --out reviewed

# make the training set
python -m app.trainset_cli build --generated "packages/*-handoff.zip" \
    --reviewed "reviewed/*.json" --out trainset.zip
```

- `pull` takes only jobs in the state Completed. If the team only pressed Save, add
  `--any-state`, once you know the review is finished. `--url http://localhost:8080` reads a CVAT
  on your computer.
- Instead of `pull`, `--reviewed` also takes the zip of a CVAT export (**COCO 1.0**, without
  images). Such an export counts every image in it as reviewed. Images deleted in CVAT are
  missing from it and count as "not reviewed".
- `--generated` takes the `*-review.zip` packages or the `*-handoff.zip` around them. Images are
  matched by file name, which holds a hash of the image. A name that matches nothing stops the
  command.
- The `*-cvat.zip` package is refused as `--reviewed`: it holds the labels from before the review.

## What is in the zip

| Path | What |
|---|---|
| `lora/{train,val}/source`, `target` | The clear photo and the weather image, same file name |
| `lora/{train,val}/target/*.txt`, `lora/{train,val}/metadata.jsonl` | The instruction for each pair, as text files and as one table |
| `yolo/images`, `yolo/labels`, `yolo/data.yaml` | The weather images with the reviewer's boxes (Ultralytics format, 10 BDD100K classes) |
| `rejected/` | Images the reviewer dumped. Not for training |
| `samples.csv` | One row per image: where it went, and why it is not a pair |
| `summary.json` | The counts, per weather and time of day |

## Rules

- Only images reviewed by a person are used.
- All versions of one photo are in the same split, train or val (about 1 photo in 5). Otherwise
  val would show streets the model was trained on.
- An image is a LoRA pair only if it was made with diffusion, the weather check did not fail, and
  the reviewer kept at least 90% of the original boxes (`MIN_RETAINED`). A pair with vanished
  cars would teach the model to remove cars.
- YOLO's "lost" flags do not exclude an image: at night YOLO misses many objects that a person
  still sees. The reviewer's boxes decide.
- Boxes of a class that is not in BDD100K are left out of the YOLO labels; `samples.csv` counts
  them (`unknown_class`).

The val split holds generated images only. To know whether a detector got better in real weather,
test it on real rain, snow, fog and night photos that are in no training set.
