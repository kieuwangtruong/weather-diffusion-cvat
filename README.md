# WeatherGen CVAT Studio

> Developed from the team's **build phase project**
> [namhai923/weather-diffusion-N3-08A](https://github.com/namhai923/weather-diffusion-N3-08A)
> (Weather Diffusion, N3-08A). The generator, the models, the web app and the full commit history
> come from there; everything below "Weather Diffusion (N3-08A)" is the team's description.

What this repository adds:

- **Straight from the app to CVAT.** Log in to CVAT, create a project and send the saved images
  from the web page; no files to download and import. Objects YOLO **lost** or **newly found**
  become tags on the frames, so a reviewer opens the right images first.
  See [docs/CVAT.md](docs/CVAT.md).
- **From the review to training data.** Read the fixed labels back from CVAT and download a
  training set: before/after pairs for the weather change, and YOLO labels. See
  [docs/TRAINSET.md](docs/TRAINSET.md).
- **Its own Modal deployment**, with the GPU chosen at deploy time (A10 by default instead of
  T4), the models downloaded ahead on a CPU container, and the CVAT routes on a CPU function so
  that pushing images does not start the GPU. See [docs/MODAL.md](docs/MODAL.md).

# Weather Diffusion (N3-08A)

A controllable weather generator for labeled driving images (BDD100K). It turns clear-day
images into night, dusk, rain, fog and snow **while keeping the original bounding boxes
valid**, so the existing labels can be reused for the new image without editing.

Core principle: *change the light, never the geometry, then measure that you didn't.*

The project is judged on two numbers:

- the share of generated images whose labels are still correct (confirmed by human review);
- the number of labeled images produced per hour.

Repository layout, how to run the project and the CI/CD workflow are in
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## How it works

The generator runs img2img on a photoreal Stable Diffusion 1.5 model (Realistic Vision 5.1)
guided by three ControlNets: Canny protects object outlines, Depth protects the layout and
far objects with weak edges, and Tile (released early) keeps colours and textures. Around
the diffusion step:

1. **Sliders to prompt.** Weather is set with the CARLA `WeatherParameters` names
   (`cloudiness`, `precipitation`, `fog_density`, `wetness`, `sun_altitude_angle`,
   `sun_azimuth_angle`) plus `snow`. They map to prompt phrases and an edit strength.
   Weather and time phrases go first, and the prompt is fitted to CLIP's 77 tokens.
2. **Depth.** Depth Anything V2 runs once per image; the depth map feeds the Depth
   ControlNet, the scene priors and the fog.
3. **Scene priors before diffusion.** SegFormer masks (sky, road, vehicles) drive a physics
   start for the target condition: relighting for night and dusk, an overcast sky, a rain
   grade with a wet road and reflections, and snow cover. The model then starts from the
   target weather instead of a sunny image.
4. **Box pinning.** During denoising the ground-truth boxes are held to the input for part
   of the run, longer for small boxes, so labeled objects are not redrawn.
5. **Physics after diffusion.** Fog (Koschmieder model on the depth map), rain streaks and
   snowflakes are added last. They cannot move objects, so they keep labels intact and give
   exact, continuous control.
6. **Details restored.** The last step brings the photo's own edges, signs
   and lights back under the new light, most strongly inside the labeled boxes. Fog, where
   distant objects should fade, softens it.

Every output comes with a metadata record of what actually ran (prompts, strength, pinned
boxes, models loaded), so results can be reproduced and audited.

## The web app

- **Generate**: one photo, with weather and time-of-day choices, optional labels (pasted or
  from a BDD100K file), and a view of every step as it runs.
- **Batch**: up to 200 photos in one weather, with live pass / review / reject counts and a
  zip export.
- **Review queue**: a person makes the last call on each image (keep as is, fix the labels,
  regenerate or dump) and exports the kept images with their labels and decisions.
- **CVAT**: sends the saved images to a CVAT project, with boxes and YOLO lost / new tags.

## Research and design decisions

- **Diffusion, not GAN translation or simulation.** The topic asks for diffusion-based
  edits that keep the layout. ControlNet img2img is training-free, runs on a free Kaggle T4
  and supports slider control.
- **Clear-day sources only.** Day to night or rain removes information, which is easy.
  Night to day has to invent detail, which breaks labels; it is kept as an experiment only.
- **Physics where possible.** Fog, rain streaks and snowflakes are physics, not diffusion,
  because physics cannot move an object.
- **Rejected options.** 2D to 3D to CARLA and back (BDD has no 3D boxes, and CARLA renders
  its own assets); NVIDIA Cosmos Transfer (needs an H100-class GPU); large instruction
  editors such as FLUX Kontext or Qwen-Image-Edit (too large for a T4, weak numeric control).

## Development and benchmark

Four implementations (A to D) were built and benchmarked on Kaggle (GPU T4) with the same BDD100K
images and the same checks: a detector compares labels before and after generation, CLIP
checks the target weather, and image-quality scores check realism.

| Implementation | Idea |
|---|---|
| A | Canny + Depth ControlNet img2img, physics fog/rain/sun after diffusion |
| B | CLIP scene lock and a physics prior before diffusion |
| C | Triple ControlNet (Canny + Depth + Tile), relighting and detail restore |
| D | C plus the best ideas of A and B |

D won this round. It has since been replaced by E (below), which builds on it:

| Metric | Result |
|---|---|
| Labels kept (before the physics layer) | D 0.665 vs C 0.586 |
| CLIP weather check pass rate | 0.977 |
| Useful images per hour (pass threshold 0.7) | D 82.7 vs A 49 |

D was improved in steps, each tested on the benchmark:

- **D v1** added box pinning (from A), stronger fog and rain physics after diffusion, and a
  dusk prior (from B). Labels kept: 0.675, but the rain CLIP pass rate was only 0.375.
- **D v2** fixed rain. The long prompts were silently cut at 77 tokens and lost the rain
  words, so prompts now put weather first and are fitted to the limit. A rain grade before
  diffusion (wet road, reflections) gives the model a rainy start, and large boxes are
  pinned longer. Labels kept: 0.665; CLIP pass rate 0.977 overall and 1.0 for rain.
- **D v3** tried a night-to-day flare fix. It gave no visible gain, lost the only box of one
  image and failed the day check on another, so it was removed.

A later code-quality pass was benchmarked again against D v2: no regression.

**Implementation E** is D plus the details-restored step. It is the only generator in this
repository: the app and the verification both run it. The numbers above are for D; the
benchmark notebook for E (`notebooks/kaggle_weather_e.ipynb`, against D on the same images)
has no results recorded here yet.

**Known limits.** Small and far objects (traffic lights, distant pedestrians) are the main
source of lost labels. Night images keep fewer labels (0.56). One crowded parked-car image
fails with every implementation.

**Verification.** `backend/verify` checks every generated image the way the benchmark did:
a detector (YOLO) on the original and the generated image, a fair baseline of the labels the
detector finds on the original, Hungarian matching of those labels on the generated image,
a layout check and a CLIP weather check, then pass / review / reject with the reasons. A
batch run reports the kept rate by condition and object size, and images per hour (see
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)). The API runs the same check on every result
and returns it with the image; the web app shows the decision, the reasons and the kept,
lost and new boxes. The check never drops an image: a human makes the final call.

**Still to do.**

- Record the benchmark of E against D, above all for small and far objects and for night, where D
  loses most labels.
- Run the full verification on a GPU with a larger BDD100K sample
  (`notebooks/kaggle_verify.ipynb`): labels kept and images per hour for each weather.
- Review a sample by hand in the review queue. This gives the human-confirmed share of correct
  labels, and tells whether the pass and reject thresholds need to move.
