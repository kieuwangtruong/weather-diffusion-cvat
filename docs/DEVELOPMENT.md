# Development guide

How the repository is organised, how to run it and how changes reach `main`. For what the
project does and how it was developed, see the [README](../README.md).

## Repository layout

| Path | What |
|---|---|
| `backend/weather_gen/` | The generator package: `generate(img, Weather(...), protected_boxes=boxes)`. One module per step (`weather`, `plan`, `prompt`, `depth`, `segmentation`, `sky`, `scene`, `diffusion`, `restore`, `physics`, `pipeline`); `models` bundles the depth, segmentation and diffusion models (`Models.offline()` runs without any model); `progress` passes step-by-step reports to a listener (`progress.reporting(listener)`) |
| `backend/app/main.py` | FastAPI service: `GET /api/health`, `POST /api/generate`, `POST /api/jobs`, `GET /api/jobs/{id}` |
| `backend/app/generation.py` | One checked generation (`generate_and_check`): describe the photo, generate, check; the error policy (only the generation itself can fail a request) |
| `backend/app/cvat.py`, `cvat_api.py`, `cvat_bridge.py` | The link with CVAT: REST client and tags, the `/api/cvat/*` routes, and those routes as a service of their own (no GPU). See [CVAT.md](CVAT.md) |
| `backend/app/trainset.py`, `trainset_cli.py` | The training set made from reviewed images, for `/api/trainset` and the command line. See [TRAINSET.md](TRAINSET.md) |
| `backend/app/jobs.py` | Generation jobs: one worker thread, progress per step, small pictures of the work, time estimate |
| `backend/verify/` | Verification pipeline: checks that generated images keep their labels (YOLO detector, OpenCLIP weather check), batch CLI `python -m verify run`, and the per-request check of the API (`verify.service`) |
| `backend/modal_app.py` | Modal deployment: serves the FastAPI app on a GPU container |
| `backend/tests/` | API and physics tests (CPU only, depth model stubbed) |
| `backend/requirements*.txt` | `requirements.txt` (CPU preview), `requirements-gpu.txt` (diffusion), `requirements-verify.txt` (verification: YOLO, OpenCLIP), `requirements-dev.txt` (tests and lint) |
| `frontend/` | WeatherGen, the React + Vite + TypeScript web app: weather and time-of-day chips (shared by single and batch) with fine-tune sliders, photo chosen or dropped on Before, labels in one text box, pasted or imported from a BDD100K file (drawn on Before), a step-by-step view while a job runs (depth map, Canny edges, prompt, diffusion preview), before/after with the label check (decision, reasons, kept / lost / new boxes); batch mode (`#/batch`): many photos × chosen weathers × times of day, optional BDD100K label file, live pass/review/reject counts, zip export with `results.csv`; review queue (`#/review`): the human's last call per image (keep as is, keep with fixed labels, regenerate, dump), label editor, saved in the browser, zip export with `decisions.csv` |
| `notebooks/kaggle_weather_e.ipynb`, `notebooks/weather_e/` | Kaggle notebook: benchmark of E against D, and its own code (night to day experiments, extra metrics; tested by the backend's pytest, not used by the app). It clones the repo's `main` branch |
| `notebooks/kaggle_verify.ipynb` | Kaggle notebook: runs `python -m verify run` with diffusion on BDD100K val (T4 x2) |
| `.github/workflows/ci.yml` | CI: frontend lint/typecheck/test/build, backend ruff/pytest |
| `.github/workflows/deploy-backend.yml` | CD: deploys the backend to Modal on pushes to `main` |

## Run locally

Backend. Physics-only mode (`use_diffusion=false`) runs on CPU; without `torch` installed it
uses a simple depth ramp instead of the depth model. Diffusion mode needs a CUDA GPU (or
Apple MPS) and `requirements-gpu.txt`:

```bash
cd backend
python -m venv .venv && source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements-gpu.txt                  # or requirements-dev.txt for tests only
uvicorn app.main:app --reload --port 8000
```

Set `ALLOWED_ORIGINS` on the backend (comma separated) to the frontend URL(s), for example
the Vercel domain.

Frontend:

```bash
cd frontend
cp .env.example .env.local      # set VITE_API_URL if the API is not on localhost:8000
npm install
npm run dev                     # http://localhost:3000
```

The frontend is deployed on Vercel with `frontend` as the root directory.

### Frontend layout

`frontend/src` is organised by feature. `src/architecture.test.ts` checks the import rules on every test run.

```text
src/
├── main.tsx
├── app/        App shell (react-router HashRouter, route table in routes.ts; batch and review are lazy-loaded on their
│               first visit, then stay mounted), Sidebar/Topbar (Layout.tsx), App.css, index.css
├── features/
│   ├── single/   SingleView
│   ├── batch/    BatchView (screen only); model/ batch.ts (items, CSV, zip), batchRun.ts (Batch run)
│   ├── cvat/     CvatView: log in to CVAT, project, send the saved images (app/CvatPage.tsx hands it the review queue)
│   └── review/   ReviewView, LabelEditor; model/ review.ts, reviewQueue.ts
└── shared/
    ├── api/      client.ts (types, request, ApiError, jobs), run.ts (Generation run)
    ├── lib/      export.ts, labels.ts, presets.ts, runTiming.ts (no React)
    └── ui/       one folder per widget or subject: icons/, spinner/, mascot/, tip/, motion/, dialog/, fileDrop/, labels/, run/, steps/, toast/, weather/
        ├── weather/  WeatherSettings (the Weather card)
        ├── run/      RunCard (children = render prop `(eta, etaId) => button`), useRunTiming
        ├── labels/   LabelsInput, useLabels, LabelCheck (the label check and box overlay)
        └── toast/    toasts.ts (the store), Toaster (the corner that shows them)
```

- `app/` imports `features/` and `shared/`. A feature imports `shared/` only, never another feature or `app/`. `shared/` imports neither.
- From outside a feature, import only its `index.ts` (public API) or `page.ts` (its lazily loaded page; review has one so the queue provider can load with the shell while the page is split out).
- Routes (`app/routes.ts`): `#/` single, `#/batch`, `#/batch/:key` (the item dialog), `#/review`, `#/review/:id` (the item shown), `#/cvat`. Old `#batch` / `#review` links still work; any other address goes to `#/`. Only `app/` uses react-router: features get the open item and a callback as props (`openKey` / `onOpenItem`, `currentId` / `onSelect`) and work without them. Views stay mounted once visited (hidden when not shown), so Single keeps its photo and result and a batch keeps running. Batch and review code is fetched when the browser is idle after the first view, and their Suspense boundaries are always mounted: a first visit (a router transition) keeps the current view on screen until the new one is ready, so there is no blank frame. Navigation replaces the history entry, as before.
- No other `index.ts` barrels, and no top-level `utils/`, `hooks/` or `types/` folders.
- Every widget in `shared/ui` sits in its own folder with its stylesheet and test (no loose files at the `shared/ui` root). Building blocks with no domain knowledge: `icons/`, `spinner/`, `dialog/` (Dialog: focus, Escape, backdrop, focus back on close), `fileDrop/` (useFileDrop, DropHint: the marching-ants frame with the mascot while a file is dragged over), `tip/` (HoverTip: the ⓘ note shown on hover or keyboard focus, a native popover placed above its button by script, below only when there is no room above, so no card clips it; InfoIcon), `mascot/` (Mascot with blinking eyes, `watch` = eyes follow the pointer; MascotLoader = the run spinner E; DriftingClouds for empty frames), `motion/` (prefersMotion, the button ripple installed once by `App`, `Bump` (a number that pops when it changes), `useCountUp`, `Confetti`). Domain widgets used by two features go in a folder by subject (`labels/`, `run/`, `steps/`, `toast/`, `weather/`). Buttons, cards and the switch stay plain markup with shared classes (`primary`, `secondary`, `card`, `switch` in `app/App.css`): a wrapper would only pass a class name on. `shared/lib` imports nothing from `shared/ui` (checked).
- Window sizes (2026-12-11, `app/responsive.css`; what belongs to one feature is at the end of its own stylesheet): phone up to 760 px (one column, the menu is a tab bar at the bottom, the review calls float above it; Generate stays in the page, where it covers nothing), tablet or phone on its side 761 to 999 px (icon menu, settings under the page in two columns), computer from 1000 px (three columns; icon menu up to 1100 px), large screen from 1700 px (wider shell). `@media (pointer: coarse)` gives fingers bigger targets. `shared/ui/media/useMedia.ts` is the media query hook. In a zoomable picture two fingers zoom and one scrolls the page until it is zoomed in (`useZoom`).
- Toasts (`shared/ui/toast`, built on `react-toastify` since 2026-12-09: it stacks them, slides them in and out and moves the others into place, holds the time while pointed at, swipe to close on a phone; our look via `Toaster.css`, content in `ToastContent.tsx`; each app's store has its own `containerId`): one store per app, made by the shell and passed to the views as `toasts` (like the review queue, no context); `<Toaster>` sits in the shell, bottom left on a computer (over the sidebar's empty foot, clear of the Single/Batch switch and the Generate button), at the top on a phone. Tones `done` / `info` / `warn` / `error`, all with the cloud mascot, whose mouth tells them apart (`Mascot` prop `mood`; an error also has a red edge); the toast springs in and the mascot hops once; a toast closes after 5 s (8 s with an action, errors stay until closed), the line along its bottom shows the time left, and pointing at it holds the time; toasts stack (no limit, no replacing), newest nearest the corner. Use one for news the person may not be looking at, or for a step they may want to undo; errors about a field stay next to the field. Used for: Send to review (with "Open review"), a single run or a batch that ends while another tab is shown ("Show"), photos left out of a batch, a review call ("Undo"), clearing reviewed images (no confirm dialog any more, "Undo" puts them back, `reviewQueue.restore`), a review regenerate that ends on another tab. Toast actions that change the view get a callback from the shell (`onShow`, `onOpenReview`), since features do not know the routes.
- Single and batch send results to the review queue through the shell: `App.tsx` passes `onSendToReview`, which calls the review feature's `toReviewItem` and the review queue's `add`.
- Tests sit next to the code they test. Whole-app journeys live in `app/`: `single.journey.test.tsx` and `batch.journey.test.tsx` (through to the review queue); `App.test.tsx` covers the shell (sidebar, routes, the shared run timing). Tests that fake the server use `shared/api/fakeServer.ts` (`json`, `job`, `verification`, `answerJobs`), so a change in the API's shapes is fixed in one place; only tests import it.
- No server-state cache library: the only server state is a job being polled, and it belongs to the Generation run that started it. Review queue items are client data kept in IndexedDB. See [ADR 1](adr/0001-no-server-state-cache-in-frontend.md).
- `shared/api/client.ts` stays one module that mirrors `backend/app/main.py`: see [ADR 2](adr/0002-api-client-is-one-module.md).
- Motion (2026-12-09, the 30 animations the user picked from the polish board): every animation is inside `@media (prefers-reduced-motion: no-preference)`, and JS-driven extras (ripple, review stamp, row leaving, confetti, thumbnail leaving) check `prefersMotion()` first, so with reduced motion everything still works, only still. App-wide motion (button lift and press, ripple, switch spring, seed roll, slider grip, sidebar icon hop, the logo's sun, striped live progress bars, view fade-in) is in `app/motion.css`, imported after `App.css`; motion that belongs to one widget sits in its own stylesheet. jsdom has no `matchMedia`, so tests see no motion.
- Short texts (same pass): the run card's estimate box is gone, the estimate sits in the Generate button (`≈ 3 s`, `aria-hidden`, read out as the button's description); "Real diffusion" explains itself in an ⓘ; in the batch grid a pointed-at photo lifts and zooms inside its frame (`.thumb-frame`), and the "Add photos" tile (`AddTile`) wakes up like a drop zone on hover or drag; the labels input's "optional, BDD100K .json" note is an ⓘ; the review page's "Saved in this browser" is a cloud-tick icon; the empty review stage and the keyboard-shortcut list lost their extra paragraphs; the batch drop zone lost its weather hint; a paused batch says only "Paused". Matched to the board the same day: labels are one "+ Labels" button that opens the labels box (2026-12-10: paste, import or edit in one place; single links a line to its box on the photo both ways and shows the count on the button; single draws the labels on Before as soon as they match) on one row with the photo's time and the ⓘ (`LabelsInput` prop `lead`); the header keeps its Single / Batch switch (user's choice); "Change photo" shows only while the photo is pointed at or its picker has focus (always on touch screens); the batch drop zone ("Drop photos and labels", "Choose files" takes photos and a labels .json) shows only while the batch is empty, then shrinks into the photo grid's first tile, "Add photos" (2026-12-10: one place to add photos; `useZoneMorph`); the review legend says "new" and a new object shows "+ Add" while pointed at or focused. Run progress (the After frame in single and batch, `RunProgress`): a strip at the bottom (heading, time left, striped bar); while the run starts, waits in line or runs on an old server, the weather spinner (A) turns in the middle of the frame and the strip's ⓘ "Why it waits" holds the sentence (also read out through a hidden `role="status"`); the ⓘ's note spans the strip and opens upwards, inside the frame. The mascot loader is no longer used there (kept for later). One button style in two colours: `.primary` (Generate, Keep as is, Download, ...) is the `.secondary` pill (1.5px ink outline, lift with a hard 3px ink shadow on hover, press) filled orange, no glow; disabled it is peach with the dashed grey edge of a disabled `.secondary`. "Change photo" (single, on the photo) lifts, presses and ripples like the other buttons (`.change-photo` is in the ripple selector). The label check card is the board's: a 104px ring on a peach track, the badge (Pass / Needs review / Rejected) and headline, one muted line ("4 of 7 kept · 2 small cars lost · 1 new without a label") and an ⓘ with the reasons, what it compared with, and the weather and layout scores (its note opens to the right of the ⓘ and may hang below the card, which does not clip: `.card.label-check { overflow: visible }`; on a phone it spans the line); Metadata sits under "How it was made" in single, not in the card. The result's download is an orange arrow into a tray (no fill), the arrow bobs on hover and drops in on press. Weather chips ripple on every press (orange wave, sized to reach the farthest corner from the pointer, so it is seen spreading) and burst their ring even when already on; ripples sit in a clipped `.ripple-layer`, so a button need not clip (chips must not: their ring bursts outside). Single's empty Before zone looks like batch's import zone (user): white, grey dashed edge, mascot, "Drop a photo and labels", "or", a "Choose a photo" button look (the whole zone opens the picker), "a clear-day photo" (hidden on a phone); the look is shared in `fileDrop/dropZone.css` (`.card .empty.drop-zone`, `.choose-files`). Drop zones wake up while files are held over their card (`fileDrop/dropZone.css`, loaded by useFileDrop: `.drop-zone.over` = cream, an orange edge marching round, the mascot bouncing with a wider smile (Mascot `grin`), text "Let go to add it / them"); pointing at a zone with a mouse wakes it the same way (`.hovered`, `useZoneHover`, mouse only), keeping its "Drop …" text; single's empty Before zone and batch's import zone do this, and the full-card DropHint cover is left only for single with a photo shown (no zone left). The real-diffusion knob squashes and rebounds on every flip (`RunCard` alternates `squash-0` / `squash-1`, keyframes on the `scale` property so the slide's transform is untouched; nothing on page load; as on the polish board, at the user's request: 0.36 s spring slide (`linear()` easing: overshoots 2.4 px, inside the 3 px gap, and rebounds once), squash around the knob's centre 1.3 × 0.82 at 20 % (mid-track, so it never pokes out), landing squish 0.92 × 1.08 at 45 %, 1.03 × 0.97 at 70 %; on and off mirror each other (measured: knob edges stay within 1.5–44.5 px of the 46 px track); the slide is the `translate` property, not `transform`, because `scale` would also stretch a transform's 20 px slide and push the knob out of the track only when turning on). A new random seed rolls like a counter (the old number up and out, `.seed-out`, the new one up from below; both run on one clock, `--seed-roll` 0.34 s with no overshoot, so they stay one box apart the whole way). ⓘ tips spring out of their icon (from 55 %, 0.38 s, with a little overshoot) and shrink back into it on close (`.tip.leaving` for 160 ms, hidden from screen readers); no tail (as on the board; cursor `pointer` on the ⓘ) and the ⓘ fills dark while its tip is open (`.info-icon .ring` / `.mark`). Per placement: `--tip-x` = where the ⓘ is along the tip (growth point), `--tip-from` = which way it springs (+10px for tips that open upwards); the run card's tip hangs from the whole switch row (`.run-card .switch-row .tip`), so the settings column does not clip it.
- Styles sit next to their owner: `app/App.css` holds the shell and the pieces every feature uses (cards, buttons, chips, the switch, fields) and is imported first, in `main.tsx`; each feature imports its own stylesheet (`features/<f>/<f>.css`, so batch and review CSS load with their lazy chunks) and each shared widget its own (`shared/ui/**/<Widget>.css`). A rule used by two features goes in `app/App.css`.

## Deploy the backend on Modal

`backend/modal_app.py` serves the same FastAPI app on a Modal GPU container (A10 by default, `WEATHER_GPU` to change it; see
[MODAL.md](MODAL.md) for your own account, the GPU choice and the model download).
One container serves all requests: it loads all models when it starts, runs generations one
at a time and answers job polls meanwhile (`MAX_INPUTS`), and stops after 5 idle minutes.
Jobs are kept in the container's memory, so `MAX_CONTAINERS` is 1: a poll must reach the
container that runs its job. Model weights are kept on the Modal Volume `weather-diffusion-cache`, so
only the first start downloads them (~6 GB).

```bash
cd backend
pip install modal
modal setup                                   # log in once
modal secret create weather-diffusion ALLOWED_ORIGINS=https://<frontend>.vercel.app
modal serve modal_app.py                      # temporary URL for testing, reloads on edits
modal deploy modal_app.py                     # permanent URL
```

Set `VITE_API_URL` in Vercel to the URL that `modal deploy` prints (ending in
`-weatherapi-web.modal.run`), then redeploy the frontend. To change the allowed origins
later, recreate the secret with `--force` and redeploy.

Costs and timing:

- Every request, the physics-only preview included, runs on the GPU container.
- After an idle period the first request waits for a cold start: the container loads
  the models from the Volume (tens of seconds; the very first start also downloads them).
- `GPU`, `MAX_CONTAINERS` and `SCALEDOWN_S` at the top of `modal_app.py` control speed
  and cost. More than one container needs a shared job store first (e.g. a `modal.Dict`).

### Jobs: progress while it runs

The web app starts a job instead of waiting on one long request:

- `POST /api/jobs` takes the same form as `/api/generate`, checks the input (422 / 413 /
  503 like `/api/generate`) and returns at once (202) with the job.
- `GET /api/jobs/{id}` returns `status` (queued / running / done / failed),
  `queue_position`, `elapsed_s`, `eta_s`, `steps` (source, depth, scene, controls,
  prompt, diffusion, physics, check; each waiting / running / done / skipped), `diffusion`
  (`step` of `steps`), `artifacts` (`source`: the photo's look, timeofday / weather /
  method; base64 JPEG thumbnails `depth`, `segmentation` (the
  photo dimmed, with sky, road, snow ground, cars and street lights painted in; absent
  when SegFormer is off, `segmentation_error` says why), `canny`, `preview` (a rough decode
  of the latents every 3 diffusion steps) and `physics` (the picture after the weather
  layer), the `prompt` with its dropped phrases, strength, ControlNet scales and
  `work_size`, and the `scene`), and once done `result`: the same body as
  `/api/generate`. A failed job has `error`.

The step cards ("How it was made", `shared/ui/steps/StepGrid.tsx`: `StepGrid` +
`HowItWasMade`, a disclosure closed by default) show one card per step, read in step order:
your photo / depth / scene, then edges and the wide prompt, then the big diffusion preview with
the weather and details cards stacked beside it, then the check with the run details beside it. Each card keeps one size from waiting to done. Each card
shows its step's output as soon as it arrives; the running step shows a small weather spinner
with what it is doing. Once the image is back, a "Run details" card (`RunDetails.tsx`, prop
`record` = the result's meta + the output name) closes the grid with only what no card shows:
model and device ("on GPU"), seed, how the labels were held (and the depth fallback when the
ramp was used), plus "Download run record (.json)" with the full meta, named like the image
(`{stem}_{weather id}_s{seed}.json`; the single image download uses the same name). Single and
the batch item dialog show it; the raw "Metadata" dump is gone.

What the cards say (board `scratchpad/ui/howmade-content.html`, user took A + P1 K1 D1 T1 N1
R1): plain titles from the server (`app/jobs.py` `STEPS`: Your photo, Distance, Scene,
Outlines, Prompt, Diffusion, Weather on top, Details restored, Label check), a note right under the picture
saying what this run found or why it matters ("City street · rain lands on road and cars",
"Near is bright. Fog thickens with distance."), and the tool behind the step as a small grey
tag at the card's foot (Depth Anything, SegFormer, Canny, CLIP text, ControlNet, physics,
OpenCV, YOLO + CLIP). The app runs implementation E (2026-12-11): "Weather on top" shows the
picture before E's last step, "Details restored" the final one (the photo's edges and signs
brought back, `weather_gen/preservation.py`) as a close-up of the spot it changed most (artifact `details_zoom`,
picked by `biggest_change`; H13: zooms in, then a line wipes it sharp), because the whole picture
looks the same at this size. "Your photo" has two tags (look, labels). The prompt's numbers are meters:
Change = img2img strength, Keep shapes / layout / colours = the Canny / Depth / Tile ControlNet
scales, 0-100 (one column on a phone). Diffusion keeps its count and bar while it runs and
becomes one line once done ("30 steps at 1024 × 576 · 9.2 s", same height). The label check
card shows the verdict small (52 px `Ring` and `DecisionBadge` exported from `LabelCheck.tsx`,
"3 of 6 objects found again", weather ✓/✗). Times only on steps that took 2 s or more; the
summary says where the time went ("12 s · most of it diffusion (8 s)") when one step took
more than half.

Moving between pages (board `scratchpad/ui/switch-pages-demo.html`, user took S1 + P2): the
top bar's Single / Batch switch has one dark pill (`.mode-thumb`) that slides to the chosen
button with the knob's spring and resizes to fit it (`useSlidingThumb` in `app/Layout.tsx`;
single and batch each have their own top bar, so the switch on the page that comes in plays the
slide from the old view's button, kept in the module variable `lastShown`, so a switch mounted
on a first visit to batch slides too; words change colour as the pill reaches them; the switch
clips the pill (`overflow: clip`) so the spring's overshoot stays inside; the slide animates
`transform` only (translateX + scaleX from the old button), not `left` / `width`, because the
browser runs transforms off the main thread and the main thread is busy drawing the new page:
with `left` the pill jumped). Pages follow the menu order
(Generate, Batch, Review): `app/pageSlide.ts` `usePageSlide` slides the new page's cards in from
the right going down the menu, from the left going up (0.3 s), after the old view has left:
the old view stays a moment (`.view.leaving` overrides its `hidden`; its moving columns are laid
over the new ones' places as `.leaving-col`, without their divider line, and slide out the other
way in 0.11 s), then the new page starts, so two pages never show at once. The top bar never
moves. The old `view-in` fade on every `.view > *` was removed: it faded the top bar too and
fought the slide (user: "looks pretty off").
Single and batch share the settings column's look, so between them only the main column moves;
to or from review the settings column moves too. The new columns are measured before their
slide-in starts (a transform would shift the measured box), and the leaving columns drop their
margins and divider through `.view.leaving > .leaving-col`, which outranks the layout's
`.main:has(+ .settings)` and `.settings` rules (with plain `.leaving-col` the old divider slid
out beside the real one: the "flick" the user saw). Reduced motion: instant. Test
`pageSlide.test.tsx`.

Motion in "How it was made" (`StepGrid.css`, all moving parts inside
`prefers-reduced-motion: no-preference`; ids from the board `scratchpad/ui/howmade-motion.html`):
H2 a step that finishes while you watch pops its dot green and draws the check; H3 the running
card's edge is a march of orange dashes with a breathing halo (pseudo elements); H4 pictures
arrive their own way (depth scanned, scene spread, edges traced, weather picture developed);
H5 prompt chips pop in in order, cut phrases get a strike drawn (H8, a sweep over the check card,
was removed: too little to see; so was H9, a thread behind the cards); H6 the diffusion count runs up
between polls (`useCountUp(n, ms, 'last')`) and the preview un-blurs with `--f` = share of steps
done; H7 a burst of rain, snow or fog over the physics picture; H10 one pip per step on the summary; H11 the disclosure grows and shrinks (`::details-content` +
`interpolate-size`, instant where unsupported), its arrow turns, the cards rise in (the grow and
the arrow are the shared `details.smooth`, App.css + app/motion.css, also on Fine-tune, whose
sliders rise in; the clip reaches 8 px past the edge for slider handles; its content is a
`flow-root` and gaps sit inside it, not on the summary, so nothing snaps at the end of closing); H12 the Run
details rows come in 0.45 s after the card shows (time for the scroll), 140 ms apart, each value
rolling down into its row, then the download arrow bobs. Arrivals (H2, H4, H5, H7) only play
for what comes in while the grid shows that job (`useArrived(present, job.id)`), so opening a
finished run or a batch item does not replay them; H11 and H12 play on every open.
Fast steps can all finish between two polls (700 ms) and would land at once, so `HowItWasMade`
shows `useStagedJob(job)` (`stepMotion.ts`): the steps the server has finished are replayed one
at a time, each running for about 0.7 s (two 350 ms phases) and done as the next one starts; a
finished job reads as running until the replay ends. A job first seen finished and reduced
motion are not replayed, and the result itself (After frame, label check) is never held back.
In Single (`HowItWasMade` `follow`), while "How it was made" is open the page follows the
running step (its card scrolled just into view as the replay reaches it), then the Run details
card; once its rows have come in (`SHOWN_MS`, 2.4 s) it calls `onShown` and Single makes the
final jump to the Before & after card, then replays the result's own animations (wipe, boxes,
the check's ring: the After frame and `LabelCheck` are re-keyed by `replays`), which had played
while the page was down at the steps. With "How it was made" closed the jump to the result is
immediate. Batch does not follow and never scrolls; its "How it was made" keeps one height
through a batch (within 1 px at 1366 and 390): a running step's spinner fits inside its picture
frame, the waiting prompt frame fills the prompt box instead of taking a 16:6 shape, and the
running card's 2 px edge takes half a pixel off its padding.

On the Generate page one "Before & after" card holds the photo and the After frame. During a
run the After frame shows the progress (`RunningFrame` / `RunProgress` in
`shared/ui/steps/RunProgress.tsx`, with the spinner while the job starts or waits in line),
then the result. "How it was made" shows under the label check from the click and fills in, so
nothing above it moves. In Batch, a running batch shows the run card
(`features/batch/components/BatchProgress.tsx`: count, bar in the colours of the check's calls,
pace, pause / resume / cancel the rest, and a tile per call that filters the photos), one sheet
of photos (`PhotoSheet` in `BatchLive.tsx`: each photo keeps its place and turns into its result
there, so nothing moves while the batch runs; photos can be added and waiting ones taken out),
and a "Now making" card
with the image on the server, its After frame and its "How it was made". Each item keeps its
finished job; the item dialog (also open on a running item) shows its steps. An older server
without the job API shows the progress only and says so. While single or batch works, its tab
in the sidebar shows the status ("Step 3 of 7", "2 of 6", "Paused"); a tab change scrolls the
new view to the top.

The server owns the step list (`app/jobs.py` `STEPS`, `SKIPPED_BY_MODE`): ids, labels,
order and which steps a mode skips come with every job, and the frontend draws a card only
for the steps it receives. A step is done when the work reports it through
`weather_gen.progress`: the generator reports depth to physics, `app/generation.py` reports
`source` and `check`, or reports them with `skipped=True` when they do not run. A new step
= one entry in `STEPS`, one `progress.report` call, and a card in `StepGrid` if it has
something to show.

Jobs run one at a time and share the lock of `/api/generate`. Finished jobs are forgotten
after an hour (at most 100 kept). The time estimate uses the last five runs of the same mode
(diffusion or preview), and during diffusion the measured time per step. The web app falls
back to `/api/generate` when the backend has no job API (404).

### Batch mode (frontend)

Batch mode runs in the browser on top of the job API; there is no batch endpoint. It sends
every photo once, all in one weather (the same Weather card as single mode: weather, time of
day, Fine-tune), as its own job, at most two at a time (the
backend still generates one at a time, so the second one waits in its queue). Each job
returns the image and its label check, exactly like single mode.

- Labels: an optional BDD100K label file (2018 `bdd100k_labels_images_*.json` or 2020
  `det_*.json`), pasted or imported into one text box (`LabelsInput` + `LabelsEditor`, rules in `frontend/src/shared/lib/labels.ts`): the text is the only source, an imported file fills it in with the labels of the photos at hand (an entry per photo as photos are added) and can be edited there; importing over labels, or Clear, offers Undo in a toast; bad JSON names its line and disables Generate. Boxes are matched to photos by file name without the extension and sent as
  `boxes`; photos without labels are checked against the detections on the original.
- Photos: added by picking or dropping (appended; photos already in the batch are skipped), removed one by one or all at once.
- Limits: 200 photos per batch. Photos stay in the browser; nothing is stored on the server.
- One weather per batch: for another weather, start a new batch. Clear by day shows a warning
  (it changes nothing).
- Estimate: photos × the time per image (measured on the last batch in the same
  mode, else 15 s diffusion / 3 s preview). While it runs, time left uses the real pace.
- Pause stops new jobs (running ones finish); "Cancel the rest" drops the waiting ones.
- "Download results (.zip)": `{stem}_{weather}_s{seed}.jpg`, `.json` (meta, the check, the
  source file) and `results.csv` (one row per image, columns like `python -m verify run`,
  plus `output`, the generated file's name).
- Both zips name images the same way (`shared/lib/export.ts` `outputName`) and share the check columns
  (`CHECK_COLUMNS`: kept ... `label_source`, `source_timeofday`, `source_weather`, `reasons`),
  so a batch file and its review decision line up.

### Review queue (frontend)

- Since 2026-12-10: the image's name, the check's call and ‹ 1 of 8 › share the top bar's row with
  "Review queue" (`.review-now`, one line on a computer), so the picture starts at the card's top.
- Regenerate opens quick picks (`RegenerateMenu.tsx`, `model/regenerate.ts`): try again, softer or
  stronger weather (the weather sliders x 0.7 / x 1.3), all with the next seed, and a "Real diffusion"
  switch that starts the way the image was made. The pick that answers the check is marked and first.
  R opens it, R again tries again.
- Board "A · Tidy up": the top bar says the check's call and what it found
  (`DecisionBadge` + `CheckLine`); rows say why (`shared/lib/checkNote.ts`); the legend counts only the
  kinds that are there. On an image with a call, that call's button is
  ticked in its colour: pressed again (or its key) it takes the call back, another button changes it. A decided picture gets
  its stamp and fades into the next (`stampCall.ts`, a copy over the next picture, so nothing waits; the
  last one fades over "All reviewed"); new boxes land one
  by one and lost ones pulse. "Wipe" is a fourth view (`WipeLine` in `LabelEditor`). Regenerate shows
  the step pictures (`RegenSteps.tsx`; a quick run's steps are replayed after it ends, and the new image
  waits for them, 14 s at most; each picture shows under its own step's name, the weather
  passes over its picture, and the details zoom into the spot that changed most, sharpen and zoom back out), then "· was 1" by the check's call and "Bring back" with a small picture by the buttons, back to the old
  image (kept in memory until the next call or reload). With every image decided, `AllDone.tsx` takes the
  picture's place until a row or arrow opens an image again.
The human makes the last call on every generated image; the check only sorts the queue.

- What lands there: every finished batch image, and single results sent with "Send to
  review". Images the check passed stay out of the queue until the last row of the list, "N passed the check", is pressed (or the
  image was sent or regenerated on purpose). Order: rejects, then reviews, oldest first.
- Empty queue: the review card keeps its place with a grey stage, the buttons "Run a batch" and
  "Generate one image" (the shell passes `onOpenBatch` / `onOpenSingle`), and, when the check
  passed some images, "Review them too" (shows the passed ones). The list shows "Your four calls": the calls with their keys, one pressing itself at a time; Export and the shortcuts sit at the column's bottom in every state (`.review-foot`).
- Decisions: **Keep as is** (K; counts for the graded labels-kept metric), **Keep with fixed
  labels** (F; only after a label change), **Regenerate** (R; quick picks, next seed, original labels;
  replaces the image and clears the call), **Dump** (D). Arrows move, Space shows the original.
- Label editor (`features/review/components/LabelEditor.tsx`): select and move or resize a box, draw one (B), delete
  (Del), change its BDD category, undo (Ctrl+Z), click a dotted "new object" to add it as a
  label. Boxes equal to a starting label keep the check's colour; changed ones are orange; a
  lost label moved away stays as a red "lost here" ghost. Images checked against the detector
  (no labels sent) start from the detections on the original. Before shows the labels that
  were sent (cyan, read-only) instead of the check's boxes.
- Layout: on a computer (1000 px wide and up) the image runs edge to edge of the card on a dark
  stage, and the controls float on it: edit tools top left (a vertical pill), Before / After /
  Flick top right, the legend bottom left (the selected box's category and "Zoom to box" take
  its place while a box is selected), zoom bottom right. On a tablet or phone the tools sit
  above the image and the legend below it, because the image is too small to cover.
- Moving to another image keeps the editor (and its `<img>`) mounted: its state starts over (`itemKey`), the old picture fades out at its old zoom over the new one and the new boxes fade in (0.22 s).
- The check's call sits in the top bar's row; its reasons show in a popover only
  while the ⓘ after it is pointed at (or focused with Tab); a click does not keep it open. There is no reasons line above the image any more, so the image starts
  higher and never moves when the reasons change length.
- Looking closely: scroll zooms around the pointer (up to 8x), dragging the picture or the
  middle button moves it when zoomed in, double-click zooms in or back to fit, `+` / `-` / `0`
  and the zoom pill (bottom right) do the same; Z (or "Zoom to box") centres the selected box
  at up to 4x; H hides the labels; Esc drops the selection. The switch reads Before / After /
  Flick, and the original is drawn in the same zoomed view, so the three compare the same
  spot with the boxes on top. Box lines are 2 px (3 px selected) at any zoom: the layer is
  scaled with CSS, which `vector-effect: non-scaling-stroke` ignores, so the widths and dashes
  are divided by `--zoom` (`review.css`). The zoom maths is in `shared/ui/zoom/useZoom.ts` (tested), shared with the batch image dialog
  (`ItemDialog.tsx`): a pinned title row (the check's call, ‹ › or the arrow keys through the images the
  filter shows, download, Close; `Dialog` prop `head`), before and after zoomed together (click a
  box, scroll, drag, `+` `-` `0`), a legend with counts and "Hide boxes" (H). Shared pieces:
  `ZoomControls`, `DownloadLink`, the square ‹ › `ArrowButton`.
- Storage: IndexedDB in this browser (`features/review/model/review.ts`, database `weathergen`, store `review`;
  the photo is kept as a Blob), so a reload keeps the work. Nothing goes to the server.
  The "Clear reviewed" button in the Export head (same bin button as batch's "Remove all", `.bin-button` in `App.css`; only once something is reviewed) deletes the decided items; a toast offers Undo.
- Right column: one "To review" card (progress tiles, then the list; on a computer it takes the
  column's free height and the list scrolls inside it; the tiles to go / kept / fixed / dumped
  also filter the list, the chosen one again shows all; each row shows the thumbnail, the name
  with its first part bold, weather and seed, and the check's badge or your call), the Export card, and the keyboard
  shortcuts as a folded accordion (its open state is remembered; hidden on touch screens).
  Longer notes (what counts for the score, the queue order, what the zip holds) sit in ⓘ
  popovers that show while pointed at.
- "Download decisions (.zip)": `images/{stem}_{weather}_s{seed}.jpg` for kept images,
  `labels.json` (BDD100K format, `attributes.labels_fixed`) and `decisions.csv` (human
  decision next to the check's numbers; use it to tune the pass/reject thresholds). The page
  also shows how often the check agreed with the reviewer on its clear calls (pass = kept as
  is, reject = not kept as is).

## Verify generated images

`python -m verify run` generates each target condition for clear-day labeled images and
checks that their ground-truth boxes survive. For every image it detects objects on the
original and the generated image (Ultralytics YOLO), keeps only the ground-truth boxes the
detector also finds on the original (fair baseline), matches them to the generated
detections (Hungarian, IoU >= 0.5, same class) and adds a layout check (SSIM of Canny edges)
and a weather check (OpenCLIP: target text vs "a clear sunny day"). Decision per image:
pass (kept rate >= 0.9, at least 0.9 of the checkable labels and half of all labels matched, no large object lost, weather agrees), reject (kept rate < 0.7) or
review, with the reasons for anything short of pass. These thresholds are starting values,
to be calibrated against human review. The check never drops an image: a human reviewer
makes the final call (keep, fix the labels, regenerate or dump).

```bash
cd backend
pip install -r requirements-verify.txt          # GPU host; installs the diffusion stack too
python -m verify run --images /path/to/bdd/images/100k/val     --labels /path/to/bdd100k_labels_images_val.json --limit 50 --out verify_out
# options: --conditions night,dusk,rain,fog,snow  --preview (physics only, CPU)
#          --device cuda:0 --detector-device cuda:1  --clip none  --all-times
```

Output in `--out`: `{stem}_{condition}.jpg` and `.json` (generator meta, source and the
verification with per-object results), `results.csv` (one row per image), `objects.csv`
(one row per baseline box, for kept rate by object size) and `summary.json` / `summary.md`
(per condition: pass / review / reject, kept rate overall and by size, weather pass rate,
layout SSIM, seconds per image, images per hour). Models are loaded before timing starts,
so seconds per image is generation time only. Label files: BDD100K 2018 or 2020 det JSON
(clear daytime images only unless `--all-times`), or a simple list
`[{"file", "boxes": [[x1, y1, x2, y2], ...], "labels": [...]}]`. BDD traffic signs are not
a COCO class and are left out of the kept rate.

### Photo description (source look)

Before generating, the API describes the uploaded photo with OpenCLIP zero-shot
(`verify.source`): time of day (day / dusk / night) and weather (clear / overcast / rainy /
foggy / snowy). With `source_timeofday=auto` (the web app's default, "Taken at Auto" under
the photo) the detected time of day is what the generator assumes, so a night photo turned
into clear day takes the night -> day path. Every response carries it as `source`
(`timeofday`, `weather`, scores, `method`, `not_clear`, `used_timeofday`). The single page
shows no line for it: after an Auto run the "Taken at" pill says what was found ("Taken at
Auto · night", also in its menu), and only a rainy, foggy or snowy original gets an amber tag
("⚠ rainy photo") whose hover note says the generator expects a clear photo. The pill
(`PhotoTimeField`, prop `detected`) is a `.secondary` button with a clock icon that opens the
same menu as "+ Labels" (`shared/ui/menu/`: `useMenu` = open/close, focus on the chosen item,
arrows / Home / End, Escape and a click elsewhere close; `Menu.css`), its items
`menuitemradio` ("+ Labels" itself has no menu any more); a native select was tried and dropped because its list is the browser's own
blue one. Without CLIP the time of day falls back to the brightness rule
(`method: "brightness"`, weather unknown).

Measure its accuracy against BDD's `weather` / `timeofday` attributes (partly cloudy counts
as clear, undefined is skipped):

```bash
python -m verify source --images /path/to/bdd/images/100k/val --labels /path/to/bdd100k_labels_images_val.json --limit 500 --out verify_out/source.csv
```

It prints the accuracy and the confusion counts per attribute and writes one CSV row per
image. Checked so far only on 10 clear-day BDD images on CPU (all day + clear, ~0.9 s per
image on CPU); night, rain and fog accuracy is not measured yet.

On Kaggle, import `notebooks/kaggle_verify.ipynb` (File > Import notebook), set GPU T4 x2
and Internet on, add the dataset `solesensei/solesensei_bdd100k`, then Save Version > Save &
Run All. It clones the repo (`BRANCH` in the first cell), installs `requirements-verify.txt`
and writes `/kaggle/working/verify_out.zip`. 50 images x 5 conditions take about an hour.

### The check in the API

`POST /api/generate` checks every result unless `verify=false` and returns it next to the
image (the image is returned whatever the decision):

- `verification`: `decision` (pass / review / reject), `reasons` (why not pass),
  `label_source`, kept / baseline counts, `objects` (each reference box with `kept`),
  `invented_objects`, `layout_ssim`, `weather_agreement` and `target_text`;
- `verification_error`: why there is no verification (`not requested (verify=false)`,
  `check unavailable: …` when the detector could not be loaded, or `check failed: …` when
  the check crashed; the traceback goes to the log); `verification` is then null.

Error policy (`app/generation.py`): only the generation itself fails a request or a job. A
crashing check becomes `verification_error`; a crashing photo description falls back to the
brightness rule (`source.method: "brightness"`, the reason in `source.error`).

Reference boxes: the request's `boxes` that carry a category, e.g.
`[{"box": [x1, y1, x2, y2], "category": "car"}]` (BDD names; plain `[x1, y1, x2, y2]` boxes
are pinned but not checked). Without any category the confident detections (>= 0.5) on the
original are the reference (`label_source: "detector"`). The weather target text follows the
sliders (`verify.target_text`, e.g. "a photo of a street at night in heavy rain"); a clear-day
request has nothing to check, so it ends in review. The Modal image includes the check
(`requirements-verify.txt`); the YOLO weights are kept on the Volume (`VERIFY_DETECTOR`).
Ultralytics YOLO is AGPL-3.0: serving it over the network means the source must be
available (this repo is public).

## Checks

The same commands CI runs:

```bash
# backend
cd backend
pip install -r requirements-dev.txt
ruff check .
ruff format --check app tests verify
pytest -q

# frontend
cd frontend
npm ci
npm run lint
npm run typecheck
npm test
npm run build
```

## CI/CD workflow

- Do not push directly to `main`. Push a feature branch and open a pull request. CI runs on
  pull requests and on pushes to `main`.
- The protected-main ruleset requires the `Detect changes`, `Frontend_Weather_Gen` and
  `Backend_Weather_Gen` status checks, plus at least one approving review from another
  member. The PR author cannot approve their own PR, and a new push dismisses earlier
  approvals.
- The frontend and backend jobs are path-filtered. For README and docs-only changes both
  jobs are skipped, and skipped jobs count as passing required checks.
- Do not commit model weights, generated datasets, private images, credentials or local
  environment files.

### Deployment (CD)

- **Frontend:** Vercel deploys every push to `main` through its Git integration, and builds
  a preview for each pull request.
- **Backend:** `.github/workflows/deploy-backend.yml` runs when `backend/` (outside
  `backend/tests/`) or the workflow itself changes:
  - on pull requests, `Validate Modal app` imports `modal_app.py` (no Modal account used);
  - on pushes to `main` (and by hand from the Actions tab), `Deploy to Modal` runs
    `modal deploy modal_app.py`.
- The deploy job is skipped with a notice until the repository secrets exist. One-time setup:
  1. In Modal, create the app secret (see "Deploy the backend on Modal" above).
  2. In Modal, create an API token (`modal token new`, or Settings > API Tokens).
  3. In GitHub (Settings > Secrets and variables > Actions), add `MODAL_TOKEN_ID` and
     `MODAL_TOKEN_SECRET`.
- Deploying does not start a GPU: containers start only when a request arrives. The
  workflow never calls the deployed URL for the same reason. The image is rebuilt only
  when its definition changes (requirements, Python version).
