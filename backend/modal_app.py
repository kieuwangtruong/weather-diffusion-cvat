"""Serve the FastAPI app (app/main.py) on a Modal GPU container.

One container serves every request: generations run one at a time inside it (app.main's
lock and job queue; all of them share one weather_gen Models bundle), while other requests
(job polls, health) are answered at the same time (MAX_INPUTS). Jobs live in the container's
memory, so a poll must reach the container that runs the job: hence one container. Modal
stops it after SCALEDOWN_S idle seconds.

Model weights (Hugging Face cache, the SegFormer ONNX file and the YOLO weights of the
verification) live on a Modal Volume, so only the first container ever downloads them (~6 GB).

Setup and deploy (from the backend/ folder), see docs/DEVELOPMENT.md:
    pip install modal && modal setup
    modal secret create weather-diffusion ALLOWED_ORIGINS=https://<frontend>.vercel.app
    modal run modal_app.py::prefetch   # once: download the models on a CPU container
    modal serve modal_app.py      # temporary URL, reloads on file changes
    modal deploy modal_app.py     # permanent URL

Read when deploying (environment variables):
    WEATHER_GPU            the GPU type, default A10 (T4, L4, A10, L40S, A100, RTX-PRO-6000, H100)
    WEATHER_GPU_SNAPSHOT   "1": start containers from a snapshot of the loaded models (Modal's
                           experimental GPU memory snapshots), for shorter cold starts

The CVAT routes are also served by a small CPU function (cvat_web), so pushing images to CVAT
does not start the GPU container: set VITE_CVAT_API_URL to its URL.
"""

import os
from pathlib import Path

import modal

GPU = os.environ.get("WEATHER_GPU", "A10")  # 24 GB; the models need less than 16 (T4 works too)
GPU_SNAPSHOT = os.environ.get("WEATHER_GPU_SNAPSHOT") == "1"
MAX_CONTAINERS = 1  # jobs are kept in memory: polls must reach the container running them
MAX_INPUTS = 16  # requests one container takes at once (polls); generations still queue
SCALEDOWN_S = 300  # idle seconds before a container stops (the next request cold-starts)
CACHE = "/cache"

HERE = Path(__file__).parent


def _requirements(name: str) -> list[str]:
    """Package lines of a requirements file, following -r includes.

    Only read on the machine that runs `modal serve/deploy`: the container imports this file
    again, but its image is already built and the requirements files are not copied into it."""
    if not modal.is_local():
        return []
    packages = []
    for line in (HERE / name).read_text().splitlines():
        line = line.split("#", 1)[0].strip()
        if line.startswith("-r "):
            packages += _requirements(line[3:].strip())
        elif line:
            packages.append(line)
    return packages


image = (
    modal.Image.debian_slim(python_version="3.11")
    # ultralytics pulls opencv-python (not headless), which needs these libraries
    .apt_install("libgl1", "libglib2.0-0")
    # generator + verification (YOLO, OpenCLIP); Linux torch wheels include CUDA
    .pip_install(*_requirements("requirements-verify.txt"))
    .env(
        {
            "HF_HOME": f"{CACHE}/huggingface",  # also holds the OpenCLIP weights
            "WEATHER_DIFFUSION_CACHE": f"{CACHE}/weather_diffusion",
            "VERIFY_DETECTOR": f"{CACHE}/yolo/yolo11s.pt",  # downloaded there on first use
            "YOLO_CONFIG_DIR": "/tmp/ultralytics",
            # the container imports this file too and must read the same settings
            "WEATHER_GPU": GPU,
            "WEATHER_GPU_SNAPSHOT": "1" if GPU_SNAPSHOT else "0",
        }
    )
    .add_local_python_source("weather_gen", "verify", "app")
)

cvat_image = (
    modal.Image.debian_slim(python_version="3.11")
    .pip_install("fastapi>=0.115", "pydantic>=2.7", "pillow>=10.0")
    .add_local_python_source("app")
)

cache = modal.Volume.from_name("weather-diffusion-cache", create_if_missing=True)
app = modal.App("weather-diffusion")


@app.function(image=image, volumes={CACHE: cache}, cpu=4, memory=24576, timeout=3600)
def prefetch():
    """Download every model the app uses to the Volume, without paying for a GPU."""
    from huggingface_hub import snapshot_download

    import weather_gen as wg
    from verify import shared_verifier
    from weather_gen.depth import DEPTH_MODEL_GPU

    # loading on the CPU fetches exactly the files the GPU container will read
    wg.shared_models().preload(device="cpu")
    snapshot_download(DEPTH_MODEL_GPU)  # the CPU run uses the smaller depth model
    shared_verifier().preload()
    cache.commit()
    print("[modal_app] models are on the Volume")


@app.function(
    image=cvat_image,
    secrets=[modal.Secret.from_name("weather-diffusion")],  # ALLOWED_ORIGINS, CVAT_URL
    memory=4096,  # a training set request holds every photo twice
    max_containers=2,
    timeout=600,
)
@modal.concurrent(max_inputs=4)
@modal.asgi_app()
def cvat_web():
    """The CVAT routes alone (app.cvat_bridge), on a CPU container."""
    from app.cvat_bridge import app as bridge

    return bridge


@app.cls(
    image=image,
    gpu=GPU,
    volumes={CACHE: cache},
    secrets=[modal.Secret.from_name("weather-diffusion")],  # ALLOWED_ORIGINS
    max_containers=MAX_CONTAINERS,
    scaledown_window=SCALEDOWN_S,
    timeout=600,
    enable_memory_snapshot=GPU_SNAPSHOT,
    experimental_options={"enable_gpu_snapshot": True} if GPU_SNAPSHOT else {},
)
@modal.concurrent(max_inputs=MAX_INPUTS)
class WeatherAPI:
    @modal.enter(snap=GPU_SNAPSHOT)
    def load_models(self):
        """Load every model once per container, before the first request."""
        # yes/no only, never the value: without a token Hugging Face downloads are rate-limited
        print(f"[modal_app] HF_TOKEN set: {bool(os.environ.get('HF_TOKEN', '').strip())}")
        # not secret: the browser origins CORS accepts (must match the site exactly, no "/")
        print(f"[modal_app] ALLOWED_ORIGINS: {os.environ.get('ALLOWED_ORIGINS')!r}")

        import weather_gen as wg

        # the bundle app.main uses; a missing SegFormer is printed, not raised (meta reports it)
        wg.shared_models().preload(device="cuda")

        from verify import VerifierUnavailable, shared_verifier

        try:  # the label and weather check; without it responses say why (verification_error)
            shared_verifier().preload()
        except VerifierUnavailable as e:
            print(f"[modal_app] verification unavailable: {e}")
        cache.commit()  # keep downloaded weights for the next container

    @modal.asgi_app()
    def web(self):
        from app.main import app as fastapi_app

        return fastapi_app
