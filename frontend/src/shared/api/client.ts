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

async function request<T>(url: string, init?: RequestInit): Promise<T> {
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
  return res.json()
}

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

// ---- CVAT Online integration (backend/app/cvat.py) ------------------------------------

export type CvatQcFlag = 'ok' | 'yolo_lost' | 'yolo_invented'

export type CvatAuthPayload = {
  cvat_url?: string
  token?: string
  username?: string
  password?: string
  use_server_auth?: boolean
}

export type CvatConfig = {
  default_url: string
  server_auth_configured: boolean
}

export type CvatProject = {
  id: number
  name: string
  url: string
}

export type CvatAuthCheckResponse = {
  authenticated: boolean
  cvat_url: string
  user: { id?: number; username?: string; email?: string }
  projects: CvatProject[]
}

export type CvatBoxInput = {
  box: Box
  category?: string
  qc_flag?: CvatQcFlag
  qc_note?: string
}

export type CvatItemInput = {
  filename: string
  image: string
  source?: string
  weather?: string
  human_decision?: string
  auto_decision?: string
  boxes: CvatBoxInput[]
}

export type CvatExportTaskRequest = CvatAuthPayload & {
  project_id?: number
  project_name: string
  task_name: string
  image_quality?: number
  items: CvatItemInput[]
}

export type CvatExportTaskResponse = {
  project_id: number
  project_name: string
  created_project: boolean
  project_url: string
  task_id: number
  task_name: string
  task_url: string
  uploaded_images: number
  shapes_total: number
  tags_total: number
  qc_counts: Record<CvatQcFlag, number>
  username?: string
}

export function getCvatConfig(baseUrl: string = API_URL): Promise<CvatConfig> {
  return request(`${baseUrl}/api/cvat/config`)
}

export function checkCvatAuth(payload: CvatAuthPayload, baseUrl: string = API_URL): Promise<CvatAuthCheckResponse> {
  return request(`${baseUrl}/api/cvat/auth-check`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

export function pushToCvat(payload: CvatExportTaskRequest, baseUrl: string = API_URL): Promise<CvatExportTaskResponse> {
  return request(`${baseUrl}/api/cvat/export-task`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
}
