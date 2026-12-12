// Client for the weather generation API (backend/app/main.py).

// Time of day of the uploaded photo; 'auto' lets the backend guess from brightness.
export type SourceTimeOfDay = 'daytime' | 'dawn/dusk' | 'night' | 'auto'

export type Weather = {
  cloudiness: number
  precipitation: number
  fog_density: number
  wetness: number
  snow: number
  sun_altitude_angle: number
  seed: number
  source_timeofday: SourceTimeOfDay
}

// One reference box of the label check (backend verify.check.ObjectResult)
export type CheckedObject = {
  index: number
  category: string
  box: Box
  size: 'small' | 'medium' | 'large'
  kept: boolean
  iou: number | null
}

// Label + weather check of the generated image (backend verify.service). The image is
// returned whatever the decision; the reviewer makes the final call.
export type Verification = {
  label_source: 'labels' | 'detector' // reference: the given labels, or detections on the original
  decision: 'pass' | 'review' | 'reject'
  reasons: string[] // why not pass (empty on pass)
  gt_boxes: number
  checkable: number
  baseline: number
  kept: number
  kept_rate: number | null
  large_lost: number
  invented: number
  layout_ssim: number
  weather_agreement: number | null
  weather_ok: boolean | null
  target_text: string | null
  objects: CheckedObject[]
  invented_objects: { box: Box; label: string; score: number }[]
}

// What the uploaded photo looks like (CLIP zero-shot on the server; brightness without CLIP).
export type SourceLook = {
  timeofday: 'daytime' | 'dawn/dusk' | 'night'
  weather: 'clear' | 'overcast' | 'rainy' | 'foggy' | 'snowy' | null
  method: 'clip' | 'brightness'
  timeofday_scores: Record<string, number>
  weather_scores: Record<string, number>
  error: string | null
  not_clear: boolean // rainy, foggy or snowy: the generator expects a clear photo
  used_timeofday: string // what the generation assumed
}

export type GenerateResult = {
  image: string // base64 JPEG
  meta: Record<string, unknown>
  verification?: Verification | null
  verification_error?: string | null // why there is no verification
  source?: SourceLook | null // older servers leave it out
}

export const API_URL: string = import.meta.env.VITE_API_URL ?? 'http://localhost:8000'

// Ground-truth box in source pixels: [x1, y1, x2, y2]. Boxes are pinned during diffusion.
export type Box = [number, number, number, number]
// A box with its BDD category ("car", "pedestrian", ...): the label check uses it.
export type LabeledBox = { box: Box; category?: string }

export type GenerateOptions = {
  useDiffusion?: boolean // false: CPU physics-only preview
  boxes?: (Box | LabeledBox)[] // label boxes to pin during diffusion (and check, with a category)
  baseUrl?: string // defaults to VITE_API_URL
}

// An HTTP error with the API's own message ("503: diffusion needs a GPU ...").
export class ApiError extends Error {
  readonly status: number
  constructor(status: number, detail: string) {
    super(`${status}: ${detail}`)
    this.status = status
  }
}

async function send(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, init)
  if (!res.ok) {
    let detail = res.statusText
    try {
      const body = await res.json()
      detail = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail)
    } catch {
      /* keep statusText */
    }
    throw new ApiError(res.status, detail)
  }
  return res
}

const request = async <T>(url: string, init?: RequestInit): Promise<T> => (await send(url, init)).json()

function generateForm(image: File, weather: Weather, { useDiffusion = false, boxes = [] }: GenerateOptions) {
  const form = new FormData()
  form.append('image', image)
  for (const [k, v] of Object.entries(weather)) form.append(k, String(v))
  form.append('use_diffusion', String(useDiffusion))
  if (boxes.length > 0) form.append('boxes', JSON.stringify(boxes))
  return form
}

// One request that waits for the whole generation (POST /api/generate).
export function generate(image: File, weather: Weather, options: GenerateOptions = {}): Promise<GenerateResult> {
  const { baseUrl = API_URL } = options
  return request(`${baseUrl}/api/generate`, { method: 'POST', body: generateForm(image, weather, options) })
}

// A generation job (backend app/jobs.py): steps done so far, pictures of the work, estimate.
export type JobStepId = 'source' | 'depth' | 'scene' | 'controls' | 'prompt' | 'diffusion' | 'physics' | 'details' | 'check'
export type JobStep = {
  id: JobStepId
  label: string
  state: 'waiting' | 'running' | 'done' | 'skipped'
  seconds: number | null
}
export type Job = {
  id: string
  status: 'queued' | 'running' | 'done' | 'failed'
  mode: 'diffusion' | 'preview'
  queue_position: number | null // 1 = next to run
  elapsed_s: number
  eta_s: number | null // seconds left (rough); null once finished
  steps: JobStep[]
  diffusion: { step: number; steps: number } | null
  artifacts: {
    source?: { timeofday: string; weather: string | null; method: string } // the photo's look
    depth?: string // base64 JPEG thumbnails
    canny?: string
    preview?: string // rough decode of the latents while diffusion runs
    scene?: string | null
    segmentation?: string // the photo with sky, road, cars and lights painted on
    segmentation_error?: string // why there is no segmentation picture
    physics?: string // the result with rain, snow and fog on
    details?: string // the final result, with the photo's edges and signs brought back
    // the spot that step changed most, up close; at = its left, top and width in the picture (0..1)
    details_zoom?: { before: string; after: string; at: [number, number, number] }
    prompt?: {
      text: string
      negative: string
      dropped: string[]
      strength: number | null // null in the preview
      scales: number[] | null
      work_size?: [number, number] | null // [w, h] diffusion runs at
    }
  }
  result: GenerateResult | null
  error: string | null
}

// What the app shows from the click until the server answers: a job with no steps yet. The
// server owns the step list (backend app/jobs.py STEPS): ids, labels, order and which ones a
// mode skips come with every job.
export function pendingJob(mode: Job['mode']): Job {
  return {
    id: '',
    status: 'queued',
    mode,
    queue_position: null,
    elapsed_s: 0,
    eta_s: null,
    steps: [],
    diffusion: null,
    artifacts: {},
    result: null,
    error: null,
  }
}

// Start a generation job (POST /api/jobs). A server without the job API answers 404.
export function startJob(image: File, weather: Weather, options: GenerateOptions = {}): Promise<Job> {
  const { baseUrl = API_URL } = options
  return request(`${baseUrl}/api/jobs`, { method: 'POST', body: generateForm(image, weather, options) })
}

// The job as it is now (GET /api/jobs/{id}).
export function getJob(id: string, baseUrl: string = API_URL): Promise<Job> {
  return request(`${baseUrl}/api/jobs/${id}`)
}

// ---- CVAT (backend app/cvat_api.py) ----------------------------------------------------

// The CVAT routes need no GPU: they can run on their own (app/cvat_bridge.py), on this computer
// to reach a local CVAT, or as a small Modal function. Without VITE_CVAT_API_URL: the same API.
export const CVAT_API_URL: string = import.meta.env.VITE_CVAT_API_URL || API_URL

export type CvatQcFlag = 'ok' | 'yolo_lost' | 'yolo_invented' | 'unchecked'
export type CvatLogin = { cvat_url?: string; token?: string; username?: string; password?: string }
export type CvatConfig = { default_url: string; allowed_urls: string[] }
export type CvatProject = { id: number; name: string; url: string }
export type CvatLoginResult = {
  cvat_url: string
  token: string // for every later request, also after a password login
  user: { id?: number; username?: string }
  projects: CvatProject[]
}
export type CvatBoxInput = { box: Box; category?: string; qc_flag: CvatQcFlag; qc_note?: string }
export type CvatItemInput = {
  filename: string
  image: string // base64 JPEG
  source?: string
  weather?: string
  human_decision?: string
  auto_decision?: string
  boxes: CvatBoxInput[]
}
export type CvatPush = CvatLogin & { project_id: number; task_name: string; items: CvatItemInput[] }
export type CvatPushResult = {
  project_id: number
  project_url: string
  task_id: number
  task_url: string
  uploaded_images: number
  filenames: string[] // in the order of the items
  shapes_total: number
  tags_total: number
  qc_counts: Record<CvatQcFlag, number>
}

// A task as the reviewers left it in CVAT.
export type CvatTaskLabels = {
  task_id: number
  name: string
  frames: {
    filename: string
    reviewed: boolean // its job is marked Completed
    deleted: boolean // the frame was deleted in CVAT
    boxes: { box: Box; category: string }[]
  }[]
}

const asJson = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

export const getCvatConfig = () => request<CvatConfig>(`${CVAT_API_URL}/api/cvat/config`)
export const cvatLogin = (login: CvatLogin) => request<CvatLoginResult>(`${CVAT_API_URL}/api/cvat/auth-check`, asJson(login))
export const createCvatProject = (project: CvatLogin & { name: string }) =>
  request<CvatProject>(`${CVAT_API_URL}/api/cvat/projects`, asJson(project))
export const pushToCvat = (push: CvatPush) => request<CvatPushResult>(`${CVAT_API_URL}/api/cvat/export-task`, asJson(push))

// The same images, boxes and flags as a COCO 1.0 zip, to import by hand.
export const cvatCocoZip = (items: CvatItemInput[]): Promise<Blob> =>
  send(`${CVAT_API_URL}/api/cvat/coco-zip`, asJson({ items })).then((res) => res.blob())

export const pullFromCvat = (login: CvatLogin, taskId: number) =>
  request<{ tasks: CvatTaskLabels[] }>(`${CVAT_API_URL}/api/cvat/pull`, asJson({ ...login, task_ids: [taskId] })).then(
    (res) => res.tasks[0],
  )

// ---- training set (backend app/trainset.py) --------------------------------------------

export type TrainsetItem = {
  name: string // unique in the request
  photo: string // the original photo: all its versions go to the same split
  source: string // base64
  image: string // base64
  weather: Weather
  original: LabeledBox[]
  reviewed: LabeledBox[] | null
  rejected: boolean
  weather_ok: boolean | null
  diffusion: boolean
}
export const buildTrainset = (items: TrainsetItem[]): Promise<Blob> =>
  send(`${CVAT_API_URL}/api/trainset`, asJson({ items })).then((res) => res.blob())
