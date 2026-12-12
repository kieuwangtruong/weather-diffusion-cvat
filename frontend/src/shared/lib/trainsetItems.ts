// What the training set (backend app/trainset.py) needs of one reviewed image.
import type { LabeledBox, TrainsetItem } from '../api/client'
import type { CvatRecord } from './cvatExport'
import { outputName } from './export'

const base64 = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(reader.error ?? new Error('cannot read the photo'))
    reader.readAsDataURL(blob)
  })

// The labels of the original photo: the given ones, or what the check found on it.
const originalLabels = ({ labels, result }: CvatRecord): LabeledBox[] =>
  labels.length > 0
    ? labels
    : (result.verification?.objects ?? []).map((o) => ({ box: o.box, category: o.category }))

export async function trainsetItem(r: CvatRecord): Promise<TrainsetItem> {
  const original = originalLabels(r)
  return {
    // the id: the same photo, weather and seed can be in the queue twice
    name: `${outputName(r.sourceName, r.weatherId, r.weather.seed)}_${r.id.slice(0, 8)}`,
    photo: r.sourceName.replace(/\.[^.]+$/, ''),
    source: await base64(r.source),
    image: r.result.image,
    weather: r.weather,
    original,
    reviewed: r.decision === 'keep' || r.decision === 'fixed' ? (r.edited ?? original) : null,
    rejected: r.decision === 'dump',
    weather_ok: r.result.verification?.weather_ok ?? null,
    diffusion: r.useDiffusion,
  }
}
