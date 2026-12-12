import { lazy } from 'react'
import { cvatReview, useReviewQueue, type ReviewQueue } from '../features/review'

const CvatView = lazy(() => import('../features/cvat/page').then((m) => ({ default: m.CvatView })))

// The CVAT page on the images saved in the review queue (features do not import each other).
export function CvatPage({ reviewQueue, onOpenReview }: { reviewQueue: ReviewQueue; onOpenReview: () => void }) {
  const { items } = useReviewQueue(reviewQueue)
  return (
    <CvatView
      records={items}
      onPushed={(pushed) => pushed.forEach((to, id) => reviewQueue.update(id, { pushed: to }))}
      onPulled={(labels) =>
        items.forEach((i) => {
          const boxes = labels.get(i.id)
          if (boxes !== undefined) reviewQueue.update(i.id, cvatReview(i, boxes))
        })
      }
      onOpenReview={onOpenReview}
    />
  )
}
