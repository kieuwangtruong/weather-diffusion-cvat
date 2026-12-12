// Way 1 CVAT QC payload builder & offline COCO 1.0 ZIP backup (zero React dependencies).
import type { CvatBoxInput, CvatItemInput, CvatQcFlag, GenerateResult, LabeledBox } from '../api/client'
import { outputName, zip, type ZipEntry } from './export'

export const CVAT_BDD_CATEGORIES = [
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
  'other',
] as const

const COCO_TO_BDD: Record<string, string> = {
  person: 'pedestrian',
  bicycle: 'bike',
  motorcycle: 'motor',
  'stop sign': 'traffic sign',
}

export function mapCvatCategory(raw?: string | null): (typeof CVAT_BDD_CATEGORIES)[number] {
  if (!raw) return 'other'
  const norm = raw.trim().toLowerCase()
  const mapped = COCO_TO_BDD[norm] ?? norm
  return (CVAT_BDD_CATEGORIES as readonly string[]).includes(mapped)
    ? (mapped as (typeof CVAT_BDD_CATEGORIES)[number])
    : 'other'
}

export type CvatSourceRecord = {
  sourceName: string
  weatherId: string
  seed: number
  labels: LabeledBox[]
  edited?: LabeledBox[] | null
  decision?: string | null
  result: GenerateResult
}

export function buildCvatBoxes(record: CvatSourceRecord): CvatBoxInput[] {
  // If a human already edited boxes in WeatherGen Review, preserve their edits and note it.
  if (record.edited && record.edited.length > 0) {
    return record.edited.map((l) => ({
      box: l.box,
      category: mapCvatCategory(l.category),
      qc_flag: 'ok',
      qc_note: 'reviewed in app',
    }))
  }

  const v = record.result.verification
  if (v && (v.objects.length > 0 || v.invented_objects.length > 0)) {
    const boxes: CvatBoxInput[] = v.objects.map((o) => {
      const flag: CvatQcFlag = o.kept ? 'ok' : 'yolo_lost'
      const iouText = o.iou !== null && o.iou !== undefined ? `IoU=${o.iou.toFixed(2)}` : 'not detected'
      return {
        box: o.box,
        category: mapCvatCategory(o.category),
        qc_flag: flag,
        qc_note: o.kept ? `YOLO kept (${iouText})` : `YOLO lost (${iouText})`,
      }
    })
    for (const inv of v.invented_objects) {
      boxes.push({
        box: inv.box,
        category: mapCvatCategory(inv.label),
        qc_flag: 'yolo_invented',
        qc_note: `YOLO new object (conf=${inv.score.toFixed(2)})`,
      })
    }
    return boxes
  }

  return record.labels.map((l) => ({
    box: l.box,
    category: mapCvatCategory(l.category),
    qc_flag: 'ok',
    qc_note: 'unverified',
  }))
}

export function buildCvatItems(records: CvatSourceRecord[]): CvatItemInput[] {
  const used = new Set<string>()
  return records.map((r) => {
    const base = outputName(r.sourceName, r.weatherId, r.seed).replace(/[^A-Za-z0-9_.-]+/g, '_')
    let filename = `${base}.jpg`
    let n = 2
    while (used.has(filename)) {
      filename = `${base}_${n++}.jpg`
    }
    used.add(filename)
    return {
      filename,
      image: r.result.image,
      source: r.sourceName,
      weather: r.weatherId,
      human_decision: r.decision ?? undefined,
      auto_decision: r.result.verification?.decision ?? undefined,
      boxes: buildCvatBoxes(r),
    }
  })
}

export function summarizeCvatFlags(items: CvatItemInput[]): Record<CvatQcFlag, number> {
  const counts: Record<CvatQcFlag, number> = { ok: 0, yolo_lost: 0, yolo_invented: 0 }
  for (const item of items) {
    for (const b of item.boxes) {
      const f = b.qc_flag ?? 'ok'
      counts[f] = (counts[f] ?? 0) + 1
    }
  }
  return counts
}

const round2 = (n: number) => Math.round(n * 100) / 100

// Offline COCO 1.0 ZIP backup with Way 1 qc_flag / qc_note attributes matching backend/app/cvat.py.
export function exportCvatCocoZip(items: CvatItemInput[], dimensions?: Map<string, [number, number]>): Uint8Array {
  const categories = CVAT_BDD_CATEGORIES.map((name, i) => ({ id: i + 1, name, supercategory: 'object' }))
  const catIds = Object.fromEntries(categories.map((c) => [c.name, c.id]))
  const images: { id: number; file_name: string; width: number; height: number }[] = []
  const annotations: Record<string, unknown>[] = []
  const manifest: Record<string, unknown>[] = []
  const files: Record<string, ZipEntry> = {}

  items.forEach((item, idx) => {
    const imageId = idx + 1
    const [w, h] = dimensions?.get(item.filename) ?? [0, 0]
    files[`images/default/${item.filename}`] = { jpegBase64: item.image }
    images.push({ id: imageId, file_name: item.filename, width: w, height: h })
    const counts: Record<CvatQcFlag, number> = { ok: 0, yolo_lost: 0, yolo_invented: 0 }

    for (const b of item.boxes) {
      const flag = b.qc_flag ?? 'ok'
      counts[flag]++
      const [x1, y1, x2, y2] = b.box
      const bw = round2(Math.max(0, x2 - x1))
      const bh = round2(Math.max(0, y2 - y1))
      if (bw <= 0 || bh <= 0) continue
      const cat = mapCvatCategory(b.category)
      annotations.push({
        id: annotations.length + 1,
        image_id: imageId,
        category_id: catIds[cat],
        bbox: [round2(x1), round2(y1), bw, bh],
        area: round2(bw * bh),
        iscrowd: 0,
        segmentation: [],
        attributes: { qc_flag: flag, qc_note: b.qc_note ?? '' },
      })
    }

    manifest.push({
      file_name: item.filename,
      source: item.source ?? null,
      weather: item.weather ?? null,
      human_decision: item.human_decision ?? null,
      auto_decision: item.auto_decision ?? null,
      qc_counts: counts,
    })
  })

  const coco = {
    info: { description: 'WeatherGen QC Export (COCO 1.0 + YOLO lost/invented flags)' },
    images,
    annotations,
    categories,
  }
  const cvatLabels = [
    ...CVAT_BDD_CATEGORIES.map((name) => ({
      name,
      type: 'rectangle',
      attributes: [
        { name: 'qc_flag', mutable: true, input_type: 'select', default_value: 'ok', values: ['ok', 'yolo_lost', 'yolo_invented'] },
        { name: 'qc_note', mutable: true, input_type: 'text', default_value: '', values: [''] },
      ],
    })),
    { name: 'yolo_lost_warning', type: 'tag', attributes: [] },
    { name: 'yolo_invented_warning', type: 'tag', attributes: [] },
  ]

  files['annotations/instances_default.json'] = JSON.stringify(coco, null, 2)
  files['weather_manifest.json'] = JSON.stringify(manifest, null, 2)
  files['cvat_labels.json'] = JSON.stringify(cvatLabels, null, 2)
  return zip(files)
}
