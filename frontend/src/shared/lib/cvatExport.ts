// What goes to CVAT for one generated image: its labels as boxes, each with a qc_flag, plus the
// new objects YOLO found. The backend (app/cvat.py) turns the flags into tags on the frame.
import type { CvatBoxInput, CvatItemInput, CvatQcFlag, GenerateResult, LabeledBox, Weather } from '../api/client'
import { outputName } from './export'

// One saved image of the review queue, as far as CVAT needs it.
export type CvatRecord = {
  id: string
  sourceName: string
  source: Blob // the original photo
  weather: Weather
  useDiffusion: boolean
  weatherId: string
  weatherName: string
  labels: LabeledBox[] // sent with the request (empty: the check used the detector's own finds)
  edited: LabeledBox[] | null // the reviewer's labels; null = unchanged, [] = all removed
  decision: 'keep' | 'fixed' | 'dump' | null
  result: GenerateResult
  pushed?: CvatPushed
}

// The CVAT task an image went to, and its file name there (to find its labels again).
export type CvatPushed = { url: string; at: string; taskId?: number; file?: string }

export const CVAT_MAX_IMAGES = 200 // per push (backend CvatExportRequest)

const near = (a: number[], b: number[]) => a.every((v, k) => Math.abs(v - b[k]) < 0.5)

// The labels the check worked with. It reports only the objects YOLO found on the original
// photo; every other given label (traffic signs, small ones YOLO missed) is "unchecked", so no
// label is left out of CVAT.
function checkedBoxes({ labels, result }: CvatRecord): CvatBoxInput[] {
  const v = result.verification
  const flagged = (o: { kept: boolean; iou: number | null }): Pick<CvatBoxInput, 'qc_flag' | 'qc_note'> => ({
    qc_flag: o.kept ? 'ok' : 'yolo_lost',
    qc_note: o.kept ? `YOLO kept: IoU ${(o.iou ?? 0).toFixed(2)}` : 'YOLO lost: not found on the new image',
  })
  if (v && (v.label_source === 'detector' || labels.length === 0))
    return v.objects.map((o) => ({ box: o.box, category: o.category, ...flagged(o) }))
  const byIndex = new Map((v?.objects ?? []).map((o) => [o.index, o]))
  return labels.map((l, i) => {
    const o = byIndex.get(i)
    return {
      box: l.box,
      category: l.category,
      ...(o ? flagged(o) : { qc_flag: 'unchecked', qc_note: v ? 'YOLO could not check this label' : 'no label check' }),
    }
  })
}

export function cvatBoxes(record: CvatRecord): CvatBoxInput[] {
  const checked = checkedBoxes(record)
  // the reviewer's labels are the truth: what they left alone keeps its flag, what they drew or
  // moved is ok, and a new object they did not add stays out
  if (record.edited)
    return record.edited.map((l) => {
      const same = checked.find((c) => c.category === l.category && near(c.box, l.box))
      return same ?? { box: l.box, category: l.category, qc_flag: 'ok', qc_note: 'set by the reviewer' }
    })
  const found = record.result.verification?.invented_objects ?? []
  return [
    ...checked,
    ...found.map((n): CvatBoxInput => ({
      box: n.box,
      category: n.label,
      qc_flag: 'yolo_invented',
      qc_note: `YOLO new object: score ${n.score.toFixed(2)}`,
    })),
  ]
}

export function cvatCounts(records: CvatRecord[]): Record<CvatQcFlag, number> {
  const counts = { ok: 0, yolo_lost: 0, yolo_invented: 0, unchecked: 0 }
  for (const r of records) for (const b of cvatBoxes(r)) counts[b.qc_flag]++
  return counts
}

// The backend makes file names safe and unique, and maps the detector's class names to BDD.
export const cvatItem = (r: CvatRecord): CvatItemInput => ({
  filename: `${outputName(r.sourceName, r.weatherId, r.weather.seed)}.jpg`,
  image: r.result.image,
  source: r.sourceName,
  weather: r.weatherId,
  human_decision: r.decision ?? undefined,
  auto_decision: r.result.verification?.decision,
  boxes: cvatBoxes(r),
})
