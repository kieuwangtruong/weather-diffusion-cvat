import { lazy } from 'react'
import { useReviewQueue, type ReviewQueue } from '../features/review'

const CvatView = lazy(() => import('../features/cvat/page').then((m) => ({ default: m.CvatView })))

// The CVAT page on the images saved in the review queue (features do not import each other).
export function CvatPage({ reviewQueue, onOpenReview }: { reviewQueue: ReviewQueue; onOpenReview: () => void }) {
  const { items } = useReviewQueue(reviewQueue)
  return (
    <CvatView
      records={items.map((i) => ({ ...i, seed: i.weather.seed }))}
      onPushed={(ids, url) => {
        const at = new Date().toISOString()
        ids.forEach((id) => reviewQueue.update(id, { pushed: { url, at } }))
      }}
      onOpenReview={onOpenReview}
    />
  )
}
