# Architecture

How WeatherGen is built: the parts, how a photo moves through them, and where each part runs.
For the requirements and the API, see [SPEC.md](SPEC.md). For the code layout and how to run
it, see [DEVELOPMENT.md](DEVELOPMENT.md).

![WeatherGen system architecture](architecture.png)

The diagram source is [architecture.svg](architecture.svg). Edit the SVG, then export it to
PNG at 1600 × 1010.

## Parts

| Part | Where it runs | Code | What it does |
|---|---|---|---|
| Web app | Vercel (static site) | `frontend/` | Single photo, batch of up to 200 photos, review queue, landing page, technical report |
| API | Modal, one T4 container | `backend/app/` | Receives photos, runs one job at a time, reports progress, returns the result |
| Generator | Same container | `backend/weather_gen/` | Changes the weather of a photo without moving labeled objects (implementation E) |
| Check | Same container | `backend/verify/` | Checks that labels still fit and the weather is right; says pass, review or reject |
| Model cache | Modal Volume | `backend/modal_app.py` | Keeps the model weights (~6 GB) so only the first container downloads them |
| Benchmark | Kaggle T4, by hand | `notebooks/` | Compares implementations on BDD100K; batch verification |
| CI/CD | GitHub Actions, Vercel | `.github/workflows/` | Lint, type check, tests and build on every PR; backend deploy to Modal on `main` |

## One photo, step by step

1. The web app sends the photo, the weather settings and the label boxes to
   `POST /api/jobs`. The API checks the input and answers at once with a job id.
2. The web app polls `GET /api/jobs/{id}`. Each answer lists the finished steps, small
   pictures of the work (depth map, edges, a rough diffusion preview) and a time estimate.
3. The job runs on the one worker thread of the container:
   0. **Source look.** When the time of day is "auto" or the check is on, CLIP describes the
      photo's time of day and weather. Without CLIP a brightness rule is used.
   1. **Prompt.** The CARLA weather parameters (cloudiness, precipitation, fog density,
      wetness, sun altitude and azimuth) plus snow become a prompt and an edit strength. Weather
      words come first, and the prompt is cut to CLIP's 77 tokens phrase by phrase.
   2. **Depth.** Depth Anything V2 (Base on GPU, Small as fallback) runs once.
   3. **Scene priors.** SegFormer-B0 finds sky, road and vehicles. The photo is moved toward the
      target first: night or dusk light, an overcast sky, a wet road, snow cover.
   4. **Diffusion.** Realistic Vision 5.1 (Stable Diffusion 1.5) img2img with three
      ControlNets: Canny keeps outlines, Depth keeps the layout, Tile keeps colors and textures.
      The label boxes are pinned to the input for part of the run, longer for small boxes.
   5. **Detail restore (added by E).** The photo's own edges, signs and lights are put back
      under the new light, most strongly inside the label boxes.
   6. **Physics.** Fog (Koschmieder model on the depth map), rain streaks and snowflakes are
      added last. They are formulas on top of the image, so they cannot move an object.
4. **Check.** In the same job, YOLO11s looks for the labeled objects on the original and the
   new image. Hungarian matching (same class, IoU ≥ 0.5) gives kept, lost and new boxes.
   OpenCLIP checks the target weather and an SSIM of the edge maps checks the layout. The
   result is pass, review or reject, with the reasons.
5. The image is always returned, with a metadata record of what ran. The web app shows the
   decision and the boxes; in the review queue a person keeps, fixes, regenerates or drops it.

The night-to-day vehicle repair (find a vehicle the detector lost, rebuild that region, check
again) exists only in `notebooks/weather_e/` for the benchmark. The deployed app does not run
it.

## Design constraints

- **One container, jobs in memory.** A job lives in the process that runs it, so
  `MAX_CONTAINERS = 1` on Modal: every poll must reach the same container. Jobs are kept for
  one hour, at most 100.
- **One generation at a time.** The models are shared, so a lock queues the generations. Two
  runs at once could mix scheduler state or load the models twice and run out of memory.
- **No user images on the server.** Results go back to the browser. The review queue is
  stored in the browser (IndexedDB).
- **The check never drops an image.** Only the generation itself can fail a request. A failed
  check becomes `verification_error`, and a person makes the last call.
- **Training-free.** All models are used as downloaded. This keeps the T4 enough and the
  results reproducible.

Decisions recorded as ADRs: [0001](adr/0001-no-server-state-cache-in-frontend.md) (no server
state cache in the frontend), [0002](adr/0002-api-client-is-one-module.md) (the API client is
one module).
