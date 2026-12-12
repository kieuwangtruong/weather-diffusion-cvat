import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { verification } from '../api/fakeServer'
import {
  buildCvatBoxes,
  buildCvatItems,
  exportCvatCocoZip,
  mapCvatCategory,
  summarizeCvatFlags,
  type CvatSourceRecord,
} from './cvatExport'

const sampleRecord = (overrides: Partial<CvatSourceRecord> = {}): CvatSourceRecord => ({
  sourceName: 'b1c66a42-6f7d68ca.jpg',
  weatherId: 'snow',
  seed: 42,
  labels: [{ box: [10, 20, 60, 70], category: 'car' }],
  edited: null,
  decision: 'keep',
  result: {
    image: btoa('fake-jpeg'),
    meta: {},
    verification: verification({
      decision: 'review',
      kept: 1,
      baseline: 2,
      invented: 1,
      objects: [
        { index: 0, category: 'car', box: [10, 20, 60, 70], size: 'medium', kept: true, iou: 0.85 },
        { index: 1, category: 'car', box: [100, 30, 140, 70], size: 'small', kept: false, iou: 0.2 },
      ],
      invented_objects: [{ box: [200, 40, 230, 90], label: 'person', score: 0.78 }],
    }),
  },
  ...overrides,
})

describe('cvatExport Way 1 QC builder', () => {
  it('maps COCO detector labels to BDD categories', () => {
    expect(mapCvatCategory('person')).toBe('pedestrian')
    expect(mapCvatCategory('bicycle')).toBe('bike')
    expect(mapCvatCategory('motorcycle')).toBe('motor')
    expect(mapCvatCategory('car')).toBe('car')
    expect(mapCvatCategory('unknown-thing')).toBe('other')
  })

  it('annotates kept, yolo_lost, and yolo_invented boxes with notes', () => {
    const boxes = buildCvatBoxes(sampleRecord())
    expect(boxes).toHaveLength(3)
    expect(boxes[0]).toMatchObject({ category: 'car', qc_flag: 'ok' })
    expect(boxes[1]).toMatchObject({ category: 'car', qc_flag: 'yolo_lost', qc_note: 'YOLO lost (IoU=0.20)' })
    expect(boxes[2]).toMatchObject({
      category: 'pedestrian',
      qc_flag: 'yolo_invented',
      qc_note: 'YOLO new object (conf=0.78)',
    })
  })

  it('deduplicates filenames and builds valid COCO 1.0 backup zip', () => {
    const items = buildCvatItems([sampleRecord(), sampleRecord()])
    expect(items.map((i) => i.filename)).toEqual([
      'b1c66a42-6f7d68ca_snow_s42.jpg',
      'b1c66a42-6f7d68ca_snow_s42_2.jpg',
    ])
    expect(summarizeCvatFlags(items)).toEqual({ ok: 2, yolo_lost: 2, yolo_invented: 2 })

    const files = unzipSync(exportCvatCocoZip(items))
    expect(Object.keys(files).sort()).toEqual([
      'annotations/instances_default.json',
      'cvat_labels.json',
      'images/default/b1c66a42-6f7d68ca_snow_s42.jpg',
      'images/default/b1c66a42-6f7d68ca_snow_s42_2.jpg',
      'weather_manifest.json',
    ])
    const coco = JSON.parse(strFromU8(files['annotations/instances_default.json']))
    expect(coco.annotations[1].attributes).toEqual({ qc_flag: 'yolo_lost', qc_note: 'YOLO lost (IoU=0.20)' })
  })
})
