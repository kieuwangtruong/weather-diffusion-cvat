# Run on your own Modal account

This repository deploys to the Modal workspace of whoever runs it. Nothing points to the build
phase team's workspace.

## Set up (once)

Windows, from the repository root:

```powershell
pip install modal
.\scripts\modal-setup.ps1 -Profile kieuwangtruong -Origins "http://localhost:3000"
```

The script opens the browser so you can sign up or log in to Modal, stores that login as its own
profile, then creates the secret, downloads the models and deploys. It runs every Modal command
with that profile, so a team login on the same computer is never used.

Sign up in a browser where you are not logged in to the team's Modal workspace, or the token
will belong to the team.

By hand, on any system:

```bash
modal token new --profile kieuwangtruong
export MODAL_PROFILE=kieuwangtruong        # PowerShell: $env:MODAL_PROFILE = "kieuwangtruong"
cd backend
modal secret create weather-diffusion ALLOWED_ORIGINS=http://localhost:3000
modal run modal_app.py::prefetch           # models to the Volume, on a CPU container
modal deploy modal_app.py
```

`modal deploy` prints two URLs. Put the one ending in `-weatherapi-web.modal.run` in
`VITE_API_URL` and the `-cvat-web.modal.run` one in `VITE_CVAT_API_URL`.

To deploy from GitHub, add the secrets `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` of your own
workspace to the repository. Without them the deploy job skips itself.

## Models

`prefetch` downloads exactly what the app loads:

| Part | Model |
|---|---|
| Base | `SG161222/Realistic_Vision_V5.1_noVAE` (fallback `stable-diffusion-v1-5`) |
| VAE | `stabilityai/sd-vae-ft-mse` |
| ControlNet | `lllyasviel/control_v11p_sd15_canny`, `control_v11f1p_sd15_depth`, `control_v11f1e_sd15_tile` |
| Depth | `depth-anything/Depth-Anything-V2-Base-hf` (Small on CPU) |
| Scene | SegFormer B0 ADE20K (ONNX) |
| Label check | YOLO11s |
| Weather check | OpenCLIP ViT-B-32 |

## Which GPU

Choose it when deploying: `WEATHER_GPU=L40S modal deploy modal_app.py`
(PowerShell: `$env:WEATHER_GPU = "L40S"`). From GitHub Actions, set the repository variable
`WEATHER_GPU`.

GPU prices from [modal.com/pricing](https://modal.com/pricing), read on 2026-12-12; CPU and
memory are billed on top.

| GPU | Memory | $ per hour | Use it for |
|---|---|---|---|
| T4 | 16 GB | 0.54 | The build phase setup |
| L4 | 24 GB | 0.74 | Lowest cost with more memory |
| **A10** (default) | 24 GB | 0.99 | Everyday generation |
| L40S | 48 GB | 1.99 | Large batches, fine-tuning (LoRA, YOLO) |
| RTX PRO 6000 | 96 GB | 3.39 | Newest generation (Blackwell); larger models such as SDXL or FLUX |
| H100 | 80 GB | 4.29 | Heavy training |

The app generates one image at a time with SD 1.5 in half precision, which needs less than
16 GB, so more memory alone does not make it faster. No speed was measured for this table:
compare the seconds per image shown in the app before paying for a larger GPU.

There is no training code in this repository. All models are used as published.

## Faster starts

- `prefetch` removes the model download from the first start.
- `WEATHER_GPU_SNAPSHOT=1` starts containers from a snapshot of the loaded models, with Modal's
  experimental GPU memory snapshots. It has not been tried with this app yet: compare a cold
  start with and without it.
- `SCALEDOWN_S` in `backend/modal_app.py` keeps the container warm longer, and costs GPU time
  while it waits.
