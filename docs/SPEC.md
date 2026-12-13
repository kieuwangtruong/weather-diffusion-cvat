# Specification and design

What WeatherGen must do, the API it offers, the data it reads and writes, and why it is
designed this way. For how the parts fit together, see [ARCHITECTURE.md](ARCHITECTURE.md).

## Problem

Driving datasets such as BDD100K have far fewer images of rain, fog, snow, dusk and night
than of clear days. Labeling new photos is slow and costly. WeatherGen changes the weather and
light of a labeled photo while keeping the labeled objects where they are, so the existing
bounding boxes can be reused.

## Users

- **Data engineer**: makes extra images for one weather from a batch of labeled photos.
- **Reviewer**: decides for each image whether the labels still fit, and fixes them when
  they do not.

## Functional requirements

| ID | Requirement | Where |
|---|---|---|
| F1 | Change one photo to a chosen weather and time of day | `/app`, `POST /api/jobs` |
| F2 | Set the weather with the CARLA `WeatherParameters` names plus snow, or pick a preset | `WeatherSettings`, `backend/weather_gen/weather.py` |
| F3 | Read labels pasted as JSON or from a BDD100K 2018 or 2020 label file, matched by file name | `shared/lib/labels.ts` |
| F4 | Keep labeled objects in place during the change (box pinning, physics after diffusion) | `weather_gen/diffusion.py`, `physics.py` |
| F5 | Show each step while it runs (depth, edges, prompt, diffusion preview) | `GET /api/jobs/{id}`, `RunProgress` |
| F6 | Check every result: kept, lost and new boxes, weather, layout; decide pass, review or reject | `backend/verify/` |
| F7 | Run up to 200 photos in one weather, with live pass, review and reject counts | `/app/batch` |
| F8 | Review each image: keep, fix labels, regenerate or drop; keep the queue after a reload | `/app/review`, IndexedDB |
| F9 | Export kept images with their labels and decisions as a zip | `shared/lib/export.ts` |
| F10 | Describe the source photo's time of day when it is set to "auto" | `verify/source.py` |
| F11 | Record what ran for every image (prompts, strength, pinned boxes, models) | `meta` in the result |

## Non-functional requirements

| ID | Requirement | How it is met |
|---|---|---|
| N1 | Runs on one 16 GB T4 | SD 1.5 in fp16, work size chosen for the device |
| N2 | No training needed | Pretrained models only |
| N3 | The server keeps no user images | Results return to the browser; the review queue is in IndexedDB |
| N4 | A failed check never loses an image | `verification_error` instead of an error response |
| N5 | Uploads of at most 10 MB | `MAX_UPLOAD_MB` |
| N6 | Only the web app's origin may call the API | `ALLOWED_ORIGINS` (CORS) |
| N7 | English and Vietnamese UI | `shared/i18n/en.json`, `vi.json` |

## API

Base URL: the Modal URL ending in `-weatherapi-web.modal.run`, or `http://localhost:8000`.

| Method and path | Purpose |
|---|---|
| `GET /api/health` | `{"status": "ok", "gpu": bool}` |
| `POST /api/jobs` | Start a generation; answers 202 with the job |
| `GET /api/jobs/{id}` | Job progress and, when done, the result; 404 after one hour |
| `POST /api/generate` | The same generation, answered only when it is done |

### Request (multipart form)

| Field | Type | Default | Range |
|---|---|---|---|
| `image` | file | required | at most 10 MB |
| `cloudiness`, `precipitation`, `fog_density`, `wetness`, `snow` | number | 0 | 0–100 |
| `sun_altitude_angle` | number | 45 | −90–90 |
| `sun_azimuth_angle` | number | 0 | 0–360 |
| `seed` | integer | 42 | ≥ 0 |
| `source_timeofday` | text | `daytime` | `daytime`, `dawn/dusk`, `night` or `auto` |
| `use_diffusion` | boolean | false | false gives the CPU physics-only preview |
| `verify` | boolean | true | run the check |
| `boxes` | JSON text | none | `[[x1, y1, x2, y2], {"box": [x1, y1, x2, y2], "category": "car"}, ...]` in source pixels |

Errors: 400 not an image, 413 too large, 422 bad field or a box outside the image, 503
diffusion asked for without a GPU.

### Result

```json
{
  "image": "<base64 JPEG>",
  "meta": { "implementation": "E", "prompt": "...", "negative_prompt": "...", "strength": 0.0,
            "base_model": "...", "controlnet_scales": [], "box_pin": "...", "work_resolution": [] },
  "verification": {
    "decision": "pass | review | reject",
    "reasons": ["..."],
    "kept_rate": 0.0,
    "large_lost": 0,
    "invented": 0,
    "layout_ssim": 0.0,
    "weather_agreement": 0.0,
    "objects": [{ "category": "car", "box": [0, 0, 0, 0], "size": "small", "kept": true, "iou": 0.0 }]
  },
  "verification_error": null,
  "source": { "timeofday": "daytime", "weather": "clear", "method": "clip",
              "not_clear": false, "used_timeofday": "daytime" }
}
```

A job adds `id`, `status` (`queued`, `running`, `done`, `failed`), `queue_position`,
`elapsed_s`, `eta_s`, `steps`, `diffusion` progress, `artifacts` (small previews) and `error`.
The fields above are the main ones; `backend/app/main.py`, `backend/weather_gen/pipeline.py`
(`meta`) and `backend/verify/check.py` (`verification`) have them all.

## Decision rule

| Decision | When |
|---|---|
| Pass | kept rate ≥ 0.9, at least half of the given boxes matched, no large object lost, CLIP agrees with the target weather (probability ≥ 0.5) |
| Reject | kept rate < 0.7 |
| Review | everything else, including images with nothing to check |

A box counts as kept when YOLO finds an object of the same class with IoU ≥ 0.5. Only boxes
the detector finds on the original count (the baseline), so the generator is not blamed for
the detector's misses. Sizes: small < 32 × 32 px, large ≥ 96 × 96 px. These are starting
values, to be tuned with the human review.

## Data

- **Input:** BDD100K images (1280 × 720) with their 2018 or 2020 JSON labels, or any photo
  with boxes typed in.
- **Review export:** a zip with `images/{name}.jpg` for each kept image, `labels.json` in the
  BDD format and `decisions.csv` with one row per image. Names follow
  `{source}_{weather}_s{seed}`, for example `b1c66a42-6f7d68ca_rain_night_s42`.
- **Batch export:** a zip with the images and `results.csv` with the label check columns.
- **Batch CLI:** `python -m verify run` writes `results.csv` and `labels.json` (see
  [DEVELOPMENT.md](DEVELOPMENT.md)).

## Design decisions

| Decision | Why | Rejected options |
|---|---|---|
| ControlNet img2img on SD 1.5 | Keeps the layout, needs no training, fits a T4, slider control | 2D → 3D → CARLA (BDD has no 3D boxes); NVIDIA Cosmos Transfer (needs an H100-class GPU); FLUX Kontext or Qwen-Image-Edit (too large for a T4, weak numeric control) |
| Physics after diffusion | Formulas cannot move objects, and give exact, continuous control | Letting the model draw fog and rain alone |
| Box pinning | Labeled regions are not redrawn | — |
| Verification by a detector, final call by a person | Fast first sort, people handle the edge cases | Automatic dropping of images |
| Jobs in memory, one container | Simple; no database or queue service | A shared job store (not needed at this scale) |
| Implementation E over D | Keeps more objects, above all small ones (see [TESTING.md](TESTING.md)) | D, C, B, A |
