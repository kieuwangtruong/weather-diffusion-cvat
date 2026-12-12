# Send images to CVAT

The **CVAT** page (`#/cvat`) sends the images saved in the review queue to a CVAT project, with
their labels and with tags that show the reviewer what YOLO lost or newly found. Checked against
CVAT 2.82.

## Use it

1. **Log in to CVAT.** Choose the server, then log in with a personal access token (needed for
   accounts made with Google or GitHub; create it on your CVAT profile page, not read-only) or
   with username and password. The login is kept in the page only: a reload forgets it, and a
   password is swapped for a token at once.
2. **Project.** Pick one of your projects or create a new one from the page. A new project gets
   the BDD100K labels and the two QC tags. An existing project gets only the labels and
   attributes it lacks; nothing in it is removed. A project whose `car`, `truck`, ... labels are
   polygons is refused, because the labels here are boxes.
3. **Send.** The kept images that are not in CVAT yet are chosen for you; tick others if you
   want. Each push makes one task (at most 200 images). Sent images show an "In CVAT" link.

Without a CVAT account, "Download as COCO (.zip)" gives the same images and boxes for a manual
import. COCO has no frame tags, so the zip carries only the `qc_flag` of each box.

4. **Get the fixed labels.** After the review in CVAT, this reads the labels back into the review
   queue. Only images whose CVAT job has the state **Completed** are read, so ask reviewers to
   set it (Menu > Finish the job); pressing Save is not enough. The CVAT labels replace the ones
   here. An image deleted in CVAT becomes "dumped".
5. **Training set.** Downloads the reviewed images as training data: see
   [TRAINSET.md](TRAINSET.md). This step needs no CVAT login.

Images sent before steps 4 and 5 existed do not know their CVAT task: use the command line in
[TRAINSET.md](TRAINSET.md) for them.

## What the reviewer sees in CVAT

| In CVAT | Meaning |
|---|---|
| Frame tag `yolo_lost_warning` | YOLO found labeled objects on the original photo but not on the new image. Attributes: `count`, `objects` (for example `car x2, pedestrian x1`) |
| Frame tag `yolo_invented_warning` | YOLO found objects that no label covers. Same attributes |
| Box attribute `qc_flag` | `ok`, `yolo_lost`, `yolo_invented` (new object) or `unchecked` (YOLO could not check this label: a traffic sign, or not found on the original either) |
| Box attribute `qc_note` | The reason, with the IoU or the score |

Filter by the tags or by `qc_flag` in CVAT to go straight to the frames that need a look. A new
object is sent as a real box: delete it when it is wrong, before exporting the dataset.

Labels changed in the WeatherGen review are sent as the reviewer left them.

## Which backend serves it

The CVAT routes (`backend/app/cvat_api.py`) need no GPU. They are part of the main API, and also
run on their own (`backend/app/cvat_bridge.py`). Set `VITE_CVAT_API_URL` in the frontend to use
the separate one:

| CVAT | Backend on Modal | Set `VITE_CVAT_API_URL` to |
|---|---|---|
| app.cvat.ai | yes | the URL of `cvat_web` that `modal deploy` prints (no GPU start per push) |
| on your computer (`http://localhost:8080`) | yes | `http://localhost:8001`, with the bridge running there: Modal cannot see your computer |
| any | no, all local | leave it empty |

Run the bridge on your computer:

```bash
cd backend
pip install -r requirements.txt
uvicorn app.cvat_bridge:app --port 8001
```

## Settings of the backend

| Variable | Default | What |
|---|---|---|
| `CVAT_URL` | `https://app.cvat.ai` | The server chosen first on the page |
| `CVAT_ALLOWED_URLS` | `https://app.cvat.ai,http://localhost:8080` | The only servers the backend may call. The API has no login of its own, so it must not call any address it is sent |
| `ALLOWED_ORIGINS` | `http://localhost:3000` | The web pages that may call the API |

No CVAT token or password is stored on the backend: every request carries the user's own.
