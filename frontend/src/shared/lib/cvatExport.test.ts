import { describe, expect, it } from 'vitest'
import { verification } from '../api/fakeServer'
import { DEFAULT_WEATHER } from './presets'
import { cvatBoxes, cvatCounts, cvatItem, type CvatRecord } from './cvatExport'

// four labels: YOLO kept the first car, lost the second, and cannot check the other two
const record = (fields: Partial<CvatRecord> = {}): CvatRecord => ({
  id: '1',
  sourceName: 'b1c66a42-6f7d68ca.jpg',
  weatherId: 'snow',
  weatherName: 'Snowy',
  source: new Blob(['photo']),
  weather: { ...DEFAULT_WEATHER, seed: 42 },
  useDiffusion: true,
  labels: [
    { box: [10, 20, 60, 70], category: 'car' },
    { box: [300, 5, 320, 25], category: 'traffic sign' },
    { box: [100, 30, 140, 70], category: 'car' },
    { box: [5, 5, 9, 9], category: 'pedestrian' },
  ],
  edited: null,
  decision: 'keep',
  result: {
    image: 'AAAA',
    meta: {},
    verification: verification({
      decision: 'review',
      objects: [
        { index: 0, category: 'car', box: [10, 20, 60, 70], size: 'medium', kept: true, iou: 0.85 },
        { index: 2, category: 'car', box: [100, 30, 140, 70], size: 'small', kept: false, iou: null },
      ],
      invented_objects: [{ box: [200, 40, 230, 90], label: 'person', score: 0.78 }],
    }),
  },
  ...fields,
})
const flags = (r: CvatRecord) => cvatBoxes(r).map((b) => b.qc_flag)

describe('what goes to CVAT', () => {
  it('sends every label, also the ones YOLO could not check', () => {
    expect(flags(record())).toEqual(['ok', 'unchecked', 'yolo_lost', 'unchecked', 'yolo_invented'])
    expect(cvatCounts([record(), record()])).toEqual({ ok: 2, yolo_lost: 2, yolo_invented: 2, unchecked: 4 })
  })

  it('uses the objects found on the original when no labels were given', () => {
    const r = record({ labels: [] })
    r.result.verification!.label_source = 'detector'
    expect(flags(r)).toEqual(['ok', 'yolo_lost', 'yolo_invented'])
  })

  it('sends the labels as unchecked when the check did not run', () => {
    const r = record({ result: { image: 'AAAA', meta: {}, verification: null } })
    expect(flags(r)).toEqual(Array(4).fill('unchecked'))
  })

  it('follows the reviewer: untouched labels keep their flag, drawn ones are ok, removed ones stay out', () => {
    const lost = record().labels[2]
    expect(flags(record({ edited: [lost, { box: [1, 2, 30, 40], category: 'bus' }] }))).toEqual(['yolo_lost', 'ok'])
    expect(cvatBoxes(record({ edited: [] }))).toEqual([])
  })

  it('names the image like every other export', () => {
    expect(cvatItem(record())).toMatchObject({
      filename: 'b1c66a42-6f7d68ca_snow_s42.jpg',
      human_decision: 'keep',
      auto_decision: 'review',
    })
  })
})
