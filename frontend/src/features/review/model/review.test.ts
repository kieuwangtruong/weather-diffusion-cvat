import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import type { LabeledBox, Verification } from '../../../shared/api/client'
import { DEFAULT_WEATHER } from '../../../shared/lib/presets'
import { verification } from '../../../shared/api/fakeServer'
import {
  bddLabels,
  cvatReview,
  decisionsCsv,
  exportReview,
  inQueue,
  makeItem,
  queueOrder,
  toReviewItem,
  reviewStats,
  startLabels,
  toBdd,
  type ReviewItem,
} from './review'

const check = (fields: Partial<Verification> = {}): Verification =>
  verification({ decision: 'review', reasons: ['6 of 7 labeled objects kept'], gt_boxes: 1, checkable: 1, baseline: 1, kept: 1, ...fields })

const car: LabeledBox = { box: [10, 20, 110, 90], category: 'car' }

function item(fields: Partial<ReviewItem> = {}, v: Partial<Verification> | null = {}): ReviewItem {
  return {
    ...makeItem({
      sourceName: 'b1c66a42-6f7d68ca.jpg',
      source: new Blob(['x'], { type: 'image/jpeg' }),
      weather: { ...DEFAULT_WEATHER, precipitation: 85 },
      weatherId: 'rain',
      weatherName: 'Rainy',
      useDiffusion: false,
      labels: [car],
      result: { image: btoa('jpeg'), meta: {}, verification: v ? check(v) : null, verification_error: v ? null : 'no GPU' },
    }),
    ...fields,
  }
}

describe('queue', () => {
  it('puts rejects first and leaves passed images out unless asked', () => {
    const pass = item({ addedAt: '1' }, { decision: 'pass' })
    const review = item({ addedAt: '2' }, { decision: 'review' })
    const reject = item({ addedAt: '3' }, { decision: 'reject' })
    expect(queueOrder([pass, review, reject]).map((i) => i.result.verification?.decision)).toEqual(['reject', 'review', 'pass'])
    expect([pass, review, reject].filter((i) => inQueue(i, false))).toHaveLength(2)
    expect([pass, review, reject].filter((i) => inQueue(i, true))).toHaveLength(3)
  })

  it('counts decisions and how often the check agreed on its clear calls', () => {
    const s = reviewStats([
      item({ decision: 'keep' }, { decision: 'pass' }), // agreed
      item({ decision: 'dump' }, { decision: 'reject' }), // agreed
      item({ decision: 'keep' }, { decision: 'reject' }), // disagreed
      item({ decision: 'fixed' }, { decision: 'review' }), // not a clear call
      item({}, { decision: 'review' }),
    ])
    expect(s).toMatchObject({ reviewed: 4, total: 5, keep: 2, fixed: 1, dump: 1, agreed: 2, clearCalls: 3 })
  })

  it('starts from the detections when no labels were sent', () => {
    const i = item(
      { labels: [] },
      { label_source: 'detector', objects: [{ index: 0, category: 'car', box: [1, 2, 3, 4], size: 'small', kept: true, iou: 0.8 }] },
    )
    expect(startLabels(i)).toEqual([{ box: [1, 2, 3, 4], category: 'car' }])
    expect(toBdd('person')).toBe('pedestrian')
  })
})

describe('export', () => {
  const kept = item({ decision: 'keep', decidedAt: '2026-12-07T10:00:00Z' })
  const fixed = item({
    sourceName: 'other.jpg',
    decision: 'fixed',
    edited: [{ box: [12.04, 20, 110, 95.55], category: 'truck' }],
  })
  const dumped = item({ sourceName: 'gone.jpg', decision: 'dump' }, null)
  const open = item({ sourceName: 'open.jpg' })

  it('writes one CSV row per decision, with the check next to it', () => {
    const lines = decisionsCsv([kept, fixed, dumped, open]).trim().split('\n')
    expect(lines).toHaveLength(4)
    expect(lines[0]).toMatch(/^image,source,weather,seed,diffusion,auto_decision,human_decision,labels_edited/)
    expect(lines[1]).toMatch(/^b1c66a42-6f7d68ca_rain_s42\.jpg,b1c66a42-6f7d68ca\.jpg,rain,42,false,review,keep,false,1,/)
    expect(lines[2]).toContain(',fixed,true,1,')
    expect(lines[3]).toContain(',dump,false,')
    expect(lines[3]).toMatch(/,no GPU,[^,]*$/) // reasons, then decided_at
  })

  it('exports kept images with their labels in BDD format', () => {
    const labels = bddLabels([kept, fixed, dumped])
    expect(labels.map((l) => l.name)).toEqual(['b1c66a42-6f7d68ca_rain_s42.jpg', 'other_rain_s42.jpg'])
    expect(labels[1].labels).toEqual([{ category: 'truck', box2d: { x1: 12, y1: 20, x2: 110, y2: 95.6 } }])
    expect(labels[1].attributes.labels_fixed).toBe(true)

    const files = unzipSync(exportReview([kept, fixed, dumped, open]))
    expect(Object.keys(files).sort()).toEqual([
      'decisions.csv',
      'images/b1c66a42-6f7d68ca_rain_s42.jpg',
      'images/other_rain_s42.jpg',
      'labels.json',
    ])
    expect(strFromU8(files['images/other_rain_s42.jpg'])).toBe('jpeg')
  })
})

describe('toReviewItem', () => {
  it('names the weather and marks requested items', () => {
    const run = {
      file: new File(['x'], 'b1c66a42-6f7d68ca.jpg', { type: 'image/jpeg' }),
      weather: { ...DEFAULT_WEATHER, precipitation: 60 },
      useDiffusion: false,
      labels: [{ box: [1, 2, 30, 40], category: 'car' }] as LabeledBox[],
      result: { image: 'AAAA', meta: {} },
      seconds: 2,
    }
    const item = toReviewItem(run, true)
    expect(item).toMatchObject({ sourceName: 'b1c66a42-6f7d68ca.jpg', weatherId: 'custom', weatherName: 'Custom', requested: true })
    expect(item.labels).toEqual(run.labels)
    expect(toReviewItem(run)).not.toHaveProperty('requested')
  })
})

describe('a review done in CVAT', () => {
  const person: LabeledBox = { box: [200, 40, 230, 90], category: 'person' }
  const pedestrian: LabeledBox = { ...person, category: 'pedestrian' }

  it('keeps the image when the labels are the same, in any order and with the BDD names', () => {
    expect(cvatReview(item({ labels: [car, person] }), [pedestrian, car])).toMatchObject({ decision: 'keep', edited: null })
  })

  it('takes over changed labels, and dumps an image deleted there', () => {
    expect(cvatReview(item(), [car, pedestrian])).toMatchObject({ decision: 'fixed', edited: [car, pedestrian] })
    expect(cvatReview(item(), [])).toMatchObject({ decision: 'fixed', edited: [] })
    expect(cvatReview(item(), null)).toMatchObject({ decision: 'dump' })
  })
})
