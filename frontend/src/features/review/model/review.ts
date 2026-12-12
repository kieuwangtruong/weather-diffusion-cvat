// Review queue: the human's last call on each generated image, kept in this browser
// (IndexedDB) and exported as a zip of kept images, their labels and decisions.csv.
import type { Box, GenerateResult, LabeledBox, Weather } from '../../../shared/api/client'
import type { CvatPushed } from '../../../shared/lib/cvatExport'
import type { FinishedRun } from '../../../shared/api/run'
import { CHECK_COLUMNS, checkCells, outputName as fileName, toCsv, zip, type ZipEntry } from '../../../shared/lib/export'
import { describeWeather } from '../../../shared/lib/presets'

// BDD100K detection categories (what the labels file and the export use).
export const BDD_CATEGORIES = [
  'car',
  'truck',
  'bus',
  'train',
  'pedestrian',
  'rider',
  'bike',
  'motor',
  'traffic light',
  'traffic sign',
] as const

// Detector (COCO) names to BDD, for "add this new object as a label".
const COCO_TO_BDD: Record<string, string> = { person: 'pedestrian', bicycle: 'bike', motorcycle: 'motor' }
export const toBdd = (label: string) => COCO_TO_BDD[label] ?? label

export type HumanDecision = 'keep' | 'fixed' | 'dump'

export type ReviewItem = {
  id: string
  sourceName: string // file name of the original photo
  source: Blob // the original photo, for before/after and regenerate
  weather: Weather // what was asked, for regenerate
  weatherId: string // preset id or "custom", used in file names
  weatherName: string // "Rainy", "Custom"
  useDiffusion: boolean
  labels: LabeledBox[] // the labels sent with the request (empty: checked against the detector)
  result: GenerateResult
  edited: LabeledBox[] | null // the reviewer's labels; null = unchanged
  decision: HumanDecision | null
  decidedAt: string | null
  addedAt: string
  pushed?: CvatPushed // the CVAT task it was sent to
  requested?: boolean // sent on purpose (single "Send to review", regenerated): queued even if it passed
}

export type NewReviewItem = Omit<ReviewItem, 'id' | 'edited' | 'decision' | 'decidedAt' | 'addedAt'>

const newId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

// A finished run as a review queue entry. requested: sent on purpose, so it is queued even
// when the check passed it.
export function toReviewItem(run: FinishedRun, requested = false): NewReviewItem {
  const name = describeWeather(run.weather)
  return {
    sourceName: run.file.name,
    source: run.file,
    weather: run.weather,
    weatherId: name.id,
    weatherName: name.label,
    useDiffusion: run.useDiffusion,
    labels: run.labels,
    result: run.result,
    ...(requested ? { requested: true } : {}),
  }
}

export function makeItem(fields: NewReviewItem): ReviewItem {
  return { ...fields, id: newId(), edited: null, decision: null, decidedAt: null, addedAt: new Date().toISOString() }
}

// The file name of a review image (export.outputName).
export const outputName = (i: ReviewItem) => fileName(i.sourceName, i.weatherId, i.weather.seed)
export const autoDecision = (i: ReviewItem) => i.result.verification?.decision ?? null

// The labels the reviewer starts from: the request's labels, or, when the check used the
// detector (no labels given), the objects it found on the original.
export function startLabels(i: ReviewItem): LabeledBox[] {
  if (i.labels.length > 0) return i.labels
  return (i.result.verification?.objects ?? []).map((o) => ({ box: o.box, category: o.category }))
}

export const currentLabels = (i: ReviewItem) => i.edited ?? startLabels(i)

// Rejects first, then reviews, then passes (if included), then unchecked; oldest first within each.
const RANK = { reject: 0, review: 1, pass: 2 } as const
export function queueOrder(items: ReviewItem[]): ReviewItem[] {
  const rank = (i: ReviewItem) => {
    const a = autoDecision(i)
    return a ? RANK[a] : 1.5
  }
  return [...items].sort((a, b) => rank(a) - rank(b) || a.addedAt.localeCompare(b.addedAt))
}

// In the queue unless the check passed it (passed images join when asked for, or when the
// reviewer sent or regenerated this one on purpose).
export const inQueue = (i: ReviewItem, includePassed: boolean) =>
  includePassed || i.requested === true || autoDecision(i) !== 'pass'

export type ReviewStats = { reviewed: number; total: number; keep: number; fixed: number; dump: number; agreed: number; clearCalls: number }

// "Agreed" counts only the check's clear calls: pass = keep as is, reject = not kept as is.
export function reviewStats(items: ReviewItem[]): ReviewStats {
  const s: ReviewStats = { reviewed: 0, total: items.length, keep: 0, fixed: 0, dump: 0, agreed: 0, clearCalls: 0 }
  for (const i of items) {
    if (!i.decision) continue
    s.reviewed++
    s[i.decision]++
    const a = autoDecision(i)
    if (a === 'pass' || a === 'reject') {
      s.clearCalls++
      if ((a === 'pass') === (i.decision === 'keep')) s.agreed++
    }
  }
  return s
}

export const sameBox = (a: Box, b: Box) => a.every((v, k) => Math.abs(v - b[k]) < 0.5)
export function labelsEqual(a: LabeledBox[], b: LabeledBox[]): boolean {
  return a.length === b.length && a.every((l, k) => l.category === b[k].category && sameBox(l.box, b[k].box))
}

// The review done in CVAT, as a change of the item: its labels there, or null when the image was
// deleted there. CVAT does not keep the order of the boxes.
export function cvatReview(i: ReviewItem, boxes: LabeledBox[] | null): Pick<ReviewItem, 'decision' | 'decidedAt'> & Partial<ReviewItem> {
  const decidedAt = new Date().toISOString()
  if (!boxes) return { decision: 'dump', decidedAt }
  const left = [...boxes]
  const same =
    startLabels(i).every((l) => {
      const k = left.findIndex((b) => b.category === toBdd(l.category ?? 'other') && sameBox(b.box, l.box))
      if (k >= 0) left.splice(k, 1)
      return k >= 0
    }) && left.length === 0
  return same ? { decision: 'keep', edited: null, decidedAt } : { decision: 'fixed', edited: boxes, decidedAt }
}

// ---- export ---------------------------------------------------------------------------

const CSV_COLUMNS = [
  'image',
  'source',
  'weather',
  'seed',
  'diffusion',
  'auto_decision',
  'human_decision',
  'labels_edited',
  'labels',
  ...CHECK_COLUMNS,
  'decided_at',
] as const

// One row per reviewed image: the human decision next to the check, for threshold tuning.
// human_decision "keep" = kept as is (counts for the labels-kept score), "fixed" = kept after
// a label fix, "dump" = thrown away.
export function decisionsCsv(items: ReviewItem[]): string {
  return toCsv(
    CSV_COLUMNS,
    items
      .filter((i) => i.decision)
      .map((i) => ({
        image: `${outputName(i)}.jpg`,
        source: i.sourceName,
        weather: i.weatherId,
        seed: i.weather.seed,
        diffusion: i.useDiffusion,
        auto_decision: i.result.verification?.decision ?? '',
        human_decision: i.decision,
        labels_edited: i.edited !== null,
        labels: currentLabels(i).length,
        ...checkCells(i.result),
        decided_at: i.decidedAt,
      })),
  )
}

const round = (n: number) => Math.round(n * 10) / 10

// Kept images in the BDD100K label format: [{"name", "attributes", "labels": [{"category", "box2d"}]}].
export function bddLabels(items: ReviewItem[]) {
  return items
    .filter((i) => i.decision === 'keep' || i.decision === 'fixed')
    .map((i) => ({
      name: `${outputName(i)}.jpg`,
      source: i.sourceName,
      attributes: { weather: i.weatherId, labels_fixed: i.decision === 'fixed' },
      labels: currentLabels(i).map((l) => ({
        category: l.category ?? 'unknown',
        box2d: { x1: round(l.box[0]), y1: round(l.box[1]), x2: round(l.box[2]), y2: round(l.box[3]) },
      })),
    }))
}

// images/{name}.jpg for every kept image, labels.json (BDD format) and decisions.csv.
export function exportReview(items: ReviewItem[]): Uint8Array {
  const files: Record<string, ZipEntry> = {
    'decisions.csv': decisionsCsv(items),
    'labels.json': JSON.stringify(bddLabels(items), null, 2),
  }
  for (const i of items) {
    if (i.decision === 'keep' || i.decision === 'fixed') files[`images/${outputName(i)}.jpg`] = { jpegBase64: i.result.image }
  }
  return zip(files)
}
