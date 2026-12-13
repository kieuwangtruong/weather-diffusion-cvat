# Testing

How WeatherGen is tested, how to run the tests, and the latest results. Quality is checked at
four levels:

| Level | What it checks | Where | When |
|---|---|---|---|
| 1. Unit and API tests | Code does what it should, on CPU, without real models | `backend/tests/`, `notebooks/weather_e/test_weather_e.py`, `frontend/src/**/*.test.ts(x)` | Every PR (CI) |
| 2. Static checks | Lint, format, types, import rules, production build | `ruff`, `oxlint`, `tsc`, `src/architecture.test.ts`, `vite build` | Every PR (CI) |
| 3. Benchmark | Generated images keep their labels and show the right weather | `notebooks/kaggle_weather_e.ipynb`, `notebooks/kaggle_verify.ipynb` | By hand on Kaggle T4, when the generator changes |
| 4. Human review | A person confirms or fixes each image | Review queue in the web app | For every image that is kept |

## 1. Unit and API tests

Backend (pytest, CPU only). The depth model is replaced by a ramp and the detectors by fakes,
so the tests run in seconds without a GPU.

| File | Tests | Covers |
|---|---|---|
| `test_api.py` | 34 | Every endpoint, form validation, boxes, errors (400, 413, 422, 503), physics, metadata |
| `test_verify.py` | 22 | Matching, kept rate, sizes, invented objects, decision rule, batch CSV |
| `test_jobs.py` | 12 | Job queue, steps, progress, expiry, failures |
| `test_generation.py` | 6 | Order of describe, generate, check; error policy |
| `test_preservation.py` | 4 | Detail restore and relighting |
| `notebooks/weather_e/test_weather_e.py` | 4 | The benchmark notebook's own code |

Counts are test functions; some run for several inputs, so pytest reports more.

Frontend (Vitest and Testing Library, 39 files). They cover the pages and the user journeys
(`single.journey`, `batch.journey`), the API client and job polling, label parsing and BDD
files, the batch run, the review queue and its IndexedDB store, the exports, and the shared
widgets. `src/architecture.test.ts` fails when a feature imports another feature.

## 2. Static checks

| Check | Command |
|---|---|
| Backend lint and format | `ruff check .` and `ruff format --check app tests verify` |
| Frontend lint | `npm run lint` (oxlint) |
| Types | `npm run typecheck` |
| Build | `npm run build` |
| Modal app loads | `python -c "import modal_app"` (deploy workflow) |

## How to run

```bash
cd backend
pip install -r requirements-dev.txt
ruff check . && ruff format --check app tests verify
pytest -q

cd ../frontend
npm ci
npm run lint && npm run typecheck && npm test && npm run build
```

CI (`.github/workflows/ci.yml`) runs the same commands on Python 3.11 and Node 22 for every
pull request and every push to `main`, and only for the side that changed. The ruleset in
`.github/rulesets/protect-main.json` asks for a pull request with one approval and these CI
checks before a change reaches `main`, and blocks force pushes and deletion of `main`.

## Latest local run

Run on 13/12/2026 on `main` at `002a6e9`, Windows, CPU.

| Check | Result |
|---|---|
| Backend pytest | 115 passed, 1 skipped |
| Backend ruff | No issues |
| Frontend lint | 0 errors, 1 warning (`Date.now` during render in `BatchView.tsx`) |
| Frontend types | No errors |
| Frontend tests | 220 of 221 passed in a full run; the one failure was a 5 s timeout in `App.test.tsx` ("opens the technical report…"). The file passed 10 of 10 when run alone, so the test is slow on this machine, not broken. |
| Frontend build | Built |

Follow-ups: raise the timeout of that test or make the report page load faster in tests, and
fix the lint warning.

## 3. Benchmark

The benchmark runs the real models on BDD100K on a Kaggle T4. A detector compares the labels
before and after, CLIP checks the target weather, and image-quality scores check realism. A
box counts as kept when the detector finds an object of the same class with IoU ≥ 0.5; only
boxes the detector finds on the original count.

### Run 1: choosing among A, B, C, D

| Implementation | Idea |
|---|---|
| A | Canny + Depth ControlNet img2img, physics after diffusion |
| B | CLIP scene lock and a physics prior before diffusion |
| C | Triple ControlNet (Canny + Depth + Tile), relighting, detail restore |
| D | C plus the best ideas of A and B |

| Metric | Result |
|---|---|
| Labels kept (before physics) | D 0.665, C 0.586 |
| CLIP weather check pass rate (6 conditions) | D 0.977 |
| Useful images per hour (threshold 0.7) | D 82.7, A 49 |
| Time and memory | D 16.8 s per image, peak VRAM 5.97 GB |

### Run 2: D against E

50 BDD100K images, 12 weather and light conditions, scored by an independent YOLO11m (not the
detector used inside E).

| Metric | D | E |
|---|---|---|
| Objects kept | 78.7% | 90.4% |
| Small objects kept | 50.5% | 79.4% |
| Images better / equal / worse than D | — | 22 / 25 / 0 (3 with no objects) |
| Detections with no label, per image | 0.22 | 0.28 |
| CLIP confirms the weather | — | 28 of 47 images |

Limits found:

- **Subtle weather is not confirmed.** CLIP passes 0% for overcast, drizzle and partly cloudy:
  the change is too small for it. Run 1 used 6 more visible conditions.
- **Night to day is the weakest direction** (70% of objects kept): the model has to invent
  detail in dark areas.
- **Realism drops a little.** KID is higher in 7 of 9 conditions.
- **Not measured yet:** time and VRAM in run 2.
- **The app is not the benchmarked E.** The notebook also runs a night-to-day vehicle repair
  that the deployed app does not have, so the night-to-day figures may be better than what the
  app gives.

The full report with charts and images is at <https://weathergen.vercel.app/report>.

## 4. Human review

The check sorts images; it does not drop any. In the review queue a person keeps an image,
fixes its labels, regenerates it or drops it. The export records each decision in
`decisions.csv`, which gives the share of images whose labels a person confirmed. That share
is used to tune the pass and reject thresholds.

A pilot on 30 real night-rain images compared YOLO trained on raw labels and on labels
corrected in CVAT (see [week 5 log](weekly-logs/week-05.md)).

## Still to test

- Time and VRAM of E on a T4.
- A larger BDD100K sample with `notebooks/kaggle_verify.ipynb`, per weather.
- A detector outside the YOLO family, so the check does not share YOLO's blind spots.
- Load: the API runs one job at a time; queue behaviour with many users is not tested.
